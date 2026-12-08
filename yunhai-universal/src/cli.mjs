#!/usr/bin/env node
/**
 * Yunhai CLI — for models and shells that speak no MCP.
 *
 *   yunhai scan  <transcript>  [--tokens N] [--window N] [--json]
 *   yunhai plan  <transcript>  [--keep 1,2] [--drop 3,4] [--note "…"]
 *   yunhai prompt              print the summarization instruction template
 */
import { readFile } from 'node:fs/promises'

import {
  DEFAULTS,
  instructionsFor,
  makePlan,
  parseTranscript,
  report,
} from './tender-core.mjs'

function parseArgs(argv) {
  const positional = []
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg.startsWith('--')) {
      const key = arg.slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next
        i += 1
      } else {
        flags[key] = true
      }
    } else {
      positional.push(arg)
    }
  }
  return { positional, flags }
}

function numbers(value) {
  if (!value || value === true) return []
  return String(value)
    .split(',')
    .map(v => Number(v.trim()))
    .filter(n => Number.isInteger(n) && n >= 0)
}

const USAGE = `yunhai — self-managing context layering

  yunhai scan <transcript> [--tokens N] [--window N] [--json]
  yunhai plan <transcript> [--keep 1,2] [--drop 3,4] [--note "text"]
  yunhai prompt

Tiers: hot (keep verbatim) · warm (summarize) · cold (drop before summarizing).
Reads .json or .jsonl; stdin works too (use - as the path).`

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2))
  const command = positional[0]

  if (!command || command === 'help' || flags.help) {
    process.stdout.write(`${USAGE}\n`)
    return
  }

  if (command === 'prompt') {
    const empty = makePlan([], DEFAULTS, {})
    process.stdout.write(`${instructionsFor(empty)}\n`)
    return
  }

  const path = positional[1]
  if (!path) throw new Error('missing transcript path')

  const raw = path === '-' ? await readAll(process.stdin) : await readFile(path, 'utf8')
  const messages = parseTranscript(raw)
  if (messages.length === 0) throw new Error('no usable messages found in that transcript')

  const config = { ...DEFAULTS }
  if (flags['hot-turns']) config.hotTurns = Number(flags['hot-turns'])
  if (flags['cold-after']) config.coldAfter = Number(flags['cold-after'])

  if (command === 'scan') {
    const result = report(messages, {
      config,
      tokens: flags.tokens ? Number(flags.tokens) : undefined,
      window: flags.window ? Number(flags.window) : undefined,
    })
    if (flags.json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            zone: result.zone,
            tokens: result.used,
            hot: { tokens: result.plan.hotTokens, turns: result.plan.hot.length },
            warm: { tokens: result.plan.warmTokens, turns: result.plan.warm.length },
            cold: { tokens: result.plan.coldTokens, turns: result.plan.cold.length },
            rows: result.rows,
          },
          null,
          2,
        )}\n`,
      )
    } else {
      process.stdout.write(`${result.text}\n`)
    }
    return
  }

  if (command === 'plan') {
    const plan = makePlan(messages, config, {})
    const keep = numbers(flags.keep)
    const drop = numbers(flags.drop)
    const kept = new Set()
    for (const index of drop) {
      const group = plan.groups[index]
      if (group) for (let i = group.from; i <= group.to; i += 1) kept.add(i)
    }
    const surviving = kept.size ? messages.filter((_, i) => !kept.has(i)) : messages
    const detail = makePlan(surviving, config, {})
    process.stdout.write(
      [
        `Dropping ${drop.length} turn(s) chosen by you, ${keep.length} kept verbatim.`,
        `Messages: ${messages.length} -> ${surviving.length}.`,
        '',
        instructionsFor(detail, typeof flags.note === 'string' ? flags.note : undefined),
        '',
      ].join('\n'),
    )
    return
  }

  throw new Error(`unknown command: ${command}`)
}

async function readAll(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

main().catch(error => {
  process.stderr.write(`yunhai: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
