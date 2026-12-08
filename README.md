# Yunhai · self-managing context

**Cloud sea** — a context manager that decides, on its own, what to keep, what to compress, and what to drop.

Most tools compact a conversation as one flat blob: everything gets summarized, and the thing you still need gets fuzzed out along with the thing you finished an hour ago. Yunhai splits the conversation into three tiers first, then acts on each differently.

| Tier | What's in it | At compaction |
| --- | --- | --- |
| 🔴 **Hot** | The last N turns, plus anything you marked | Kept **verbatim** — instructions, conclusions, paths, commands, error text |
| 🟡 **Warm** | Everything in between | Summarized into decisions and open items |
| ⚪ **Cold** | Old turns dominated by tool output, plus anything you marked | **Dropped** before the summarizer even sees it |

The judgment is pure local structure analysis — turn age, turn size, ratio of tool output to conversation. It costs **zero extra model tokens** and no extra round trips. The only added cost is one short instruction block passed to the compactor.

## Two builds

This repository ships the same engine twice, for two different worlds.

| | [`yunhai/`](yunhai/) | [`yunhai-universal/`](yunhai-universal/) |
| --- | --- | --- |
| For | Claude Code | any MCP client, or any shell |
| Integration | native hooks — reads live context usage, drives real compaction | MCP tool + CLI — reads a transcript file |
| Triggers | automatic at 300K / 400K, plus post-turn | you or the model asks |
| Also provides | side panel, `/ctx`, `/ctx-now` | `yunhai scan`, `yunhai plan` |

Both import the **same** core algorithm. `yunhai/hooks/tender-core.js` is generated from `yunhai-universal/src/tender-core.mjs`; run `npm run sync` after editing the source, and `npm run check` in CI.

## Install — Claude Code

```powershell
claude plugin marketplace add yunchuhairou/yunhai
claude plugin install yunhai@yunhai
```

Or run it straight from a folder while developing:

```powershell
claude --plugin-dir ./yunhai
```

Then:

- the **Context** panel opens beside the chat and updates live
- `/ctx` prints the current tier sizes
- `/ctx-now [note]` compacts at the end of the current turn
- the model gets a `context_tender` tool to triage turns itself

## Install — everything else

Requires Node 18+. No dependencies.

```powershell
npm install -g yunhai
yunhai-mcp
```

Point your MCP client at `yunhai-mcp` (stdio). It exposes one tool, `yunhai`:

| action | what it does |
| --- | --- |
| `status` | tier totals, zone, and the list of turns you may triage |
| `plan` | given `keep` / `drop` turn indexes, returns the instructions to compact by |
| `tune` | change thresholds |
| `parse` | dry-run the parser on a transcript |

The tool accepts either `transcriptPath` (`.json` or `.jsonl`) or `messages` inline, so it works whether your client can hand over its own history or only a file on disk. It also recognizes Claude Code's JSONL, OpenAI `content`, and Anthropic content blocks.

CLI, for tools with no MCP support at all:

```powershell
yunhai scan session.jsonl --window 1000000
yunhai plan session.jsonl --keep 0,1 --drop 3,4 --note "keep the API shape"
```

`yunhai plan` prints the three-tier instruction block. Paste it into whatever compaction prompt your model accepts.

## Thresholds

| Setting | Default | Meaning |
| --- | --- | --- |
| `soft` | 300,000 | light the lamp, take no action |
| `hard` | 400,000 | compact now |
| `postTurn` | 200,000 | after a turn, surface the option |
| `hotTurns` | 2 | most recent turns kept verbatim |
| `coldAfter` | 12 | a turn must be at least this old to be cold |
| `toolShareCold` | 0.6 | and this much of it must be tool output |

Change them with `context_tender` `action=tune`, or `yunhai scan --hot-turns 3`.

## Why not just summarize everything?

Because the cost isn't symmetric. Summarizing a turn you finished costs a little fidelity and nothing else. Summarizing the turn that holds the current task's file paths and the exact error message costs you the task. Tiers make that asymmetry explicit, and dropping cold turns *before* the summarizer runs means the summary is shorter and sharper instead of vaguely remembering twenty stack traces.

## Layout

```
yunhai/                    Claude Code plugin (hooks + panel + slash commands)
yunhai-universal/          MCP server + CLI + the source of truth for the core
tools/sync-core.mjs        keeps the two copies of the core identical
```

## Development

```powershell
npm run test          # universal core, 14 cases
npm run test:plugin   # Claude plugin, 6 cases, run by the engine itself
npm run check         # fail if the two cores drift
```

MIT licensed. See [LICENSE](LICENSE).

---

[中文说明](README.zh-CN.md)
