import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import {
  DEFAULTS,
  instructionsFor,
  k,
  makePlan,
  normalizeMessage,
  triageRows,
  zoneOf,
} from './tender-core.js'
import type { Config } from './tender-core.js'
import type { TenderBucket, TenderMarks, TenderPending, TenderSnapshot } from '../types'

const PANE = 'yunhai'
const TOOL = 'context_tender'
const CONFIG_KEY = 'yunhai:config'

const snapshot = atom({ plugin: 'yunhai', key: 'snapshot' } as const, null as TenderSnapshot | null, {
  shape: 'snap-1',
})
const marks = atom({ plugin: 'yunhai', key: 'marks' } as const, {} as TenderMarks, { shape: 'marks-1' })
const pending = atom({ plugin: 'yunhai', key: 'pending' } as const, null as TenderPending | null, {
  shape: 'pending-1',
})

/** auto 是插件自己的开关（到 hard 是否自动动手），核心算法不认识它。 */
type PluginConfig = Config & { auto: boolean }

const PLUGIN_DEFAULTS: PluginConfig = { ...DEFAULTS, auto: true } as PluginConfig

/** 插件只用到这几个字段，其余交给核心的默认值。 */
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

function summarize(snap: TenderSnapshot, cfg: PluginConfig): string {
  const zone = snap.zone === 'hard' ? '必须处理' : snap.zone === 'soft' ? '准备处理' : '正常'
  return [
    `上下文 ${k(snap.tokens)} / ${k(snap.window)}（${snap.percent}%）· ${zone}`,
    `热 ${k(snap.hotTokens)}（${snap.hotTurns} 轮，原样保留）`,
    `温 ${k(snap.warmTokens)}（${snap.warmTurns} 轮，压缩成摘要）`,
    `冷 ${k(snap.coldTokens)}（${snap.coldTurns} 轮，下次压缩时排除）`,
    `阈值 soft ${k(cfg.soft)} / hard ${k(cfg.hard)} / 每轮后 ${k(cfg.postTurn)}`,
  ].join('\n')
}

