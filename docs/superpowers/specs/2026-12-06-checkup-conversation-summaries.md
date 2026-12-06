# Weekly check-up: short summaries of the week's conversations

Status: for implementation. Request: "couldn't we have the architect just scanning opencode conv and evaluating from the whole context of how the user works?"
then "summary is fine, it can run as a routine and offer suggestions for now".

## Problem

The weekly team check-up (`fleet-checkup`, Mondays 09:00) judges the team from counts: how tasks ended, repeated sentences, repeated handoffs to Dev. It
never sees how the user actually works, so it can't notice recurring work nobody owns, or the same correction made again and again across chats.

## Scope

1. At check-up time, each of the user's conversations from the last 7 days (all projects) gets ONE short structured summary (shape below), made by one
   cheap model call on the existing background budget and cached, so a conversation in an unchanged state is summarised once.
2. The check-up's fact sheet carries a bounded `team.conversations` section built from those summaries, and its instruction to the Architect tells it to
   check the roster first (work an agent already owns is not a gap) and to look for recurring unowned work and repeated corrections.
3. Whatever the check-up proposes waits for the user's click, at every autonomy level (for now). Retiring or adding an agent stays a recommendation in the report.

Not in scope: new screens, settings, notifications, cards; a change to how the user's own chats are read by shared knowledge; reading conversations that are
older than 7 days; applying anything on its own.

## Which conversations

Top-level sessions (from `oc.listSessions()`, all folders) last updated in the 7 days before the check-up. **Excluded:** sessions with a parent (subagents and
background-job children), sessions Manta created for itself (`isMarkedInternal`: agent trials, one-shot writers, housekeeping agents), routine runs and
knowledge curator/trial sessions (`sessionExclusion`), the child session of any task record (`childSessionID`), the Architect's own conversations (its home
folder), and an earlier part of a handoff chain (the live end stands for the conversation). Conversations with no message the user typed are skipped.

## The summary (pinned shape, `v: 1`)

```
{ v: 1,
  day:         "2026-12-04",                  // local day of the conversation's last activity
  kind:        "review pull request",         // the kind of work: verb + kind, 2-4 generic words (briefLabel `validateLabel`)
  by:          "chat" | "agent" | "handoff",  // chat = the user and Manta alone; agent = in an agent's own conversation; handoff = Manta handed tasks to agents
  agents:      ["dev"],                       // slugs: the agent whose conversation it is, or the agents that took tasks from it (server facts, not the model's)
  teammateOwned: true | false,                // by !== "chat"
  corrections: ["wants smaller steps"],       // 0-3 abstract statements of what the user corrected or redirected
  turns:       7 }                            // messages the user typed
```
`by`, `agents`, `teammateOwned`, `day`, `turns` are computed by the server from records; the model supplies only `kind` and `corrections`.
Gap: "Manta itself" and "a plain chat" are the same thing in the records (every chat is led by Manta), so both are `chat`.

## Privacy (acceptance: a blocker in the previous round)

- **Order.** The secret scanner (secretlint preset + the secrets-store values, `knowledge/secretScan.mjs`) and a whitespace-tolerant check of the store values
  (a stored value matches in the text even when spaces, tabs or line breaks differ or are added) run on the RAW text of each message, before any trimming,
  whitespace normalising or clipping. Normalising and clipping come after; a second scan runs on the clipped text the model is given. A scanner that can't run
  drops the conversation (fails closed).
- **Not the user's words:** only messages the user typed (prompt-origin record `user`) are read, and a message that is mostly pasted (`looksPasted`) is skipped.
- **No verbatim text in a summary.** `kind` passes `validateLabel` with the conversation's text as `texts` (a word from the conversation must be a common work
  word, never a name). A correction is one plain sentence of at most 12 words with no quote mark, backtick, digit, address or path (`riskyTokens` empty); every
  word of it that occurs in the conversation must be a common work word; no run of 4 consecutive words may occur verbatim in the conversation. A correction that
  fails is dropped; one that fails with the text still carrying a secret drops the whole summary.
- **Final check.** The finished summary is scanned (scanner + tolerant check) and a summary that fails is dropped: only a count of dropped ones is kept. The
  whole `team.conversations` section is scanned once more as part of the check-up's text; a hit withholds the section (counts only).
- The summary store (`~/.manta/agents/.checkup-summaries.json`) holds only the pinned shape, keyed by session id with the state it was made for, plus counts of
  dropped ones. It holds no conversation text, no title and no message id.
- No literal secret-shaped string appears in a test file; tests build them at run time.

## Cost bounds

