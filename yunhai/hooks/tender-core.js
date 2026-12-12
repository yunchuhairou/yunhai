// ─────────────────────────────────────────────────────────────
// Generated file. Do not edit by hand.
// Source: yunhai-universal/src/tender-core.mjs
// Regenerate with: npm run sync
// ─────────────────────────────────────────────────────────────
/**
 * 云海 · 上下文分层核心
 *
 * 模型无关、零依赖：吃任意格式的对话记录，吐出「热 / 温 / 冷」三层处理方案。
 * 全部判定是本地结构计算，不花钱、不调模型。
 *
 * 被两个版本共用：
 *   - yunhai/hooks/tender-core.js      （Claude Code 专用版，由 tools/sync-core.mjs 同步）
 *   - yunhai-universal/src/            （通用版，MCP / CLI）
 * 改这里，然后跑 `npm run sync`。
 */

export const VERSION = '0.1.0'

export const DEFAULTS = Object.freeze({
  /** 到这里只提示，不动手 */
  soft: 300_000,
  /** 到这里自动压缩 */
  hard: 400_000,
  /** 每轮结束后超过这个数，给出处理建议 */
  postTurn: 200_000,
  /** 最近几轮视为热层，原样保留 */
  hotTurns: 2,
  /** 至少这么老的轮次才可能进冷层 */
  coldAfter: 12,
  /** 工具输出占比超过这个值，且够老，判为冷 */
  toolShareCold: 0.6,
})

/* ------------------------------------------------------------------ 估算 */

const CJK = /[　-鿿가-힯豈-﫿＀-￯]/

/**
 * 估算一段文本的 token 数。
 * 中日韩字符按 1 token/字，其余按 4 字符/token —— 比统一 chars/2.5 更接近真实分词器。
 */
export function estimateTokens(text) {
  if (!text) return 0
  let cjk = 0
  let other = 0
  for (const ch of text) {
    if (CJK.test(ch)) cjk += 1
    else other += 1
  }
  return Math.ceil(cjk + other / 4)
}

