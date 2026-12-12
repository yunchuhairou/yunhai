import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import {
  DEFAULTS,
  PIN_LIMITS,
  instructionsFor,
  k,
  makePin,
  makePlan,
  matchPins,
  normalizeMessage,
  pinLines,
  triageRows,
  zoneOf,
} from './tender-core.js'
import type { Config } from './tender-core.js'
import type {
  TenderMarks,
  TenderPending,
  TenderPin,
  TenderRuntime,
  TenderSnapshot,
} from '../types'

const PANE = 'yunhai'
const TOOL = 'context_tender'
const CONFIG_KEY = 'yunhai:config'
/** 过了 soft / 每轮后阈值时，最少隔几轮才再提醒一次。 */
const NUDGE_EVERY = 3

const snapshot = atom({ plugin: 'yunhai', key: 'snapshot' } as const, null as TenderSnapshot | null, {
  shape: 'snap-1',
})
const marks = atom({ plugin: 'yunhai', key: 'marks' } as const, {} as TenderMarks, { shape: 'marks-1' })
const pending = atom({ plugin: 'yunhai', key: 'pending' } as const, null as TenderPending | null, {
  shape: 'pending-1',
})
const pins = atom({ plugin: 'yunhai', key: 'pins' } as const, [] as TenderPin[], { shape: 'pins-1' })
const RUNTIME0: TenderRuntime = { submitSeen: 0, turns: 0, lastNudge: 0, hardWarned: false, nextPin: 1 }
const runtime = atom({ plugin: 'yunhai', key: 'runtime' } as const, RUNTIME0, { shape: 'runtime-1' })

/** auto 是插件自己的开关（到 hard 是否自动兜底），核心算法不认识它。 */
type PluginConfig = Config & { auto: boolean }

const PLUGIN_DEFAULTS: PluginConfig = { ...DEFAULTS, auto: true } as PluginConfig

function pickConfig(raw: unknown): PluginConfig {
  const value = (raw ?? {}) as Partial<PluginConfig>
  return { ...PLUGIN_DEFAULTS, ...value }
}

async function loadConfig($: any): Promise<PluginConfig> {
  try {
    return pickConfig(await $.store.get(CONFIG_KEY))
  } catch {
    return { ...PLUGIN_DEFAULTS }
  }
}

async function saveConfig($: any, cfg: PluginConfig): Promise<void> {
  try {
    await $.store.set(CONFIG_KEY, cfg)
  } catch {
    // 存不下不影响本次运行
  }
}

async function currentPlan($: any, cfg: PluginConfig) {
  // 默认的行形式会带上压缩前的旧行；api 形式才是下一次请求真正发出去的消息（摘要已替换旧内容）。
  const raw = await $.session.messages({ as: 'api' })
  if (!Array.isArray(raw)) throw new Error('messages unavailable')
  const messages = raw.map(normalizeMessage).filter(Boolean)
  const markMap = (await read($, marks)) as TenderMarks
  return { messages, plan: makePlan(messages as any, cfg, markMap as any) }
}

function zoneText(zone: string): string {
  return zone === 'hard' ? '必须处理' : zone === 'soft' ? '准备处理' : '正常'
}

function summarize(snap: TenderSnapshot, cfg: PluginConfig): string {
  return [
    `上下文 ${k(snap.tokens)} / ${k(snap.window)}（${snap.percent}%）· ${zoneText(snap.zone)}`,
    `热 ${k(snap.hotTokens)}（${snap.hotTurns} 轮，原样保留）`,
    `温 ${k(snap.warmTokens)}（${snap.warmTurns} 轮，压缩成摘要）`,
    `冷 ${k(snap.coldTokens)}（${snap.coldTurns} 轮，下次压缩时排除）`,
    `阈值 soft ${k(cfg.soft)} / hard ${k(cfg.hard)} / 每轮后 ${k(cfg.postTurn)}`,
  ].join('\n')
}

