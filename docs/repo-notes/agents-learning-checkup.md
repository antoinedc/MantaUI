# Learned preferences, weekly check-up, repeated work

Read this on demand: agentLearning, the check-up, handoffClusters, checkupSummaries. Moved out of the root AGENTS.md with the text unchanged.

## Agents: learned preferences and the weekly team check-up (Architect v2 PR D)

Spec `docs/superpowers/specs/2026-11-27-architect-v2.md` §5; deferred bits in `docs/agents/follow-ups.md` ("From Architect v2 PR D").

- **Learned preferences** (`src/server/agentLearning.mjs`, wired in `index.mjs`). `afterJobEnded` → `noteEnded(job)`; 30 minutes later (`runDue`, a 60 s
  poller) the task is read for five kinds of signal (the first text part of the user's own messages in the task, their next chat message after a result
  that was then continued / handed over again, TYPED answers to its questions [a picked label is context only], an undone change [context only], the
  MESSAGES of commits by someone else after `job.endHead` [no merges, nothing reachable from the default branch, never a diff]); pasted-looking
  messages are skipped and of the agent's result only the first line is given, as context. ONE `agent-learning` model call proposes 0–3 rules. The
  server checks facts: the quote is verbatim in a quotable signal, the rule is one plain short paragraph naming no domain, path, address, package or
  command its quote doesn't, not a duplicate, neither quote nor rule tombstoned, `replacesId` exists. Then an independent tool-less check on another
  model (`checkLearnedRule` in `agentScriptReview.mjs`) sees only quote + rule; anything but "clean" stores nothing. Nothing ever asks the user.
- **Storage and records.** Rules live in `~/.manta/agents/.learned/<slug>/<project>.md` and `_all.md` (`## lr_<hex>` blocks, JSON values) — beside the
  change store, NEVER in the agent's snapshotted folder (agent.md + skills), so learning never breaks an Undo, a pending proposal or a Restore of the
  agent. Every write is its own per-rule change record (`origin: {kind:"learned"}`, `before === after`, no bundles, `learnedOp` replanned at apply,
  Undo inverts exactly that rule), with its own 200-record cap. Released by the `learn_preference` autonomy kind: Auto / Tell me apply (Undo on the
  card), Ask leaves a pending card, Never learns nothing. Restore refuses a learned record. Tombstones (quote and normalised-rule hashes) live in
  `~/.manta/agents/.learned.json`.
- **`learn_preference` is a SERVER kind** (`SERVER_KINDS` in `autonomyShared.mjs`): Settings lists it, but `renderPolicy`, a task's limits, `policyKey` and the
  words of a task's report skip it — changing it must never read as "your settings changed" to a running task.
- **Injection.** `buildDispatchPrompt({ learned })` puts the project's rules and the `_all` ones in a data-marked block (≤ 30 rules per file, ≤ 3000 characters)
  after the seat brief of every dispatch, handoff and Architect round. The Architect's context lists a named agent's rules with their ids; a proposal folds one
  into the instructions with `replaces: "lr_<id>"` and the same change retires it.
