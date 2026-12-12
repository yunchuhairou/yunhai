import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  DEFAULTS,
  estimateTokens,
  fingerprint,
  groupsOf,
  instructionsFor,
  makePin,
  makePlan,
  matchPins,
  normalizeMessage,
  parseTranscript,
  report,
  triageRows,
  zoneOf,
} from '../src/tender-core.mjs'

const turn = (role, text, extra = {}) => ({ role, text, toolUses: [], ...extra })

test('token estimation separates CJK from latin text', () => {
  assert.equal(estimateTokens(''), 0)
  assert.equal(estimateTokens('中'.repeat(100)), 100)
  assert.equal(estimateTokens('abcd'), 1)
  // 混合：100 个汉字 + 400 个拉丁字符 = 100 + 100
  assert.equal(estimateTokens('中'.repeat(100) + 'a'.repeat(400)), 200)
})

test('fingerprint is stable and whitespace-insensitive', () => {
  assert.equal(fingerprint('你好  世界'), fingerprint(' 你好 世界 '))
  assert.notEqual(fingerprint('你好世界'), fingerprint('你好，世界'))
})

test('anchor turns split on real prompts, not on tool result rows', () => {
  const messages = [
    turn('user', '任务一'),
    turn('assistant', '', { toolUses: [{ name: 'Bash', result: 'x'.repeat(400) }] }),
    turn('user', '', { toolResults: [{ text: 'x'.repeat(400) }] }),
    turn('assistant', '结论'),
    turn('user', '任务二'),
  ]
  const groups = groupsOf(messages)
  assert.equal(groups.length, 2)
  assert.equal(groups[0].to, 3)
  assert.equal(groups[1].from, 4)
})

test('hot tier is the last N turns', () => {
  const messages = [turn('user', 'a'), turn('assistant', 'b'), turn('user', 'c'), turn('assistant', 'd')]
  const plan = makePlan(messages, DEFAULTS, {})
  // user/assistant 交替，所以是两轮
  assert.equal(plan.groups.length, 2)
  assert.equal(plan.hot.length, DEFAULTS.hotTurns)
})

test('old tool-heavy turns fall to the cold tier and are dropped', () => {
  const big = 'o'.repeat(20_000)
  const messages = [
    turn('user', '老任务'),
    turn('assistant', '', { toolUses: [{ name: 'Bash', result: big }] }),
    turn('assistant', '', { toolUses: [{ name: 'Read', result: big }] }),
    turn('user', '新任务'),
    turn('assistant', '好的'),
  ]
  const plan = makePlan(messages, { ...DEFAULTS, coldAfter: 1, hotTurns: 1 }, {})
  assert.equal(plan.cold.length, 1)
  assert.deepEqual([...plan.drop].sort((a, b) => a - b), [0, 1, 2])
})

test('a recent big tool turn is not cold just because it is big', () => {
  const big = 'o'.repeat(50_000)
  const messages = [
    turn('user', '任务'),
    turn('assistant', '', { toolUses: [{ name: 'Bash', result: big }] }),
    turn('user', '继续'),
  ]
  const plan = makePlan(messages, DEFAULTS, {})
  assert.equal(plan.cold.length, 0)
})

test('explicit marks beat the default rules', () => {
  const messages = [turn('user', '必须保留的决定'), turn('assistant', '记下了')]
  const plan = makePlan(messages, { ...DEFAULTS, coldAfter: 0 }, {})
  const key = plan.groups[0].key
  const marked = makePlan(messages, { ...DEFAULTS, coldAfter: 0 }, { [key]: 'hot' })
  assert.equal(marked.hot.length, 1)
  assert.equal(marked.drop.size, 0)
})

test('zones follow the thresholds', () => {
  assert.equal(zoneOf(0, DEFAULTS), 'idle')
  assert.equal(zoneOf(299_999, DEFAULTS), 'idle')
  assert.equal(zoneOf(300_000, DEFAULTS), 'soft')
  assert.equal(zoneOf(399_999, DEFAULTS), 'soft')
  assert.equal(zoneOf(400_000, DEFAULTS), 'hard')
})