- One model call per conversation not already summarised in its current state (cache key: session id + the session's last-updated time, so a cached conversation costs no message read); at most
  **40 calls per check-up**, 3 at a time, and a **5-minute** budget for the whole step. The newest conversations come first.
- Each call is gated by the shared background budget through the existing runner (work type `agent-learning`, band fast; no new work type, so Settings →
  Background work shows no new row). A refusal stops the calls; conversations left over are counted as `budget`, never guessed.
- Input per call: the user's messages (each at most 600 characters, 12 of them at most, newest first kept) and the first 160 characters of the assistant's
  reply to each, at most 6000 characters in all.
- Fact sheet: at most 30 conversation entries, the per-kind roll-up (at most 12 kinds) and the repeated corrections (at most 8) always stay; the sheet's
  existing shrink steps drop the entries first. `omitted` says how many conversations were left out and why (`privacy`: failed a check, `unusable`: the model gave nothing usable, `budget`, `unreadable`, `limit`).
- The store keeps entries 21 days.

## Failure behaviour

A conversation that can't be read, a model call that fails or returns something unparseable, and a summary that fails a check are each counted in `omitted`
and logged by reason only (never the text). A store that exists but can't be read leaves the whole section out and says so in `omitted`; it is never read as
empty. The rest of the check-up proceeds.

## Acceptance criteria

1. A conversation of the last 7 days is summarised once; a second check-up with no new message in it makes no model call.
2. Architect tasks, trials, routine runs, subagent/child sessions and internal sessions are never read.
3. A fake token and a whitespace-padded passphrase placed in a transcript appear neither in the summary store nor in the Architect's prompt, even when the model
   repeats the transcript back; the conversation is then counted as dropped.
4. A summary with a verbatim quote, a name, a path, or a long copied phrase is dropped or trimmed as above.
5. The fact sheet's section is bounded and states what was dropped; the instruction tells the Architect to read the roster first.
6. A change proposed by a check-up round is held for a click even when the user's level is Auto, and says why on its card.
7. No new screen, setting, notification or card.

## One-off longer lookback (added 2026-12-06)

The user wants to run the check-up once by hand over the past few weeks (a first run); the Monday routine then takes over at 7 days.

- A MANUAL run of the check-up routine may carry `windowDays` (a whole number, 7 to 35; default and the schedule: 7). It widens the conversations read and the window of the repeated-work counts (`max(30, N)` days) for that run only. Anything else is refused with a sentence, not clamped.
- The call cap (40) and the step's time allowance (5 minutes) apply per started week of the lookback: 35 days = 200 calls and 25 minutes. A weekly cap would drop most of five weeks. The shared background budget's refusal still stops the step, and what was not reached is counted as `limit` / `budget` and picked up by the next run (summaries are cached).
- Invoked on the box with `node scripts/checkup-once.mjs --days <7-35>` (the existing `routines:run-now` channel with `[id, { windowDays }]`). No screen, setting or card. Results stay suggestions waiting for a click.

## Libraries considered

| Need | Considered | Decision |
|---|---|---|
| Find secrets in raw text | `knowledge/secretScan.mjs` (secretlint recommended preset + secrets-store values, fails closed) | **Reused** as is. Its store check is an exact substring match, so a padded or split value slips through; a ~40-line whitespace-tolerant pass is added beside it in the new module (no dependency) |
| Per-conversation digest | `knowledge/capture.mjs` (notes with refs per mapped session), `knowledge/corrections.mjs` (per-message classification, quotable evidence, mapped sessions, 14 days, kept in `state.sqlite`), `knowledge/condense.mjs` (backlog shrinker for capture) | **Not reused**: none produces a per-conversation structured digest. Capture and corrections write quotable notes into the shared knowledge store and cover only mapped sessions; condense feeds capture. Their `extractJson` is reused |
| The model call and its budget | `createKnowledgeRunner` / `backgroundBudget` (`agent-learning` class: one cheap call per item, tool-less, budgeted) | **Reused**; no new work type or Settings text |
| Generic-words-only text | `briefLabel.mjs` `validateLabel`, `briefLabelWords.mjs` vocabulary | **Reused** for `kind`; the same vocabulary and stemmer back a new `validateAbstractSentence` for corrections |
| "Mostly pasted" text | `agentLearning.mjs` `looksPasted`, `riskyTokens` | **Reused** |
| Which message the user typed | prompt-origin record (`createKnowledgeIsUserAuthored`) | **Reused** |
| Session, task and handoff-chain data | `oc.listSessions`, `delegate.loadRecordsStrict`, `handoffEngine.successorOf` | **Reused** |
| New npm package | none needed | none added |