- **Weekly check-up** (`fleet-checkup`, the second internal routine kind in `routines.mjs`; its routine reaches the agents engine through the `agents` hooks index.mjs gives the routines engine — `refresh`, `checkup`, `checkupHighlights` — and `src/server/checkupWiring.test.mjs` fails if one goes missing, which is what made every run fail with "isn't available on this box yet"; made by `reconcileRefresh` once the Architect exists, tombstoned in
  `.fleet.json` `checkup`). `agents.checkup()` builds the fact sheet (`factSheet()` + `agentCheckup.mjs`: server counts; it includes `team.conversations`, see "The check-up reads short summaries of the week's conversations", and `team.repeatedWork`, the kinds of work handed to Dev again and again, see "Repeated work is a check-up fact") and starts the Architect's round
  stamped `mode: "checkup"` (the monthly refresh's is `routine`); routine rounds release by the user's "Change an agent" level through `decideRelease` (the check-up's own never do: they always wait for a click) ONLY after an independent
  tool-less change review (`reviewRoutineChange`: the instruction diff and every changed skill text vs. the round's stated purpose; flagged →
  `change-flagged`, failed → `change-unchecked`, no verdict → held), with the same exceptions (lead, core, raised isolation, an unfinished round, a script
  review that flagged or couldn't run). A routine create waits for a click (`routine-create`); an `lr_` fold retires the rule only when that review
  confirms it (`contentReview.carried`). The fact sheet probes only paths under the agent's folder and the registered projects. Finished branches unmerged
  for over a day are in the sheet and the report for Manta, not review items for the user.

- **Nothing the Architect needs is gated by the background budget, and trials are not counted.** A trial case is never refused by the background level (even
  "off") or its dollar cap — it is part of the task the user asked for; `agentTrials.mjs` only books the spend. There is **no cap on the number of trials**
  (the 3-per-agent and 6-per-task caps were removed 2026-11-28; the bounds are 3 cases per trial, 2 cases running at once box-wide and the 15-minute case ceiling).
  An Architect draft may take a skill already installed on the box by reference (`installed: {skill, taken, take?}`,
  `readInstalledSkill` in `agents.mjs`, `adoptInstalled` in `agentSkills.mjs`): no fetched page, same path / link / size / licence protections and script
  review, per-skill 20-file / 256 KiB caps lifted. **A fitting skill is adopted whole, scripts included**: the independent script review decides (clean follows the user's
  setting, flagged waits for the click), the Architect's template no longer tells it to drop scripts, and `taken: "part"` is only for files irrelevant to the job. When the lead makes the change itself after an Architect proposal for the same agent in the same chat didn't
  land, its record carries that proposal's research (`researchFrom`). Spec §3.3 / §4.1 / §7.

- **Handoffs have no limits of the lead's own (2026-11-28).** No cap on handoffs per request, no "already changing code for this chat" refusal: every code task has its
  own worktree and branch, so several run at once, also several of one agent. The only bound is the delegate's box-wide running-jobs cap (`MAX_RUNNING_JOBS`, protects the
  box's memory). The lead's brief no longer says "give up after two failures": a handoff that failed for a since-fixed reason is sent again, and the lead stops and asks only when the
  same failure repeats with no fix in sight. `agents.handoff` passes no `admit` hook and no `turnKey` (jobs no longer record one); `admit` stays in delegate as a generic hook.

- **A handoff may name the model for one task (2026-11-28).** `agent_handoff` takes an optional `model` ("provider/model"); an agent's own pinned model (else Auto) stays the default. `agents.handoff` checks it against `listApprovedModels` (the list `agent_change` pins; exact key, else a refusal naming the closest approved ones, nothing starts) and passes it to `delegate.startJob` as `model`, which wins over the pinned one. `continueJob` takes `model` too (checked against the same Sub-ticked catalogue as a new job); with none, the round is sent on the model the task last ran on (`launch.model` is carried forward, Auto's pick included). `jobModelOf` (`jobModel.mjs`) reads it off a record: the wire record carries it as `modelUsed`, Fleet rows as `model`; Fleet's Details and the chat's task cards name it via `taskModelLabel` (the catalog's own name). The posted result carries it too (`metadata.manta.model` → the `background-result` part's `model`), so a finished card still names it after the job store has pruned the record; the store's `modelUsed` is only the fallback for older results. The lead's mechanics and the tool description say when to set it (user asks, independence, a usage limit).

- **Slow git never runs through tmux's helper.** `tmux.run` kills anything after 10 s (and used to say "tmux timed out" for any command); a trial case's
  `git clone --local --no-hardlinks` of a real project is slower than that and failed every case. `src/server/gitExec.mjs` (`gitRun`: execFile, no shell,
  60 s default, `{ timeoutMs }` per call, errors "git <sub> timed out after Ns" / "git exited N: …") is what `index.mjs` wires for the trials (clone: 5 min, never
  more than the case ceiling), delegate, routines, the worktree list and the learning module's commit reader. Full clone kept (not `--depth 1`: a local-path clone
  ignores it and `file://` would drop the history a trial agent may read). An installed skill taken by reference is NOT refused for a description over 300
  characters (the model wrote nothing; the file is copied untouched and the compiled index clips it) — the cap still holds for a SKILL.md the model sends.
  `local.mjs`'s worktree functions (`gitAddWorktree` / `gitRemoveWorktree` / `gitListWorktrees`), scratch-project init and `gitRemoteOrigin` run through `gitRun` too
  (2026-12-09: a launch was refused with "git timed out after 10s" on a large project's checkout); `worktree add` gets 120 s. The repo scanner's own injected runner is unchanged.
- **A reset on a reused opencode connection is retried once (GET / HEAD only).** opencode closes idle keep-alive connections ~5 s after the last response; while the
  server's event loop lags a pooled socket whose close isn't processed yet is handed out and the request is reset (`req.reusedSocket`, Node's documented race). That
  surfaced everywhere as `read ECONNRESET` (941 lines in ~19 h) and, for the tracker, as "couldn't read the tracker conversation". `pooledOcRequest` (`opencode.mjs`)
  resends an idempotent request ONCE when `reusedSocket` is true, no response had started and the caller's signal isn't aborted; a reset on a fresh connection, a
  POST/PUT/DELETE, or a second reset still fails as before (the prompt path keeps its own message-id retry). Counts are logged as ONE
  `[oc] reused connection reset: retried N, failed M` line a minute while non-zero; if resets persist with `reusedSocket` false, that is opencode dropping work, not this race.
  **Round 3 (2026-12-18, item #11):** the retry went back through the same pool and was handed another dead socket (1 349 of 12 025 retries failed again), so it now goes on a
  one-off connection (`agent: false`); the pool's agent has an idle timeout (`OC_IDLE_SOCKET_MS` = 3 s; measured on opencode 2.0.30: `Keep-Alive: timeout=5`, closed ~6.0 s after the
  last reply; Node's default is none), so an idle socket is closed by us first; `readSession`'s `unknown` carries `reason` (the error's words, or `opencode answered <status>`) and the
  tracker's refusal reads `couldn't read the tracker conversation (read ECONNRESET)` (`tracker/session.mjs`). Re-measure the 6 s if opencode is upgraded.

## Repeated work is a check-up fact, never an offer (`src/server/handoffClusters.mjs`)

Spec `docs/superpowers/specs/2026-11-28-research-layer.md` US4 / §6.5 (revised 2026-12-06). **Nothing is offered to the user about repeated work.** The
in-chat card ("You've asked for X 3 times — want a skill/agent?") was removed: it put a decision on the user that the Architect should make, and it fired on work
Dev already owns. Do not bring back an offer, a card, an `agents:suggestion*` channel, a bus kind or a setting for it.

- **Counting stays, in the background.** Only NEW tasks for the built-in Dev count: a lead's `agent_handoff` and a task Dev starts from its own conversation
  (`noteDevTask` in `agents.mjs`, fire-and-forget after the launch; other agents' tasks and `continueJob` rounds never count). ONE cheap model call per handoff
  (`briefLabel.mjs`: prompt v3, parser, `labelKey`/`sameKind`) names its kind of work, run in the background through `generateText` on
  `summaryModel.resolveCheapWriter(chat)`; a failed call just means that handoff isn't counted. Equal label keys = one cluster. **Do NOT go back to word overlap or
  embeddings: both were measured on the fixture and fail** (spec §6.5 "Measures tried").
- **AC-4.2 is a recorded-label replay.** `src/server/fixtures/briefSimilarity.json` (60 labelled pairs, never edit) is labelled by a live model into
  `src/server/fixtures/briefLabels.json`; `briefLabel.test.mjs` replays it with no network. ANY change to the prompt, parser or matching rule means bumping
  `LABEL_PROMPT_VERSION` and re-recording: `OPENCODE_PASSWORD=… node scripts/research/label-fixture.mjs --model <p>/<m> --passes 4 [--append --seed N]`.
- **The facts.** `createHandoffClusters(...).facts()` returns the kinds seen at least twice in the last 30 days (most frequent first, at most 8) as
  `{label, last7, last30, agents}`. **No text of any brief is stored, read back or shown** (an excerpt, even redacted, leaked a whitespace-padded passphrase; the user decided on 2026-12-06 to drop excerpts entirely): only the label, which has passed `validateLabel` and the outside-query check (`screen`) with the chat the task came from.
  `agents.factSheet()` puts them under `team.repeatedWork` (guarded like every source: a counter that can't be read leaves the fact out); `renderFactSheet`
  explains the field and shrinks it first. The Architect's weekly check-up decides from them (often "no change: Dev already owns it"). No model call, no UI.
- **State** in `~/.manta/agents/.suggestions.json` (items ≤ 500 / clusters 90 days; the file keeps its old name so the counts already in it stay; the old
  `offers` array is never read and the next write drops it) and the SEPARATE, never-pruned `.suggestion-suppressions.json` (kinds the user once answered "Don't ask
  again" to: only READ now; such a kind is neither counted nor listed). Both hold job ids and short labels, never brief text. The old `agentSuggestions`
  config key is ignored.
- **One rule for an unreadable file.** `createClusterStore` answers `null` for a file never written and THROWS for one that can't be read or parsed. Every entry
  point reads both stores through the one gate `loadBoth()`: if either throws, the counter does nothing and logs one line. Do not add a `.catch(() => null)` to a load.
- **A label can only carry generic words.** `validateLabel` (`briefLabel.mjs`, vocabulary `briefLabelWords.mjs`) runs on the server before a label is stored: plain
  lowercase words only, a known verb first, 2–4 words, a word that is also in the task's brief must be a COMMON word; then the research layer's outside-query check
  (`screen`) must pass. Rejected = not counted. A new generic word the list lacks is added to `briefLabelWords.mjs`.
- Tests: `briefLabel.test.mjs`, `handoffClusters.test.mjs`, `agentsHandoffClusters.test.mjs` (the handoff seam, AC-4.2b), `agentsCheckup.test.mjs` (the fact in the sheet).

## The check-up reads short summaries of the week's conversations (`src/server/checkupSummaries.mjs`)

Spec `docs/superpowers/specs/2026-12-06-checkup-conversation-summaries.md`. The weekly check-up's fact sheet carries `team.conversations`: one short summary per conversation of the last 7 days
(all projects), so the Architect can see recurring work nobody owns and corrections the user keeps making. It **suggests only**.

- **Shape (pinned, `v: 2`):** `{day, kind, by: "chat"|"agent"|"handoff"|"unknown", agents[], teammateOwned: true|false|null, corrections[0-3], turns}`. `by`, `agents`, `teammateOwned`, `day`, `turns` are server facts (the agent whose own folder it ran in,
  else the agents that took tasks from ANY part of its handoff chain (`chainOf`), the Architect excluded); the model supplies only a kind id and correction ids. "Manta itself" and "plain chat" are the same in the records, both `chat`.
  **`unknown` (teammateOwned `null`) is what a conversation is when the task records can't prove no task was handed over:** they are pruned a week / 50 finished tasks after the fact (`jobRetention.mjs`, `jobEvidenceStart`), so a conversation, or any part of its chain, that began before they are complete (or can't be looked up) says so instead of reading as unowned; the kind roll-up counts it in `unknownOwner`, never in `notOwned`.
- **Listing and choosing (2026-12-06).** The sessions come from `oc.listSessionsSince(since)`, not `oc.listSessions()` (the 500 newest of the whole box, children and helpers included: only ~2–3 days on a busy one, which cut even the weekly run short). opencode orders its session list by `time.updated` (the page cursor is anchored on the last session's id and update time), so the walk follows the cursor until the first session older than the window and stops; it throws rather than return a short list if the window isn't reached within `SESSIONS_SINCE_MAX_PAGES`. Do not change `listSessions`' own cap for this. When more conversations are waiting than calls are allowed, they are worked through one per day in turn (`spreadOverDays`: newest of each day first, newest day first), so the cap leaves a sample of the whole window rather than only its last days; the rest are `omitted.limit`. The fact sheet carries a `Coverage of conversations:` line (`conversationCoverage` in `agentCheckup.mjs`): in the window, summarised, and why each of the rest wasn't.
- **Whose conversations (2026-12-06): only ones the user typed in through Manta.** A candidate must have a prompt Manta recorded as `user` at the one prompt chokepoint (`promptOrigins.userSessions()`, the same record `isUserAuthored` reads per message; a handoff chain counts when ANY part has one) — the 35-day run listed 10,250 "conversations" of which ~10,000 were benchmark / pipeline sessions a script drives through opencode's own API (those never pass `opencode:prompt`, so they have no `user` row). A top-level session with no such record is not in `conversations`; it is counted in `automated` and named in the Coverage line. Sessions that are excluded anyway (children, internal, routine runs, job children) are in neither. The record is read once per section and **throws when it can't be read** (the section is then left out and says so; never "nobody typed"). It starts when Manta began recording (`typedRecordSince` in the section and a sentence in the Coverage line when that day falls inside the window): older conversations can't be told from automated ones and aren't candidates; the record is kept 90 days, past the 35-day lookback.
- **Read:** top-level sessions updated in the last 7 days, never the Architect's conversations, internal/trial/helper sessions, routine runs, curator sessions, subagent or job children, an earlier part of a handoff chain. Only messages the user
  typed (prompt-origin `user`) and not mostly pasted. **Cached per conversation state** (session id + its `time.updated`) in `~/.manta/agents/.checkup-summaries.json` (pinned shape + counts of dropped ones, no text; 21 days; an unreadable file
  refuses the whole section; an entry of an older summary version is never used or kept). At most 40 model calls and 5 minutes per started week, 3 conversations at a time, **counted where the call is made**: `askThroughRunner(knowledgeRunner)` hands the runner the step's dispatch gate (`deps.dispatchGate`:
  `take()` before every dispatch, a retry inside the runner included, and `remainingMs()` to bound the wait of a call in flight), and a conversation still reading or calling when the deadline passes is abandoned and counted as `limit`; the calls go through `knowledgeRunner` as the **`agent-learning`** class (no new work type or Settings row; the wiring test pins that). A budget or allowance refusal stops the step and
  is not remembered (`checkupSummaries.runner.test.mjs` drives the production runner with a retry and a slow read).
- **PRIVACY ORDER — do not reorder:** the secret scanner (secretlint + secrets-store values) and the whitespace-tolerant store-value check (`storeValueRanges`: the exact-substring check misses a padded or re-spaced passphrase) run on every message that would go to the model **exactly as typed** (no trim, no whitespace normalising, no clipping first); a hit, or a check that can't run (the scanner, or a secrets store that can't be read: the store is read STRICTLY, never as empty), **drops the whole conversation** (no redacting and sending). The text the model is given is scanned once more. Everything the model sends back is scanned as it came (the whole reply and every string of its parsed JSON, also fields that would be discarded); a hit drops the conversation. Then NO model text is kept: `kind` and each correction must be exactly an id of the closed lists in `checkupVocabulary.mjs` and the store holds the fixed wording of the id (anything else is discarded; add a kind or correction by adding an id there). The finished summary is scanned; the whole section is scanned again before the prompt (a hit withholds it:
  counts only). `omitted` in the section says how many were left out and why (`privacy`, `unusable`, `unreadable`, `budget`, `limit`).
- **Suggestions only:** the check-up round is stamped `architect.mode: "checkup"` (`architectModeOf` in delegate.mjs); `decideRelease` holds everything it proposes for a click at every level (reason `checkup`, on the existing card),
  after the same change review a refresh gets (`isRoutineMode` covers both). Retiring or adding an agent stays a recommendation in the report.
- **A first run over a longer lookback (one-off, manual only).** `node scripts/checkup-once.mjs --days <7–35>` on the box asks the running server for a check-up run now with `routines:run-now` `[id, { windowDays }]`. The run carries `windowDays`; `agents.checkup(ctx)` passes it to `checkupSummaries.section({windowDays})` (conversations read, `windowDays` in the section) and `handoffClusters.facts({windowDays})` (counted over `max(30, N)` days, each kind also says `lastWindow`), and the sheet carries `lookbackDays` plus one sentence saying the window isn't a week. **Call cap and time allowance scale per started week of the lookback** (`CALLS_MAX` 40 and `STEP_BUDGET_MS` 5 min × weeks: 35 days = 200 calls, 25 min; the budget refusal still stops the step), so a 5-week first run isn't cut at the weekly 40. Only `runNow` can set it: the schedule's runs never carry it (they read 7 days / 30 days as before); a value outside 7–35 (never clamped), a routine that isn't the check-up and a check-up already waiting (it would keep its own window) are refused with a sentence. Results stay suggestions (same `checkup` round). The summary cache is shared, so the Monday run after it reuses what the first run summarised.
- **The sheet says which project each piece of work belongs to (2026-12-06).** A check-up that saw only kinds and counts proposed a "Security Auditor" because most of Dev's tasks were audits — in a project that is building an audit platform, where running audits IS the product. So `section({ projectOf })` (the folder's project NAME, from `agents.mjs`' read-only `registry.lookup`: a check-up never registers a project; a folder with none, or a failed lookup, names none) puts `project` on each item and `projects` (≤ 3, most conversations first) on each kind; the repeated-work facts carry `projects` (ids → names, ≤ 3). `team.projects` describes each named project ONCE (≤ 8, most-discussed first, ≤ 300 characters): the knowledge layer's `## Briefing` (`projectOverview` dep: what the project is), else the Fleet summary's title + short text (ready ones only); no model call. A project name or description goes into the sheet only if `checkupSummaries.screen(text)` (the scanner + tolerant secrets-store check every summary passes) says clean; a description that fails is dropped and the project stays by name, and no `screen` (or a check that throws) means nothing of the box's own text reaches the sheet. `CHECKUP_TEXT` tells the Architect to decide, before calling recurring work a gap, whether it is the project's own product work (not a staffing gap when its builder does it) or operations nobody owns, and to say when it can't tell instead of proposing.
- Tests: `checkupSummaries.test.mjs`, `agentsCheckupConversations.test.mjs` (the fake token + padded passphrase, end to end; the audit-platform fixture and the description screening), `agentCheckup.test.mjs` (bound), `agentsArchitect.test.mjs` (the hold), `checkupWiring.test.mjs`.

