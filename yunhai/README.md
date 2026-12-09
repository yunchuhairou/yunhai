# Yunhai for Claude Code

The native build. It talks to Claude Code's own hooks, so it sees the real context fill and drives real compaction — no transcript parsing, no guessing.

## What you get

- **Context panel** beside the chat: three tier sizes, thresholds, last action. Display only — nothing waits on you to approve.
- **`/ctx`** — print the current layering.
- **`/ctx-now [note]`** — compact at the end of this turn. The note goes to the summarizer.
- **`context_tender` tool** — the model triages turns itself: `status` lists candidates, `triage` submits `keep` / `drop`, `tune` edits thresholds.

## Triggers

| Context | Behaviour |
| --- | --- |
| ≥ 300K | status line and panel light up; nothing happens automatically |
| ≥ 400K | one layered compaction runs when the current turn ends |
| after any turn > 200K | the model may call `/ctx-now` or the tool |

Compaction always runs at the end of a turn, through the same `/compact` command you would type, so it works in SDK-driven hosts too. If it fails, the request and its note stay queued for the next turn's end.

Some hosts skip a plugin's `session.compact` hook. Cold turns then reach the summarizer anyway, so the instructions name them by their opening words and ask the summarizer to leave them out.

## How the tiers are decided

No model call. Per turn:

- **hot** — within `hotTurns` of the end, or marked `hot`
- **cold** — at least `coldAfter` old *and* more than 60% tool output, or marked `cold`
- **warm** — the rest

Marks key on a fingerprint of the turn's opening prompt text, so a decision you make about a turn survives later compactions.

## Install

```powershell
claude plugin marketplace add yunchuhairou/yunhai
claude plugin install yunhai@yunhai
```

Or, while developing:

```powershell
claude --plugin-dir ./yunhai
```

## Note on the side panel

`prompt.compose` is unavailable to plugins in deployments that seat a security plugin ahead of them (it is skipped, by design). Yunhai therefore does not try to inject a meter line into the system prompt — the model reads state through the `context_tender` tool instead, on demand.

MIT licensed.