export function k(n) {
  if (!Number.isFinite(n)) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`
  return String(Math.round(n))
}

/** 用户提示的前 120 字做指纹：跨压缩稳定，用来记住「这轮保留 / 这轮丢掉」。 */
export function fingerprint(text) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
  let h = 2166136261
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return `${(h >>> 0).toString(36)}:${s.length}`
}

/* -------------------------------------------------------------- 规范化 */

function toText(value) {
  if (value == null) return ''
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(toText).join('\n')
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text
    try {
      return JSON.stringify(value)
    } catch {
      return ''
    }
  }
  return String(value)
}

/**
 * 把一行记录归一成 { role, text, toolUses, toolResults }。
 * 认得 Claude Code 的记录、OpenAI 的 content、Anthropic 的 blocks，以及本项目的简化形态。
 */
export function normalizeMessage(entry) {
  if (!entry || typeof entry !== 'object') return null
  // Claude Code 的 JSONL：{ type: 'user'|'assistant', message: {...} }；其余行（summary、system）跳过
  if (entry.message == null && entry.type && entry.type !== 'user' && entry.type !== 'assistant') {
    return null
  }
  const msg = entry.message && typeof entry.message === 'object' ? entry.message : entry
  const role = msg.role === 'assistant' || msg.role === 'model' ? 'assistant' : 'user'
  let text = ''
  const toolUses = []
  const toolResults = []

  const content = msg.content ?? msg.text ?? ''
  if (typeof content === 'string') {
    text = content
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (block == null) continue
      if (typeof block === 'string') {
        text += block
        continue
      }
      switch (block.type) {
        case 'thinking':
        case 'redacted_thinking':
          break
        case 'tool_use':
          toolUses.push({
            id: block.id,
            name: block.name,
            text: typeof block.input === 'string' ? block.input : toText(block.input),
          })
          break
        case 'tool_result':
          toolResults.push({
            tool_use_id: block.tool_use_id,
            text: toText(block.content),
            isError: Boolean(block.is_error),
          })
          break
        default:
          if (typeof block.text === 'string') text += block.text
      }
    }
  }

  // 已经是 { role, text, toolUses } 的简化形态
  if (Array.isArray(msg.toolUses)) {
    for (const use of msg.toolUses) {
      if (!use || typeof use !== 'object') continue
      toolUses.push({
        id: use.id,
        name: use.name,
        text: toText(use.text ?? use.input),
        result: typeof use.result === 'string' ? use.result : undefined,
        isError: Boolean(use.isError),
      })
    }
  }
  if (Array.isArray(msg.toolResults)) {
    for (const res of msg.toolResults) {
      if (!res || typeof res !== 'object') continue
      toolResults.push(res)
    }
  }

  return { role, text, toolUses, toolResults }
}

/** 一次工具调用的全部文本开销。 */
function toolText(m) {
  let s = ''
  for (const use of m.toolUses ?? []) {
    s += use.name ?? ''
    if (use.text) s += use.text
    if (use.result) s += use.result
    if (use.isError) s += ' !'
  }
  for (const res of m.toolResults ?? []) if (res.text) s += res.text
  return s
}

export function tokensOf(m) {
  return estimateTokens(m.text) + estimateTokens(toolText(m))
}

/* ---------------------------------------------------------------- 分层 */

/**
 * 一轮 = 一条真正的用户提示，加上它之后直到下一条提示之前的所有消息。
 * 工具结果的回执也是 user 角色，但它带着 toolResults，不算新的一轮。
 */
export function groupsOf(messages) {
  const out = []
  let cur
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]
    const isPrompt = m.role === 'user' && !(m.toolResults && m.toolResults.length > 0)
    if (!cur || isPrompt) {
      cur = {
        key: fingerprint(m.text || `#${i}`),
        from: i,
        to: i,
        text: m.text,
        tokens: 0,
        textTokens: 0,
        toolTokens: 0,
        isPrompt,
      }
      out.push(cur)
    }
    cur.to = i
    const t = estimateTokens(m.text)
    cur.textTokens += t
    cur.toolTokens += Math.max(0, tokensOf(m) - t)
    cur.tokens += tokensOf(m)
  }
  return out
}

/**
 * 三层判定，纯结构，不调模型：
 *   热 = 最近 hotTurns 轮，或被显式标成 hot；
 *   冷 = 被显式标成 cold，或够老且六成以上是工具输出；
 *   其余为温。
 */
export function makePlan(messages, config = {}, marks = {}) {
  const cfg = { ...DEFAULTS, ...config }
  const groups = groupsOf(messages)
  const n = groups.length
  const hot = []
  const warm = []
  const cold = []
  const drop = new Set()

  for (let g = 0; g < n; g += 1) {
    const grp = groups[g]
    const age = n - 1 - g
    const mark = marks[grp.key]
    const isHot = mark === 'hot' || age < cfg.hotTurns
    const toolShare = grp.tokens > 0 ? grp.toolTokens / grp.tokens : 0
    const isCold = !isHot && (mark === 'cold' || (age >= cfg.coldAfter && toolShare > cfg.toolShareCold))

    if (isHot) hot.push(grp)
    else if (isCold) {
      cold.push(grp)
      for (let i = grp.from; i <= grp.to; i += 1) drop.add(i)
    } else warm.push(grp)
  }

  const sum = xs => xs.reduce((a, b) => a + b.tokens, 0)
  return {
    groups,
    hot,
    warm,
    cold,
    drop,
    hotTokens: sum(hot),
    warmTokens: sum(warm),
    coldTokens: sum(cold),
  }
}

export function zoneOf(tokens, config = {}) {
  const cfg = { ...DEFAULTS, ...config }
  if (tokens >= cfg.hard) return 'hard'
  if (tokens >= cfg.soft) return 'soft'
  return 'idle'
}

/* ---------------------------------------------------------------- 输出 */

