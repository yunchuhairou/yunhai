import { expect, test } from 'claude-code/testing'

import { DEFAULTS, instructionsFor, makePlan } from './tender-core.js'

const measure = (tokens: number) => ({
  context: { tokens, window: 1_000_000, percent: Math.round(tokens / 10_000) },
  rateLimits: [],
  changed: ['context'] as const,
})

test('软阈值只提示，不动手', async ($, on) => {
  const status: string[] = []
  const compactions: unknown[] = []
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.status', (_, e) => {
    status.push(String(e.text))
    return { value: undefined }
  })
  on('session.compact', (_, e) => {
    compactions.push(e.instructions)
    return { messages: e.messages ?? [], tokensBefore: 1, tokensAfter: 1 }
  })

  await $.session.measure({ ...measure(312_000), changed: ['context'] })

  expect(status.join('\n')).toContain('312K')
  expect(status.join('\n')).toContain('soft')
  expect(compactions.length).toBe(0)
})

test('低于软阈值时完全静止', async ($, on) => {
  const compactions: unknown[] = []
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.status', () => ({ value: undefined }))
  on('session.compact', (_, e) => {
    compactions.push(e.instructions)
    return { messages: e.messages ?? [], tokensBefore: 1, tokensAfter: 1 }
  })

  await $.session.measure({ ...measure(120_000), changed: ['context'] })
  expect(compactions.length).toBe(0)
})