test('instructions name all three tiers and carry the extra note', () => {
  const messages = [turn('user', 'a'), turn('assistant', 'b'), turn('user', 'c'), turn('assistant', 'd')]
  const text = instructionsFor(makePlan(messages, DEFAULTS, {}), 'keep the API signature')
  assert.match(text, /热层/)
  assert.match(text, /温层/)
  assert.match(text, /keep the API signature/)
})

test('triage rows skip the hot tier and preview only 60 characters', () => {
  const long = 'x'.repeat(500)
  const messages = [
    turn('user', long),
    turn('assistant', 'ok'),
    turn('user', 'newest'),
  ]
  const plan = makePlan(messages, { ...DEFAULTS, hotTurns: 1 }, {})
  const rows = triageRows(plan, { config: { ...DEFAULTS, hotTurns: 1 } })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].index, 0)
  assert.ok(rows[0].preview.length <= 60)
})

test('parses JSONL, JSON arrays and Anthropic-style content blocks', () => {
  const jsonl = [
    JSON.stringify({ type: 'user', message: { role: 'user', content: '直接字符串' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '块' }] } }),
    JSON.stringify({ type: 'summary', summary: '忽略我' }),
    'not json at all',
  ].join('\n')
  const rows = parseTranscript(jsonl)
  assert.equal(rows.length, 2)
  assert.equal(rows[0].text, '直接字符串')
  assert.equal(rows[1].text, '块')

  const arr = parseTranscript(
    JSON.stringify([
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { cmd: 'ls' } }] },
    ]),
  )
  assert.equal(arr.length, 2)
  assert.equal(arr[1].toolUses[0].name, 'Bash')
})

test('normalizeMessage keeps tool results out of the prompt text', () => {
  const row = normalizeMessage({
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: 'a', content: [{ type: 'text', text: '输出' }] }],
  })
  assert.equal(row.text, '')
  assert.equal(row.toolResults[0].text, '输出')
})

test('report states the zone and the tier totals', () => {
  const messages = [turn('user', '任务'), turn('assistant', '好的')]
  const out = report(messages, { tokens: 350_000, window: 1_000_000 })
  assert.equal(out.zone, 'soft')
  assert.match(out.text, /350K/)
  assert.match(out.text, /35%/)
})

test('a Claude Code transcript is read from its last compaction on, preserved rows after the summary', () => {
  const row = (uuid, role, content) => JSON.stringify({ type: role, uuid, message: { role, content } })
  const raw = [
    row('a', 'user', '压缩前的旧任务'),
    row('b', 'assistant', '旧回答'),
    row('k', 'user', '保留下来的那句'),
    JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      compactMetadata: { preservedMessages: { anchorUuid: 's', uuids: ['k'] } },
    }),
    row('s', 'user', '摘要'),
    row('n', 'user', '压缩后的新问题'),
  ].join('\n')

  assert.deepEqual(
    parseTranscript(raw).map(m => m.text),
    ['摘要', '保留下来的那句', '压缩后的新问题'],
  )
})

test('pins: validated, matched by trigger, carried verbatim into compaction instructions', () => {
  assert.throws(() => makePin({ note: '', triggers: ['a'] }, 'p1'))
  assert.throws(() => makePin({ note: 'ok', triggers: [] }, 'p1'))
  const pin = makePin({ note: '结局要回到雪山', triggers: ['结局', 'Ending'], memo: 'm.md' }, 'p1')

  assert.equal(matchPins([pin], '我们来谈谈 ending').length, 1)
  assert.equal(matchPins([pin], '改一下开头').length, 0)

  const plan = makePlan([turn('user', 'a'), turn('assistant', 'b')], DEFAULTS, {})
  const layered = instructionsFor(plan, undefined, { pins: [pin] })
  assert.match(layered, /钉层/)
  assert.match(layered, /结局要回到雪山（备忘录：m\.md）/)

  const own = instructionsFor(plan, '我自己写的说明', { pins: [pin], replace: true })
  assert.ok(own.startsWith('我自己写的说明'))
  assert.doesNotMatch(own, /分三层/)
  assert.match(own, /结局要回到雪山/)
})

test('parseTranscript tolerates empty input', () => {
  assert.deepEqual(parseTranscript(''), [])
  assert.deepEqual(parseTranscript(null), [])
})
