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

  await $.command.run({ command: 'ctx-now', args: '保留接口签名' })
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

test('工具调用返回字符串，不是对象', async ($) => {
  const r = await $.tool.call({ tool: 'mcp__yunhai__context_tender', action: 'tune', soft: 250_000 })

  expect(r.deny).toBeUndefined()
  expect(typeof r.result).toBe('string')
  expect(String(r.result)).toContain('250K')
})
