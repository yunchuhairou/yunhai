# Yunhai for Claude Code

The native build. It talks to Claude Code's own hooks, so it sees the real context fill and drives real compaction — no transcript parsing, no guessing.

## What you get

- **Context panel** beside the chat: three tier sizes, thresholds, last action. Display only — nothing waits on you to approve.
- **`/ctx`** — print the current layering.
- **`/ctx-now [note]`** — compact at the end of this turn. The note goes to the summarizer.
- **`context_tender` tool** — the model runs its own context: `status`, `triage` (what to keep or drop, the summarizer's instructions — or, with `replace`, the whole of them — and `at`, the context size to wait for), `cancel`, `pin` / `unpin`, `tune`.

## The model decides

Yunhai is the bridge, not the judge. When to compact, what survives and what the summarizer is told are the model's calls; Yunhai runs `/compact` at the end of the turn it chose, with the text it wrote.

| Context | Behaviour |
| --- | --- |
| > 200K | every few turns the model is told the size beside your message, and decides |
| ≥ 300K | status line and panel turn yellow |
| ≥ 400K | the model is told it is past the line and gets one turn to arrange it; if it arranges nothing, the default three-tier compaction runs as a safety net (straight away past 500K, or when the host drops the message channel) |

Compaction always runs at the end of a turn, through the same `/compact` command you would type, so it works in SDK-driven hosts too. If it fails, the request and its note stay queued for the next turn's end.

## Pins

A fourth tier beside hot, warm and cold, for a decision made now that matters much later but not in between — the kind a summary flattens because nothing in the middle used it.

- A pin is one or two sentences, a few trigger words, and the path of a memo file the model writes (`.yunhai/memo/` by default).
- Pins never get compacted: every compaction copies them into the summary word for word.
- They cost nothing between uses. When your message contains a trigger word, Yunhai hands the matching pins to the model beside your message; the model then decides whether to open the memo.
- `unpin` when the thing is done, so the list stays short (12 at most).

Hand-off rides on `prompt.submit`'s hidden context. If a host skips that hook, `status` still lists the pins and the model checks them there.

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