/** 交给摘要模型的三层说明。这是整个插件唯一新增的模型开销。 */
// The summarizer may still see cold turns (a host can skip the hook that removes them), so name them.
function coldOpenings(cold, limit = 12, width = 30) {
  const heads = cold
    .slice(0, limit)
    .map(g => g.text.replace(/\s+/g, ' ').trim().slice(0, width))
    .filter(Boolean)
  return heads.length === 0 ? '' : `这几轮的开头是：${heads.map(h => `「${h}」`).join('')}`
}

/* ---------------------------------------------------------------- 钉层 */

/**
 * 钉层与热温冷平行：一张纸条记一件「后面会用、中间用不上」的事，指向一份备忘录。
 * 纸条不参与压缩，每次压缩都原样抄进摘要；平时只在触发词出现时才递出来。
 */
export const PIN_LIMITS = Object.freeze({ count: 12, note: 120, triggers: 8 })

export function makePin(input, id, now = 0) {
  const note = String(input?.note ?? '').replace(/\s+/g, ' ').trim()
  if (!note) throw new Error('纸条内容不能为空')
  if ([...note].length > PIN_LIMITS.note) throw new Error(`纸条最多 ${PIN_LIMITS.note} 字，细节写进备忘录`)
  const triggers = [...new Set((input?.triggers ?? []).map(t => String(t).trim()).filter(Boolean))]
  if (triggers.length === 0) throw new Error('至少给一个触发词')
  if (triggers.length > PIN_LIMITS.triggers) throw new Error(`触发词最多 ${PIN_LIMITS.triggers} 个`)
  const memo = typeof input?.memo === 'string' && input.memo.trim() ? input.memo.trim() : undefined
  return { id, note, triggers, memo, at: now }
}

export function matchPins(pins, text) {
  const s = String(text ?? '').toLowerCase()
  if (!s) return []
  return pins.filter(p => p.triggers.some(t => s.includes(t.toLowerCase())))
}

export function pinLines(pins) {
  return pins.map(p => `${p.id}. ${p.note}${p.memo ? `（备忘录：${p.memo}）` : ''}`)
}

/**
 * 交给摘要模型的说明。
 * replace 时整段由调用方（模型自己）写，云海只在后面补上钉层，保证纸条不丢。
 */
export function instructionsFor(plan, extra, { pins = [], replace = false } = {}) {
  const pinBlock =
    pins.length === 0
      ? null
      : `钉层（${pins.length} 条纸条，逐字抄进摘要，不要改写、合并或省略）：\n${pinLines(pins).join('\n')}`
  if (replace && extra) return [extra, pinBlock].filter(Boolean).join('\n')
  const lines = [
    '本次压缩由云海（yunhai）分三层执行。',
    `热层（最近 ${plan.hot.length} 轮，约 ${plan.hotTokens} tokens）：原样保留用户指令、结论、文件路径、命令与错误原文，不要改写或省略。`,
    `温层（${plan.warm.length} 轮，约 ${plan.warmTokens} tokens）：压缩成要点，只保留决策、结果和仍未完成的事项。`,
    plan.cold.length === 0
      ? null
      : `冷层（${plan.cold.length} 轮，约 ${plan.coldTokens} tokens）：工具过程与试错，不要写进摘要，也不要复原。` +
        coldOpenings(plan.cold),
    pinBlock,
    '摘要结构：目标与当前状态 / 已确认的决策与约束 / 未完成事项 / 关键文件与命令 / 用户明确的偏好与否决。',
    extra ? `补充要求：${extra}` : null,
  ]
  return lines.filter(Boolean).join('\n')
}

/**
 * 可整理的轮次清单。跳过热层，只给够判断用的短预览，避免把要清理的内容又读一遍。
 */