function pendingText(p: TenderPending | null): string {
  if (!p) return '没有排队中的压缩。'
  const when = p.at > 0 ? `上下文到 ${k(p.at)} 时` : '本轮结束时'
  const how = p.replace ? '用你写的完整说明' : p.instructions ? '用默认三层说明加你的补充' : '用默认三层说明'
  return `已排队：${when}压缩，${how}。`
}

export const register: Register = on => {
  let sweeping = false

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'ctx', description: '查看上下文分层状态', argumentHint: '' })
    await $.command.register({
      name: 'ctx-now',
      description: '在本轮结束时立即整理上下文',
      argumentHint: '[保留说明]',
    })
    await $.tool.register({
      name: TOOL,
      description: [
        '云海：你自己管理上下文。何时压缩、保留什么、给摘要的说明怎么写，都由你决定，云海只负责在轮末替你执行 /compact。',
        'status：用量、各轮清单、纸条、排队情况。',
        'triage：排定一次压缩。keep/drop 标记轮次；instructions 是给摘要的说明，replace=true 时它就是完整说明（云海只在后面补钉层）；at=0 本轮结束执行，at>0 等上下文到这个数再执行。',
        'cancel：取消排队中的压缩。',
        'pin：钉一张纸条，记住后面会用、中间用不上的决定。note 一两句，triggers 是用户提到时该想起它的词，memo 是你写好的备忘录路径（建议放在 .yunhai/memo/）。纸条不参与压缩，每次压缩原样保留；用户消息碰到触发词时云海会把它递给你。',
        'unpin：事情用完了就撤掉纸条（id）。',
        'tune：调整阈值；auto 关掉后，过硬阈值也不自动兜底。',
      ].join('\n'),
      isDeferred: false,
      searchHint: '上下文压缩 分层 保留 清理 纸条 备忘 context compact pin memo',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['status', 'triage', 'cancel', 'pin', 'unpin', 'tune'] },
          keep: { type: 'array', items: { type: 'number' }, description: '要原样保留的轮次序号' },
          drop: { type: 'array', items: { type: 'number' }, description: '要排除在摘要之外的轮次序号' },
          instructions: { type: 'string', description: '给摘要的说明' },
          replace: { type: 'boolean', description: 'true：instructions 是完整说明，不套默认三层模板' },
          at: { type: 'number', description: '0 本轮结束执行；>0 等上下文到这个 token 数再执行' },
          note: { type: 'string', description: '纸条内容，一两句' },
          triggers: { type: 'array', items: { type: 'string' }, description: '触发词' },
          memo: { type: 'string', description: '备忘录文件路径' },
          id: { type: 'string', description: '要撤掉的纸条 id' },
          soft: { type: 'number' },
          hard: { type: 'number' },
          postTurn: { type: 'number' },
          hotTurns: { type: 'number' },
          coldAfter: { type: 'number' },
          auto: { type: 'boolean' },
        },
        required: ['action'],
      },
    })
    void $.ui.open({ id: PANE, title: '上下文' })
    // 通道是否可用要在这个进程里重新确认，别沿用恢复回来的旧记录。
    await update($, runtime, prev => ({ ...(prev ?? RUNTIME0), submitSeen: 0 }), { lasts: 'transcript' })
    return next(e)
  })

  on('command.run', { command: 'ctx' }, async $ => {
    const snap = await read($, snapshot)
    if (!snap) return { text: '还没有测量结果，等本轮结束后再看。' }
    const cfg = await loadConfig($)
    const list = (await read($, pins)) as TenderPin[]
    return { text: [summarize(snap, cfg), `纸条 ${list.length} 张`, pendingText(await read($, pending))].join('\n') }
  })

  on('command.run', { command: 'ctx-now' }, async ($, e) => {
    const note = (e.args ?? '').trim()
    await update($, pending, () => ({ at: 0, instructions: note || undefined, reason: 'user' }), { lasts: 'transcript' })
    return { text: '已排队：本轮结束后执行一次分层压缩。' }
  })

  // ---- 递纸条与提醒：附在用户消息旁边，只有模型看得到 ----------------

  on('prompt.submit', async ($, e, next) => {
    if (e.command || e.isMeta) return next(e)
    const rt = (await read($, runtime)) as TenderRuntime
    await update($, runtime, prev => ({ ...(prev ?? RUNTIME0), submitSeen: Date.now() }), { lasts: 'transcript' })

    const blocks: string[] = []
    const hits = matchPins((await read($, pins)) as TenderPin[], e.text)
    if (hits.length > 0) {
      blocks.push(`云海纸条（触发词命中）：\n${pinLines(hits).join('\n')}\n需要细节再读对应备忘录；用不上就不用读。`)
    }

    const snap = await read($, snapshot)
    const pend = await read($, pending)
    if (snap && pend === null) {
      const cfg = await loadConfig($)
      if (snap.tokens >= cfg.hard && cfg.auto) {
        blocks.push(
          `云海：上下文 ${k(snap.tokens)}，已过硬阈值 ${k(cfg.hard)}。请在本轮内用 context_tender 排定压缩，保留什么、说明怎么写由你定；` +
            '本轮结束时仍没有安排，云海就按默认三层方案兜底压缩。',
        )
        await update($, runtime, prev => ({ ...(prev ?? RUNTIME0), hardWarned: true }), { lasts: 'transcript' })
      } else if (snap.tokens >= cfg.postTurn && rt.turns - rt.lastNudge >= NUDGE_EVERY) {
        blocks.push(
          `云海：上下文 ${k(snap.tokens)}（soft ${k(cfg.soft)} / hard ${k(cfg.hard)}）。要不要整理、什么时候整理、怎么写说明，由你决定。` +
            '有后面要用、中间用不上的决定，可以先钉一张纸条（action=pin）。',
        )
        await update($, runtime, prev => ({ ...(prev ?? RUNTIME0), lastNudge: rt.turns }), { lasts: 'transcript' })
      }
    }

    if (blocks.length === 0) return next(e)
    return next({ ...e, context: [...(e.context ?? []), blocks.join('\n\n')] })
  }).catch(($, e, next) => next(e))

  // ---- 测量：每轮结束、额度每动一点都会来一次 -------------------------

  on('session.measure', async ($, e, next) => {
    const cfg = await loadConfig($)
    const tokens = e.context.tokens ?? 0
    const window = e.context.window || 1
    const zone = zoneOf(tokens, cfg)
    const percent =
      typeof e.context.percent === 'number' ? e.context.percent : Math.round((tokens / window) * 100)

    let hotTokens = 0
    let warmTokens = 0
    let coldTokens = 0
    let hotTurns = 0
    let warmTurns = 0
    let coldTurns = 0
    // 只有上下文那个数真的动了才去扫消息；扫一遍是纯本地计算，不花模型 token。
    if (e.changed.includes('context')) {
      try {
        const { plan } = await currentPlan($, cfg)
        hotTokens = plan.hotTokens
        warmTokens = plan.warmTokens
        coldTokens = plan.coldTokens
        hotTurns = plan.hot.length
        warmTurns = plan.warm.length
        coldTurns = plan.cold.length
      } catch {
        // 读不到消息就只显示总量
      }
    }

    const prev = await read($, snapshot)
    const nextSnap: TenderSnapshot = {
      tokens,
      window,
      percent,
      hotTokens,
      warmTokens,
      coldTokens,
      hotTurns,
      warmTurns,
      coldTurns,
      zone,
      lastAction: prev?.lastAction ?? '',
      lastActionAt: prev?.lastActionAt ?? 0,
      sweeps: prev?.sweeps ?? 0,
      droppedTokens: prev?.droppedTokens ?? 0,
    }
    await update($, snapshot, () => nextSnap)

    const pinCount = ((await read($, pins)) as TenderPin[]).length
    $.ui.status(
      tokens === 0
        ? undefined
        : `ctx ${k(tokens)} ${percent}% · 热 ${k(hotTokens)} 温 ${k(warmTokens)} 冷 ${k(coldTokens)}` +
            `${pinCount > 0 ? ` · 钉 ${pinCount}` : ''} · ${zone}`,
    )

    return next(e)
  })

  // ---- 轮末：唯一动手的地方 ------------------------------------------
  // 测量大多发生在轮次中间，那时不能压缩；SDK 会话里 $.session.compact 也会被拒，
  // 所以在一轮结束时走 /compact 命令，和手动输入 /compact 是同一条路。

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined || e.isAborted || sweeping) return result

    await update($, runtime, prev => ({ ...(prev ?? RUNTIME0), turns: (prev ?? RUNTIME0).turns + 1 }), { lasts: 'transcript' })
    const rt = (await read($, runtime)) as TenderRuntime
    const cfg = await loadConfig($)
    const pend = await read($, pending)
    let tokens = 0
    try {
      tokens = (await $.session.usage()).context.tokens ?? 0
    } catch {
      return result
    }
    if (tokens === 0) return result

    const hard = cfg.auto && zoneOf(tokens, cfg) === 'hard'
    if (!hard && rt.hardWarned) await update($, runtime, prev => ({ ...(prev ?? RUNTIME0), hardWarned: false }), { lasts: 'transcript' })

    // 模型排定的压缩：到了它定的时机才执行。
    const due = pend !== null && tokens >= pend.at
    // 兜底：过了硬阈值、模型没安排。能递话时先给模型一轮自己决定；递不了话，或已经远超硬阈值，就直接做。
    const canWarn = rt.submitSeen > 0
    const fallback = pend === null && hard && (rt.hardWarned || !canWarn || tokens >= cfg.hard * 1.25)
    if (!due && !fallback) return result

    sweeping = true
    try {
      const list = (await read($, pins)) as TenderPin[]
      const own = due ? pend : null
      let args = own?.instructions ?? ''
      try {
        const { plan } = await currentPlan($, cfg)
        args = instructionsFor(plan, own?.instructions, { pins: list, replace: own?.replace === true })
      } catch {
        // 读不到消息就只交说明和纸条
        if (list.length > 0) args = [args, `钉层：\n${pinLines(list).join('\n')}`].filter(Boolean).join('\n')
      }
      await update($, pending, () => null, { lasts: 'transcript' })
      await $.command.run({ command: 'compact', args })
      let after = tokens
      try {
        after = (await $.session.usage()).context.tokens ?? tokens
      } catch {
        // 量不到就按没变算
      }
      await update($, runtime, prev => ({ ...(prev ?? RUNTIME0), hardWarned: false }), { lasts: 'transcript' })
      await update($, snapshot, prev =>
        prev
          ? {
              ...prev,
              sweeps: prev.sweeps + 1,
              lastAction: own ? (own.reason === 'user' ? '按你的安排整理' : '按请求整理') : '过硬阈值，兜底整理',
              lastActionAt: Date.now(),
              droppedTokens: prev.droppedTokens + Math.max(0, tokens - after),
            }
          : prev,
      )
    } catch {
      // 没压成：原样留到下一轮结束，说明一起留着
      await update($, pending, () => ({
        at: 0,
        reason: pend?.reason ?? 'retry',
        instructions: pend?.instructions,
        replace: pend?.replace,
      }), { lasts: 'transcript' })
    } finally {
      sweeping = false
    }
    return result
  })

  // ---- 压缩：宿主不跳过这个钩子时，冷层在这里真正剔除 ----------------

  on('session.compact', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    const cfg = await loadConfig($)
    const markMap = (await read($, marks)) as TenderMarks
    const incoming = (e.messages ?? []) as any[]
    const plan = makePlan(incoming, cfg, markMap as any)
    const kept = plan.drop.size === 0 ? incoming : incoming.filter((_, i) => !plan.drop.has(i))
    // /compact 带来的说明已经是云海写好的，原样传下去；只有别的来路才补一份。
    const instructions = e.instructions?.includes('云海') ? e.instructions : instructionsFor(plan, e.instructions)
    const patched =
      plan.drop.size > 0 && kept.length > 0 ? { ...e, messages: kept, instructions } : { ...e, instructions }
    return next(patched)
  }).catch(($, e, next) => next(e))

  // ---- 工具：模型自己做决定的入口 ------------------------------------

  on('tool.call', { tool: 'mcp__yunhai__context_tender' }, async ($, e) => {
    const input = e as unknown as {
      action?: string
      keep?: number[]
      drop?: number[]
      instructions?: string
      replace?: boolean
      at?: number
      note?: string
      triggers?: string[]
      memo?: string
      id?: string
      soft?: number
      hard?: number
      postTurn?: number
      hotTurns?: number
      coldAfter?: number
      auto?: boolean
    }
    const cfg = await loadConfig($)

    if (input.action === 'tune') {
      const num = (v: unknown, d: number) => (typeof v === 'number' ? v : d)
      const nextCfg: PluginConfig = {
        ...cfg,
        soft: num(input.soft, cfg.soft),
        hard: num(input.hard, cfg.hard),
        postTurn: num(input.postTurn, cfg.postTurn),
        hotTurns: num(input.hotTurns, cfg.hotTurns),
        coldAfter: num(input.coldAfter, cfg.coldAfter),
        auto: typeof input.auto === 'boolean' ? input.auto : cfg.auto,
      }
      await saveConfig($, nextCfg)
      return {
        result:
          `阈值已更新：soft ${k(nextCfg.soft)} / hard ${k(nextCfg.hard)} / ` +
          `每轮后 ${k(nextCfg.postTurn)} / 热层 ${nextCfg.hotTurns} 轮 / 冷层 ${nextCfg.coldAfter} 轮起 / ` +
          `auto ${nextCfg.auto ? '开' : '关'}`,
      }
    }

    if (input.action === 'pin') {
      const list = (await read($, pins)) as TenderPin[]
      if (list.length >= PIN_LIMITS.count) {
        return { result: `纸条已满（${PIN_LIMITS.count} 张），先 unpin 用完的再钉。` }
      }
      const rt = (await read($, runtime)) as TenderRuntime
      let pin: TenderPin
      try {
        pin = makePin(input, `p${rt.nextPin}`, Date.now()) as TenderPin
      } catch (err) {
        return { result: `没钉上：${(err as Error).message}` }
      }
      await update($, pins, prev => [...(prev ?? []), pin], { lasts: 'transcript' })
      await update($, runtime, prev => ({ ...(prev ?? RUNTIME0), nextPin: (prev ?? RUNTIME0).nextPin + 1 }), {
        lasts: 'transcript',
      })
      return {
        result: `已钉 ${pin.id}：${pin.note}\n触发词：${pin.triggers.join('、')}${pin.memo ? `\n备忘录：${pin.memo}` : ''}`,
      }
    }

    if (input.action === 'unpin') {
      const list = (await read($, pins)) as TenderPin[]
      if (!list.some(p => p.id === input.id)) return { result: `没有这张纸条：${input.id ?? ''}` }
      await update($, pins, prev => (prev ?? []).filter(p => p.id !== input.id), { lasts: 'transcript' })
      return { result: `已撤掉 ${input.id}。备忘录文件不会被删，需要的话自己处理。` }
    }

    if (input.action === 'cancel') {
      const had = await read($, pending)
      await update($, pending, () => null, { lasts: 'transcript' })
      return { result: had ? '已取消排队中的压缩。' : '本来就没有排队中的压缩。' }
    }

    if (input.action === 'triage') {
      if (input.replace === true && !input.instructions?.trim()) {
        return { result: 'replace=true 时要给出完整的 instructions。' }
      }
      if ((input.keep ?? []).length + (input.drop ?? []).length > 0) {
        const { plan } = await currentPlan($, cfg)
        const map = { ...((await read($, marks)) as TenderMarks) }
        for (const g of input.keep ?? []) if (plan.groups[g]) map[plan.groups[g]!.key] = 'hot'
        for (const g of input.drop ?? []) if (plan.groups[g]) map[plan.groups[g]!.key] = 'cold'
        await update($, marks, () => map, { lasts: 'transcript' })
      }
      const p: TenderPending = {
        at: typeof input.at === 'number' && input.at > 0 ? input.at : 0,
        instructions: input.instructions?.trim() || undefined,
        replace: input.replace === true ? true : undefined,
        reason: 'user',
      }
      await update($, pending, () => p, { lasts: 'transcript' })
      return {
        result: `标记已记录（保留 ${(input.keep ?? []).length} 轮，排除 ${(input.drop ?? []).length} 轮）。${pendingText(p)}`,
      }
    }

    // status：只列热层之外的轮次，60 字预览，够判断就够了。
    const { messages, plan } = await currentPlan($, cfg)
    const snap = await read($, snapshot)
    const list = (await read($, pins)) as TenderPin[]
    const rt = (await read($, runtime)) as TenderRuntime
    const rows = triageRows(plan, { config: cfg })
    const body = [
      snap ? summarize(snap, cfg) : '还没有测量结果。',
      `共 ${messages.length} 条消息、${plan.groups.length} 轮。`,
      pendingText(await read($, pending)),
      list.length === 0 ? '纸条：无' : `纸条（${list.length}）：\n${pinLines(list).join('\n')}`,
      `递纸条通道：${rt.submitSeen > 0 ? '可用' : '还没确认（用户下一条消息后再看）'}`,
      rows.length === 0 ? '除热层外没有可整理的轮次。' : '可整理的轮次：',
      ...rows.map(r => `${r.index}. [${r.age}轮前·${r.bucket}·约${k(r.tokens)}] ${r.preview}`),
    ].join('\n')
    return { result: body }
  }).catch(() => ({ deny: 'yunhai: 工具内部错误' }))

  // ---- 侧边栏：只展示 ---------------------------------------------

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const snap = await read($, snapshot)
    const cfg = await loadConfig($)
    const list = (await read($, pins)) as TenderPin[]
    if (!snap) {
      return (
        <Box flexDirection="column">
          <Text dimColor>等待第一次测量……</Text>
          <Text dimColor>
            阈值 soft {k(cfg.soft)} · hard {k(cfg.hard)} · 每轮后 {k(cfg.postTurn)}
          </Text>
        </Box>
      )
    }
    const zoneColor = snap.zone === 'hard' ? 'red' : snap.zone === 'soft' ? 'yellow' : 'green'
    return (
      <Box flexDirection="column">
        <Text>
          <Text bold>上下文 </Text>
          <Text>
            {k(snap.tokens)} / {k(snap.window)} · {snap.percent}%
          </Text>
        </Text>
        <Text color={zoneColor}>{zoneText(snap.zone)}</Text>
        <Text> </Text>
        <Text color="cyan">钉 {list.length} 张 不参与压缩</Text>
        <Text color="green">热 {k(snap.hotTokens)} · {snap.hotTurns} 轮 原样保留</Text>
        <Text color="yellow">温 {k(snap.warmTokens)} · {snap.warmTurns} 轮 压缩成摘要</Text>
        <Text color="red">冷 {k(snap.coldTokens)} · {snap.coldTurns} 轮 下次排除</Text>
        {list.map(p => (
          <Text key={p.id} dimColor>
            {p.id} {p.note}
          </Text>
        ))}
        <Text> </Text>
        <Text dimColor>
          soft {k(cfg.soft)} · hard {k(cfg.hard)} · 每轮后 {k(cfg.postTurn)}
        </Text>
        <Text dimColor>已整理 {snap.sweeps} 次 · 累计排除 {k(snap.droppedTokens)}</Text>
        {snap.lastAction ? <Text dimColor>上次：{snap.lastAction}</Text> : null}
      </Box>
    )
  })
}