export const register: Register = on => {
  let sweeping = false

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'ctx',
      description: '查看上下文分层状态',
      argumentHint: '',
    })
    await $.command.register({
      name: 'ctx-now',
      description: '在本轮结束时立即整理上下文',
      argumentHint: '[保留说明]',
    })
    await $.tool.register({
      name: TOOL,
      description:
        '上下文分层管理。action=status 返回三段用量与各轮清单；action=triage 提交保留/排除的轮次并排队一次压缩；action=tune 调整阈值。只在上下文接近上限或用户要求时调用。',
      isDeferred: false,
      isReadOnly: false,
      searchHint: '上下文压缩 分层 保留 清理 context compact',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['status', 'triage', 'tune'] },
          keep: { type: 'array', items: { type: 'number' }, description: '要原样保留的轮次序号' },
          drop: { type: 'array', items: { type: 'number' }, description: '要排除在摘要之外的轮次序号' },
          instructions: { type: 'string', description: '给摘要的补充说明' },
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
    return next(e)
  })

  on('command.run', { command: 'ctx' }, async $ => {
    const snap = await read($, snapshot)
    if (!snap) return { text: '还没有测量结果，等本轮结束后再看。' }
    const cfg = await loadConfig($)
    return { text: summarize(snap, cfg) }
  })

  on('command.run', { command: 'ctx-now' }, async ($, e) => {
    const note = (e.args ?? '').trim()
    await update($, pending, () => ({ at: 0, instructions: note || undefined, reason: 'user' }))
    return { text: '已排队：本轮结束后执行一次分层压缩。' }
  })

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

    $.ui.status(
      tokens === 0
        ? undefined
        : `ctx ${k(tokens)} ${percent}% · 热 ${k(hotTokens)} 温 ${k(warmTokens)} 冷 ${k(coldTokens)} · ${zone}`,
    )

    return next(e)
  })

  // ---- 轮末：唯一动手的地方 ------------------------------------------
  // 测量大多发生在轮次中间，那时不能压缩；SDK 会话里 $.session.compact 也会被拒，
  // 所以在一轮结束时走 /compact 命令，和手动输入 /compact 是同一条路。

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined || e.isAborted || sweeping) return result

    const cfg = await loadConfig($)
    const pend = await read($, pending)
    let tokens = 0
    try {
      tokens = (await $.session.usage()).context.tokens ?? 0
    } catch {
      return result
    }
    // 显式请求（用户 / 模型）不受 auto 开关限制；hard 阈值才受。
    if (tokens === 0 || (pend === null && !(cfg.auto && zoneOf(tokens, cfg) === 'hard'))) return result

    sweeping = true
    try {
      let args = pend?.instructions ?? ''
      try {
        const { plan } = await currentPlan($, cfg)
        args = instructionsFor(plan, pend?.instructions)
      } catch {
        // 读不到消息就只交补充要求
      }
      await update($, pending, () => null)
      await $.command.run({ command: 'compact', args })
      let after = tokens
      try {
        after = (await $.session.usage()).context.tokens ?? tokens
      } catch {
        // 量不到就按没变算
      }
      const why = pend ? pend.reason : 'hard'
      await update($, snapshot, prev =>
        prev
          ? {
              ...prev,
              sweeps: prev.sweeps + 1,
              lastAction: why === 'user' ? '按请求整理' : '到达硬阈值，自动整理',
              lastActionAt: Date.now(),
              droppedTokens: prev.droppedTokens + Math.max(0, tokens - after),
            }
          : prev,
      )
    } catch {
      // 没压成：原样留到下一轮结束，补充要求一起留着
      await update($, pending, () => ({
        at: 0,
        reason: pend?.reason ?? 'retry',
        instructions: pend?.instructions,
      }))
    } finally {
      sweeping = false
    }
    return result
  })

  // ---- 压缩：唯一的判别入口，零额外模型调用 --------------------------

  on('session.compact', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    const cfg = await loadConfig($)
    const markMap = (await read($, marks)) as TenderMarks
    const incoming = (e.messages ?? []) as any[]
    const plan = makePlan(incoming, cfg, markMap as any)
    const kept = plan.drop.size === 0 ? incoming : incoming.filter((_, i) => !plan.drop.has(i))
    const instructions = instructionsFor(plan, e.instructions)

    // 没有要剔除的、或读不到消息时，只交说明，不动消息列表。
    const patched =
      plan.drop.size > 0 && kept.length > 0
        ? { ...e, messages: kept, instructions }
        : { ...e, instructions }
    return next(patched)
  }).catch(($, e, next) => next(e))

  // 注：曾想在 prompt.compose 里往系统提示尾部贴一行计量，但本部署的
  // cc-plugin-sec-default 会跳过插件的 prompt.compose 增补，那条路走不通。
  // 状态改由状态行、侧边栏和 context_tender 工具提供。

  // ---- 工具：我的自主判断入口 --------------------------------------

  on('tool.call', { tool: 'mcp__yunhai__context_tender' }, async ($, e) => {
    const input = e as unknown as {
      action?: string
      keep?: number[]
      drop?: number[]
      instructions?: string
      soft?: number
      hard?: number
      postTurn?: number
      hotTurns?: number
      coldAfter?: number
      auto?: boolean
    }
    const cfg = await loadConfig($)

    if (input.action === 'tune') {
      const nextCfg: PluginConfig = {
        ...cfg,
        soft: typeof input.soft === 'number' ? input.soft : cfg.soft,
        hard: typeof input.hard === 'number' ? input.hard : cfg.hard,
        postTurn: typeof input.postTurn === 'number' ? input.postTurn : cfg.postTurn,
        hotTurns: typeof input.hotTurns === 'number' ? input.hotTurns : cfg.hotTurns,
        coldAfter: typeof input.coldAfter === 'number' ? input.coldAfter : cfg.coldAfter,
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

    const { messages, plan } = await currentPlan($, cfg)

    if (input.action === 'triage') {
      const map = { ...((await read($, marks)) as TenderMarks) }
      for (const g of input.keep ?? []) if (plan.groups[g]) map[plan.groups[g]!.key] = 'hot'
      for (const g of input.drop ?? []) if (plan.groups[g]) map[plan.groups[g]!.key] = 'cold'
      await update($, marks, () => map)
      await update($, pending, () => ({
        at: 0,
        instructions: input.instructions,
        reason: 'user',
      }))
      return {
        result: `标记已记录（保留 ${(input.keep ?? []).length} 轮，排除 ${(input.drop ?? []).length} 轮），本轮结束后执行压缩。`,
      }
    }

    // status：只列热层之外的轮次，60 字预览，够判断就够了。
    const snap = await read($, snapshot)
    const head = snap ? summarize(snap, cfg) : '还没有测量结果。'
    const rows = triageRows(plan, { config: cfg })
    const body = [
      head,
      `共 ${messages.length} 条消息、${plan.groups.length} 轮。`,
      `阈值：soft ${k(cfg.soft)} / hard ${k(cfg.hard)} / 每轮后 ${k(cfg.postTurn)}`,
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
        <Text color={zoneColor}>
          {snap.zone === 'hard' ? '必须处理' : snap.zone === 'soft' ? '准备处理' : '正常'}
        </Text>
        <Text> </Text>
        <Text color="green">热 {k(snap.hotTokens)} · {snap.hotTurns} 轮 原样保留</Text>
        <Text color="yellow">温 {k(snap.warmTokens)} · {snap.warmTurns} 轮 压缩成摘要</Text>
        <Text color="red">冷 {k(snap.coldTokens)} · {snap.coldTurns} 轮 下次排除</Text>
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