export function triageRows(plan, { config = {}, limit = 40, preview = 60 } = {}) {
  const cfg = { ...DEFAULTS, ...config }
  const n = plan.groups.length
  const coldKeys = new Set(plan.cold.map(g => g.key))
  const rows = []
  for (let g = 0; g < n; g += 1) {
    const grp = plan.groups[g]
    const age = n - 1 - g
    if (age < cfg.hotTurns) continue
    const bucket = coldKeys.has(grp.key) ? 'cold' : 'warm'
    const text = grp.text.replace(/\s+/g, ' ').trim().slice(0, preview)
    rows.push({ index: g, age, bucket, tokens: grp.tokens, preview: text })
    if (rows.length >= limit) break
  }
  return rows
}

export function formatRows(rows) {
  return rows.map(r => `${r.index}. [${r.age}轮前·${r.bucket}·约${k(r.tokens)}] ${r.preview}`)
}

/* -------------------------------------------------------------- 读记录 */

/**
 * 解析一份对话记录：JSON 数组、JSONL 都可。
 * 非 JSON 的行会被忽略，所以直接喂原始 transcript 也安全。
 */
export function parseTranscript(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return []
  if (text.startsWith('[')) {
    try {
      const arr = JSON.parse(text)
      if (Array.isArray(arr)) return arr.map(normalizeMessage).filter(Boolean)
    } catch {
      /* 落到按行解析 */
    }
  }
  const rows = []
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim()
    if (!s || (s[0] !== '{' && s[0] !== '[')) continue
    try {
      const value = JSON.parse(s)
      if (Array.isArray(value)) rows.push(...value)
      else rows.push(value)
    } catch {
      /* 忽略坏行 */
    }
  }
  return sinceLastCompaction(rows).map(normalizeMessage).filter(Boolean)
}

/**
 * Claude Code 的记录在每次压缩后追加，旧内容仍留在文件里。
 * 只取最后一条 compact_boundary 之后的行，再把压缩时保留下来的消息接回锚点（摘要）之后。
 */
export function sinceLastCompaction(rows) {
  let at = -1
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const r = rows[i]
    if (r && r.type === 'system' && r.subtype === 'compact_boundary') {
      at = i
      break
    }
  }
  if (at < 0) return rows
  const after = rows.slice(at + 1)
  const kept = rows[at].compactMetadata?.preservedMessages
  const ids = new Set(Array.isArray(kept?.uuids) ? kept.uuids : [])
  if (ids.size === 0) return after
  const preserved = rows.slice(0, at).filter(r => r && ids.has(r.uuid))
  const anchor = after.findIndex(r => r && r.uuid === kept.anchorUuid)
  const cut = anchor < 0 ? 0 : anchor + 1
  return [...after.slice(0, cut), ...preserved, ...after.slice(cut)]
}

/** 把一份记录汇总成给人看的状态报告。 */
export function report(messages, { config = {}, marks = {}, tokens, window } = {}) {
  const cfg = { ...DEFAULTS, ...config }
  const plan = makePlan(messages, cfg, marks)
  const used = typeof tokens === 'number' ? tokens : plan.hotTokens + plan.warmTokens + plan.coldTokens
  const zone = zoneOf(used, cfg)
  const rows = triageRows(plan, { config: cfg })
  const lines = [
    `上下文约 ${k(used)}${window ? ` / ${k(window)}（${Math.round((used / window) * 100)}%）` : ''} · ${zone}`,
    `热 ${k(plan.hotTokens)}（${plan.hot.length} 轮，原样保留）`,
    `温 ${k(plan.warmTokens)}（${plan.warm.length} 轮，压缩成摘要）`,
    `冷 ${k(plan.coldTokens)}（${plan.cold.length} 轮，下次压缩时排除）`,
    `阈值 soft ${k(cfg.soft)} / hard ${k(cfg.hard)} / 每轮后 ${k(cfg.postTurn)}`,
    `共 ${messages.length} 条消息、${plan.groups.length} 轮。`,
  ]
  if (rows.length === 0) lines.push('除热层外没有可整理的轮次。')
  else lines.push('可整理的轮次：', ...formatRows(rows))
  return { plan, zone, used, rows, text: lines.join('\n') }
}
