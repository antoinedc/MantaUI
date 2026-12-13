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

## The summary (pinned shape, `v: 2`)

```
{ v: 2,
  day:         "2026-12-04",                  // local day of the conversation's last activity
  kind:        "review code",                 // the kind of work: the fixed wording of ONE id of the closed list (checkupVocabulary.mjs)
  by:          "chat" | "agent" | "handoff" | "unknown",  // chat = the user and Manta alone; agent = in an agent's own conversation; handoff = Manta handed tasks to agents; unknown = the task records of that time are gone
  agents:      ["dev"],                       // slugs: the agent whose conversation it is, or the agents that took tasks from it (server facts, not the model's)
  teammateOwned: true | false | null,         // by "agent"/"handoff" | by "chat" | by "unknown" (counted in `unknownOwner`, never as unowned)
  corrections: ["wants smaller steps"],       // 0-3: the fixed wording of ids of the closed list of corrections
  turns:       7 }                            // messages the user typed
```
`by`, `agents`, `teammateOwned`, `day`, `turns` are computed by the server from records; the model supplies only a kind id and correction ids.
**Ownership evidence.** Task records are pruned a week after they finish or beyond 50 finished tasks (`jobRetention.mjs`), so "no task record" only means "no task" for a
conversation (and every part of its handoff chain) that began after the records are complete (`jobEvidenceStart`). An older one, or a chain part that can't be looked
up, is `unknown` unless a surviving record or the agent's own folder shows who had it. A task of any part of the chain counts.
Gap: "Manta itself" and "a plain chat" are the same thing in the records (every chat is led by Manta), so both are `chat`.

## Privacy (acceptance: a blocker in the previous round)

- **Order.** The secret scanner (secretlint preset + the secrets-store values, `knowledge/secretScan.mjs`) and a whitespace-tolerant check of the store values
  (a stored value matches in the text even when spaces, tabs or line breaks differ or are added) run on each message that would go to the model EXACTLY as the
  user typed it, before any trimming, whitespace normalising or clipping. A hit drops the whole conversation (nothing is redacted and sent). A check that can't
  run drops it too: the scanner, or a secrets store that can't be read (read strictly; unreadable is not empty). A second scan runs on the clipped text the model is given.
- **Not the user's words:** only messages the user typed (prompt-origin record `user`) are read, and a message that is mostly pasted (`looksPasted`) is skipped.
- **No model text in a summary.** The model's whole reply, and every string of its parsed JSON (also fields that would be discarded), is scanned as it came;
  a hit drops the conversation. It then picks ids: `kind` must be exactly an id of the closed list of kinds and each correction exactly an id of the closed list
  of corrections (`checkupVocabulary.mjs`); what is stored and shown is the fixed wording of the id. Anything else is discarded (a kind that isn't an id makes
  the answer unusable; a correction that isn't one is dropped), so a quoted phrase, a name or an instruction cannot reach the store or the fact sheet.
- **Final check.** The finished summary is scanned (scanner + tolerant check) and a summary that fails is dropped: only a count of dropped ones is kept. The
  whole `team.conversations` section is scanned once more as part of the check-up's text; a hit withholds the section (counts only).
- The summary store (`~/.manta/agents/.checkup-summaries.json`) holds only the pinned shape, keyed by session id with the state it was made for, plus counts of
  dropped ones. It holds no conversation text, no title and no message id.
- No literal secret-shaped string appears in a test file; tests build them at run time.

## Cost bounds

- One model call per conversation not already summarised in its current state (cache key: session id + the session's last-updated time, so a cached conversation costs no message read); at most
  **40 model calls per check-up** (a retry inside the runner counts), 3 at a time, and a **5-minute** budget for the whole step, both enforced at the dispatch of each call (a call in flight is bounded by the time left). The newest conversations come first.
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

## Which project the work belongs to (added 2026-12-06)

The first check-up proposed a "Security Auditor" agent because 8 of Dev's tasks were audits. They were the product: the project they ran in builds an audit platform. The sheet therefore says where work happened and what each project is.

- Each conversation item carries `project` (the name of the project owning its folder, a read-only registry lookup; none when the folder isn't a registered project) and each kind lists the projects holding most of it (`projects`, three at most). Repeated-work facts list the projects the handoffs were for (`projects`, three at most).
- `team.projects` describes each named project once (eight at most, most-discussed first, 300 characters each): the knowledge layer's briefing of the project, else its Fleet summary (title and short text). Existing text only, no new model call. The description goes through the sheet's privacy check and is dropped, the project kept by name, when it fails or when no check is available.
- The check-up's instruction tells the Architect to decide whether recurring work is the project's own product work (what it builds, tests or evaluates) or recurring operations nobody owns: an agent doing a project's own work is not a staffing gap; a new agent is suggested only for operational work no one owns or when corrections show the owner keeps getting it wrong; when it can't tell, it says so instead of proposing.
- Out of scope: new screens, settings, cards; the caps, vocabulary and privacy rules.

## Libraries considered

| Need | Considered | Decision |
|---|---|---|
| Find secrets in raw text | `knowledge/secretScan.mjs` (secretlint recommended preset + secrets-store values, fails closed) | **Reused** as is. Its store check is an exact substring match, so a padded or split value slips through; a ~40-line whitespace-tolerant pass is added beside it in the new module (no dependency) |
| Per-conversation digest | `knowledge/capture.mjs` (notes with refs per mapped session), `knowledge/corrections.mjs` (per-message classification, quotable evidence, mapped sessions, 14 days, kept in `state.sqlite`), `knowledge/condense.mjs` (backlog shrinker for capture) | **Not reused**: none produces a per-conversation structured digest. Capture and corrections write quotable notes into the shared knowledge store and cover only mapped sessions; condense feeds capture. Their `extractJson` is reused |
| The model call and its budget | `createKnowledgeRunner` / `backgroundBudget` (`agent-learning` class: one cheap call per item, tool-less, budgeted) | **Reused**; no new work type or Settings text |
| Generic-words-only text | `briefLabel.mjs` `validateLabel`, `briefLabelWords.mjs` vocabulary | **Not used for the summary** (an open word rule let a short echo and an invented name through); the model picks ids of a closed list (`checkupVocabulary.mjs`) |
| "Mostly pasted" text | `agentLearning.mjs` `looksPasted`, `riskyTokens` | **Reused** |
| Which message the user typed | prompt-origin record (`createKnowledgeIsUserAuthored`) | **Reused** |
| Session, task and handoff-chain data | `oc.listSessions`, `delegate.loadRecordsStrict`, `handoffEngine.successorOf` | **Reused** |
| New npm package | none needed | none added |