const turnEnd = { answer: '', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' } as const

const usageAt = (tokens: number) =>
  ({
    value: { startedAt: 0, context: { tokens, window: 1_000_000, percent: Math.round(tokens / 10_000) }, rateLimits: [] },
  }) as any

test('硬阈值在一轮结束时用 /compact 处理，测量时不动手', async ($, on) => {
  const compacts: string[] = []
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.status', () => ({ value: undefined }))
  on('session.usage', () => usageAt(405_000))
  on('turn.complete', () => ({ text: '' }))
  on('command.run', (_, e) => {
    if (e.command === 'compact') compacts.push(String(e.args ?? ''))
    return { text: '' }
  })

  await $.session.measure({ ...measure(405_000), changed: ['context'] })
  expect(compacts.length).toBe(0)

  await $.turn.complete(turnEnd)
  expect(compacts.length).toBe(1)
})

test('软阈值且没人要求时，轮末也不动手', async ($, on) => {
  const compacts: string[] = []
  on('session.usage', () => usageAt(320_000))
  on('turn.complete', () => ({ text: '' }))
  on('command.run', (_, e) => {
    if (e.command === 'compact') compacts.push(String(e.args ?? ''))
    return { text: '' }
  })

  await $.turn.complete(turnEnd)
  expect(compacts.length).toBe(0)
})

test('压缩失败后留到下一轮，补充要求不丢', async ($, on) => {
  const compacts: string[] = []
  let fail = true
  on('session.usage', () => usageAt(320_000))
  on('turn.complete', () => ({ text: '' }))
  on('command.run', (_, e) => {
    if (e.command !== 'compact') return { text: '' }
    if (fail) throw new Error('busy')
    compacts.push(String(e.args ?? ''))
    return { text: '' }
  })

  await $.command.run({ command: 'ctx-now', args: '保留接口签名' } as any)
  await $.turn.complete(turnEnd)
  expect(compacts.length).toBe(0)

  fail = false
  await $.turn.complete(turnEnd)
  expect(compacts.length).toBe(1)
  expect(compacts[0]).toContain('保留接口签名')
})

test('分层：最近两轮是热，老的纯工具轮会被排除', () => {
  const big = 'x'.repeat(20_000)
  const messages = [
    { role: 'user' as const, text: '老任务一', toolUses: [] },
    { role: 'assistant' as const, text: '', toolUses: [{ id: 'a', name: 'Bash', result: big }] },
    { role: 'assistant' as const, text: '', toolUses: [{ id: 'b', name: 'Read', result: big }] },
    { role: 'user' as const, text: '老任务二', toolUses: [] },
    { role: 'assistant' as const, text: '结论：用方案 B。', toolUses: [] },
    { role: 'user' as const, text: '继续', toolUses: [] },
    { role: 'assistant' as const, text: '好的。', toolUses: [] },
  ]

  const plan = makePlan(messages, { ...DEFAULTS, coldAfter: 2 }, {})

  expect(plan.groups.length).toBe(3)
  expect(plan.hot.length).toBe(2)
  expect(plan.cold.length).toBe(1)
  expect([...plan.drop].sort((a, b) => a - b)).toEqual([0, 1, 2])
})

test('标记优先于默认规则', () => {
  const messages = [
    { role: 'user' as const, text: '必须保留的决定', toolUses: [] },
    { role: 'assistant' as const, text: '记录下来了。', toolUses: [] },
  ]
  const plan = makePlan(messages, DEFAULTS, {})
  const key = plan.groups[0]!.key
  const marked = makePlan(messages, { ...DEFAULTS, coldAfter: 0 }, { [key]: 'hot' })

  expect(marked.hot.length).toBe(1)
  expect(marked.drop.size).toBe(0)
})

test('摘要说明写出了三层各自的要求', () => {
  const messages = [
    { role: 'user' as const, text: '第一轮', toolUses: [] },
    { role: 'assistant' as const, text: '嗯', toolUses: [] },
    { role: 'user' as const, text: '第二轮', toolUses: [] },
    { role: 'assistant' as const, text: '好', toolUses: [] },
  ]
  const text = instructionsFor(makePlan(messages, DEFAULTS, {}), '重点保留接口签名')
  expect(text).toContain('热层')
  expect(text).toContain('温层')
  expect(text).toContain('重点保留接口签名')
})

test('分层只看压缩后真正发出去的消息', async ($, on) => {
  const old = { role: 'user', text: '压缩前的旧行', toolUses: [] }
  on('session.messages', (_, e) =>
    e.as === 'api'
      ? {
          value: [
            { role: 'user', content: [{ type: 'text', text: '摘要' }] },
            { role: 'assistant', content: [{ type: 'text', text: '好' }] },
          ],
        }
      : { value: [old, old, old] as any },
  )

  const r = await $.tool.call({ tool: 'mcp__yunhai__context_tender', action: 'status' })

  expect(String(r.result)).toContain('共 2 条消息、1 轮')
})

const TOOL = 'mcp__yunhai__context_tender'

const say = (text: string) => ({ text, wait: false, origin: { kind: 'composer' } }) as const

/** 引擎底层的替身：提交原样进入、测量原样返回、消息为空。 */
const engine = (on: any) => {
  on('prompt.submit', (_: unknown, e: any) => ({ text: e.text, context: e.context }))
  on('session.measure', (_: unknown, e: any) => ({ changed: e.changed }))
  on('ui.status', () => ({ value: undefined }))
  on('session.messages', () => ({ value: [] }))
}

test('纸条：用户提到触发词时递给模型，没提到时不出现', async ($, on) => {
  engine(on)
  await $.tool.call({
    tool: TOOL,
    action: 'pin',
    note: '第九章结尾要回收玉佩的伏笔',
    triggers: ['玉佩', '第九章'],
    memo: '.yunhai/memo/玉佩.md',
  })

  const hit = await $.prompt.submit(say('开始写第九章吧'))
  const miss = await $.prompt.submit(say('先改一下第三章的错字'))

  expect((hit.context ?? []).join('\n')).toContain('玉佩的伏笔')
  expect((hit.context ?? []).join('\n')).toContain('.yunhai/memo/玉佩.md')
  expect((miss.context ?? []).join('\n')).not.toContain('玉佩')
})

test('纸条太长或没有触发词时不收', async $ => {
  const long = await $.tool.call({ tool: TOOL, action: 'pin', note: '字'.repeat(200), triggers: ['x'] })
  const bare = await $.tool.call({ tool: TOOL, action: 'pin', note: '记一下' })
  expect(String(long.result)).toContain('没钉上')
  expect(String(bare.result)).toContain('没钉上')
})

test('过硬阈值先给模型一轮自己决定，没安排才兜底', async ($, on) => {
  engine(on)
  const compacts: string[] = []
  let tokens = 100_000
  on('session.usage', () => usageAt(tokens))
  on('turn.complete', () => ({ text: '' }))
  on('command.run', (_, e) => {
    if (e.command === 'compact') compacts.push(String(e.args ?? ''))
    return { text: '' }
  })

  await $.session.measure({ ...measure(100_000), changed: ['context'] })
  await $.prompt.submit(say('你好'))

  tokens = 405_000
  await $.turn.complete(turnEnd)
  expect(compacts.length).toBe(0)

  await $.session.measure({ ...measure(405_000), changed: ['context'] })
  const warned = await $.prompt.submit(say('继续'))
  expect((warned.context ?? []).join('\n')).toContain('硬阈值')

  await $.turn.complete(turnEnd)
  expect(compacts.length).toBe(1)
})

test('模型写的完整说明原样交给 /compact，后面补上钉层', async ($, on) => {
  engine(on)
  const compacts: string[] = []
  on('session.usage', () => usageAt(250_000))
  on('turn.complete', () => ({ text: '' }))
  on('command.run', (_, e) => {
    if (e.command === 'compact') compacts.push(String(e.args ?? ''))
    return { text: '' }
  })

  await $.tool.call({ tool: TOOL, action: 'pin', note: '接口名定为 tender', triggers: ['接口'] })
  await $.tool.call({ tool: TOOL, action: 'triage', instructions: '只留下结论，过程全部丢掉。', replace: true })
  await $.turn.complete(turnEnd)

  expect(compacts.length).toBe(1)
  expect(compacts[0]!.startsWith('只留下结论，过程全部丢掉。')).toBe(true)
  expect(compacts[0]).toContain('接口名定为 tender')
  expect(compacts[0]).not.toContain('分三层执行')
})

test('模型定的时机没到就不动手', async ($, on) => {
  engine(on)
  const compacts: string[] = []
  let tokens = 250_000
  on('session.usage', () => usageAt(tokens))
  on('turn.complete', () => ({ text: '' }))
  on('command.run', (_, e) => {
    if (e.command === 'compact') compacts.push(String(e.args ?? ''))
    return { text: '' }
  })

  await $.tool.call({ tool: TOOL, action: 'triage', at: 350_000 })
  await $.turn.complete(turnEnd)
  expect(compacts.length).toBe(0)

  tokens = 352_000
  await $.turn.complete(turnEnd)
  expect(compacts.length).toBe(1)
})

test('工具调用返回字符串，不是对象', async ($) => {
  const r = await $.tool.call({ tool: 'mcp__yunhai__context_tender', action: 'tune', soft: 250_000 })

  expect(r.deny).toBeUndefined()
  expect(typeof r.result).toBe('string')
  expect(String(r.result)).toContain('250K')
})
