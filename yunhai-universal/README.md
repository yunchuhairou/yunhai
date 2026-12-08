# yunhai-universal

The model-agnostic build: an MCP server and a CLI that share one zero-dependency core. Works with Claude Code, Cursor, Windsurf, Cline, Zed, or any shell script — anywhere you can hand over a conversation transcript.

## Why a transcript instead of live hooks?

Because not every client exposes its context fill. What every client *can* give you is its message history, as a file or as JSON. Yunhai takes that, computes the three tiers, and hands back a compact instruction block the model follows.

## MCP

```jsonc
{
  "mcpServers": {
    "yunhai": {
      "command": "npx",
      "args": ["-y", "yunhai", "--mcp"]
    }
  }
}
```

Or, installed globally: `"command": "yunhai-mcp"`.

One tool, `yunhai`:

```jsonc
// report tiers and list triage candidates
{ "action": "status", "transcriptPath": "session.jsonl" }

// hand over your picks, get the instructions to compact by
{ "action": "plan", "transcriptPath": "session.jsonl", "keep": [0, 1], "drop": [3, 4] }

// tighten the thresholds
{ "action": "tune", "hotTurns": 3, "coldAfter": 8 }
```

`messages` may be passed inline instead of `transcriptPath`, in any of the supported shapes.

## CLI

```
yunhai scan <transcript> [--tokens N] [--window N] [--json]
yunhai plan <transcript> [--keep 1,2] [--drop 3,4] [--note "text"]
yunhai prompt
```

Pipe stdin with `-` as the path: `cat session.jsonl | yunhai scan -`.

## Transcript shapes accepted

- Claude Code `.jsonl` (`{"type":"user","message":{...}}`) — summary/system rows skipped
- Anthropic content blocks (`text`, `tool_use`, `tool_result`)
- OpenAI style (`role` + string `content`)
- This project's simplified `{ role, text, toolUses }`
- A JSON array, or newline-delimited objects; unparseable lines are ignored

## As a library

```js
import { makePlan, instructionsFor, parseTranscript } from 'yunhai'

const messages = parseTranscript(await readFile('session.jsonl', 'utf8'))
const plan = makePlan(messages, { hotTurns: 3 })
console.log(instructionsFor(plan, 'keep the API signature'))
```

## The core

`src/tender-core.mjs` is the single source of truth for tier decisions. The Claude Code build imports a generated copy of this same file, so the two can never disagree — `npm run check` enforces it.

MIT licensed.
