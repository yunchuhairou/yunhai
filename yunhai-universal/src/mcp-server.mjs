#!/usr/bin/env node
/**
 * Yunhai MCP server (stdio).
 *
 * Exposes the context layering engine to any MCP client — Claude Code, Cursor,
 * Windsurf, Cline, Zed, or anything else that speaks MCP. Zero dependencies:
 * JSON-RPC 2.0, newline-delimited, on stdin/stdout.
 */
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'

import {
  DEFAULTS,
  VERSION,
  instructionsFor,
  makePlan,
  parseTranscript,
  report,
  triageRows,
} from './tender-core.mjs'

const SERVER_INFO = { name: 'yunhai', version: VERSION }
const PROTOCOL_FALLBACK = '2024-11-05'

const TOOL = {
  name: 'yunhai',
  description: [
    'Self-managing context layering.',
    'Splits a conversation into hot / warm / cold tiers and tells you exactly what to keep verbatim,',
    'what to summarize, and what to drop before compacting. All judgment is local structure',
    'analysis (turn age, size, tool-output ratio) — it never spends model tokens to decide.',
    '',
    'action=status : report tier sizes and list the turns you may triage',
    'action=plan   : given keep/drop turn indexes, return the compaction instructions to follow',
    'action=tune   : change thresholds',
    'action=parse  : dry-run the parser on a transcript file (row count and per-turn preview)',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['status', 'plan', 'tune', 'parse'] },
      transcriptPath: {
        type: 'string',
        description: 'Path to a .json / .jsonl conversation. Omit to use `messages`.',
      },
      messages: {
        type: 'array',
        description: 'Conversation rows inline, in the client\'s own format.',
        items: { type: 'object' },
      },
      tokens: {
        type: 'number',
        description: 'Current context size in tokens, if the client knows it.',
      },
      window: { type: 'number', description: 'Context window size in tokens.' },
      keep: { type: 'array', items: { type: 'number' }, description: 'Turn indexes to keep verbatim.' },
      drop: { type: 'array', items: { type: 'number' }, description: 'Turn indexes to drop before summarizing.' },
      instructions: { type: 'string', description: 'Extra guidance for the summary.' },
      soft: { type: 'number' },
      hard: { type: 'number' },
      postTurn: { type: 'number' },
      hotTurns: { type: 'number' },
      coldAfter: { type: 'number' },
    },
    required: ['action'],
  },
}

/** @type {Record<string, number>} */
let config = { ...DEFAULTS }
/** Turn fingerprint -> tier. Survives compaction because it keys on prompt text. */
let marks = {}

function text(content) {
  return { content: [{ type: 'text', text: content }] }
}

async function loadMessages(args) {
  if (Array.isArray(args.messages) && args.messages.length > 0) return args.messages
  if (typeof args.transcriptPath === 'string' && args.transcriptPath) {
    const raw = await readFile(args.transcriptPath, 'utf8')
    return parseTranscript(raw)
  }
  throw new Error('give me either `transcriptPath` or a non-empty `messages` array')
}

async function callTool(args) {
  const action = args?.action ?? 'status'

  if (action === 'tune') {
    for (const key of ['soft', 'hard', 'postTurn', 'hotTurns', 'coldAfter']) {
      if (typeof args[key] === 'number') config[key] = args[key]
    }
    return text(
      `Thresholds: soft ${config.soft} / hard ${config.hard} / postTurn ${config.postTurn} / ` +
        `hotTurns ${config.hotTurns} / coldAfter ${config.coldAfter}`,
    )
  }

  const messages = await loadMessages(args)

  if (action === 'parse') {
    const plan = makePlan(messages, config, marks)
    const head = messages.slice(0, 5).map((m, i) => `${i}. ${m.role}: ${m.text.slice(0, 50)}`)
    return text(
      `Parsed ${messages.length} messages into ${plan.groups.length} turns.` +
        (head.length ? `\n${head.join('\n')}` : ''),
    )
  }

  if (action === 'plan') {
    const plan = makePlan(messages, config, marks)
    for (const index of args.keep ?? []) {
      const group = plan.groups[index]
      if (group) marks[group.key] = 'hot'
    }
    for (const index of args.drop ?? []) {
      const group = plan.groups[index]
      if (group) marks[group.key] = 'cold'
    }
    const instructions = instructionsFor(plan, args.instructions || undefined)
    const rows = triageRows(plan, { config })
    return text(
      [
        `Turns: ${plan.groups.length}. Hot ${plan.hot.length} / warm ${plan.warm.length} / cold ${plan.cold.length}.`,
        `Drop ${plan.drop.size} messages (~${plan.coldTokens} tokens) before summarizing.`,
        '',
        'Follow these while compacting:',
        instructions,
        '',
        'Triage list (for reference):',
        rows.length ? rows.map(r => `${r.index}. [${r.age} back · ${r.bucket}] ${r.preview}`).join('\n') : '(none)',
      ].join('\n'),
    )
  }

  const result = report(messages, {
    config,
    marks,
    tokens: typeof args.tokens === 'number' ? args.tokens : undefined,
    window: typeof args.window === 'number' ? args.window : undefined,
  })
  return text(result.text)
}

/* --------------------------------------------------------------- JSON-RPC */

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

async function handle(request) {
  const { id, method, params } = request
  const isNotification = id === undefined || id === null

  try {
    switch (method) {
      case 'initialize':
        return send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion || PROTOCOL_FALLBACK,
            capabilities: { tools: { listChanged: false } },
            serverInfo: SERVER_INFO,
          },
        })

      case 'notifications/initialized':
      case 'initialized':
        return undefined

      case 'ping':
        return send({ jsonrpc: '2.0', id, result: {} })

      case 'tools/list':
        return send({ jsonrpc: '2.0', id, result: { tools: [TOOL] } })

      case 'tools/call': {
        if (params?.name !== TOOL.name) throw new Error(`unknown tool: ${params?.name}`)
        const result = await callTool(params.arguments ?? {})
        return send({ jsonrpc: '2.0', id, result })
      }

      case 'resources/list':
        return send({ jsonrpc: '2.0', id, result: { resources: [] } })

      case 'prompts/list':
        return send({ jsonrpc: '2.0', id, result: { prompts: [] } })

      default:
        if (isNotification) return undefined
        return send({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `method not found: ${method}` },
        })
    }
  } catch (error) {
    if (isNotification) return undefined
    return send({
      jsonrpc: '2.0',
      id,
      error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
    })
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', line => {
  const trimmed = line.trim()
  if (!trimmed) return
  let request
  try {
    request = JSON.parse(trimmed)
  } catch {
    return
  }
  void handle(request)
})
