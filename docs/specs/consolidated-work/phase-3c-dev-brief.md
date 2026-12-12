# @dev brief — Consolidated work, phase 3c: Manta's topic tools and topic rules

Spec §4 (lead behaviour), `rules.md` §2–§4 **with the founder's overrides** (spec §11: no "Keep as chat", no "Make this a topic",
no Handled quietly). Contract: **`phase-3-4-contract.md` (binding)**, §7 `engine.lead.*` and §1 paths. The box engine (3a) is
built in parallel; you build against a fake with exactly the §7 signatures and rebase onto 3a before the PR leaves draft.

**Base:** `write-phase-2-dev-brief-topic` (= main with phase 1). **Start now.** On return, send the branch to @tech-lead for owner
review.

**What 3c is:** Manta (the lead, in a project chat) gets four tools to start, suggest, close and rename topics, the topic rules
in its lead brief, and one line per reply saying which topic the message being answered belongs to. The box's deterministic floor
(3a) still makes a topic when work starts without one, so Manta forgetting a tool never loses track of work.

## Rules for this task
- **No controls.** 3c adds no button, card, menu or setting and no renderer code; everything the founder sees comes from 3a / 3b
  drawing what these tools record.
- **Bindings like `agent_handoff`:** every call is verified against the live running call (`verifyInvocation`) and bound with
  `bindChat` to a chat the lead leads, and the box checks the session is in a project chat's lineage (`engine.projectChatOf`).
  Anything else → "Topics exist only in a project's chat with Manta." Never trust a session or message id from the model's
  arguments: the message being answered comes from the verified call.
- **Prompt-cache rule of `lib/lead.ts`:** what the plugin adds to the system prompt is decided once per reply (first request) and
  repeated byte-identical for the rest of that reply; the topic line is a STATE asked afresh at each reply's first request, like
  running-work. A failed ask reuses the last text, else adds nothing; never throws, never delays beyond the timeout.
- No workflow vocabulary, no agent names in code paths. The V2-only tool file is listed in `V2_ONLY`
  (`scripts/opencode-v2/plugin-pack.test.mjs`).
- Heavy work on Freestyle only (`~/.local/bin/fs-run.sh manta <worktree> '<cmd>'`); targeted tests while iterating; full check
  once at the end; `scripts/check-duplication-gate.sh` must pass. Draft PR at most; **never merge**. The plugin reaches existing boxes
  through the normal update (V2 plugin install in `upgradeV2Prepare`), no manual step.

## What to build

### A. Tools (`docs/opencode-plugins-v2/manta/tools/topics.ts`, registered in `tools/index.ts`)
Thin registrars over `POST /api/topics/lead/<op>` (Bearer auth, `authHeaders`), returning the box's sentence on a refusal (not a
throw). Descriptions written for the model, short, with the when-to-use rules:

| Tool | Args | Box effect (via `engine.lead.*`) |
|---|---|---|
| `topic_start` | `title` (≤ 80), `earlierMessages?` (number 1–8: how many of the founder's earlier plain-chat messages on this subject move in — promotion) | topic from the message being answered; promotion moves the N most recent earlier plain-chat human messages of this chat (box picks them; never ids from the model) and records the promotion line |
| `topic_suggest` | `topicId` | records "Looks related to … · Move it there" under the current reply; moves nothing |
| `topic_done` | `topicId`, `conclusion` (≤ 600), `kind: "done" \| "stopped"` | Done + outcome card; refusals relayed verbatim |
| `topic_title` | `topicId`, `title` (≤ 80) | rename |

The box refuses `topic_start` when the message being answered already has a topic ("This message is already in *title*") and
`earlierMessages` when fewer plain-chat messages exist (moves what exists, says how many). Titles are plain words: no slug, no
quotes, no trailing period (validated server-side, refused with a sentence).

### B. Routes and binding (`src/server/topics/leadRoutes.mjs`, `agents.mjs`)
`/api/topics/lead/start|suggest|done|title` (class-2 bodies: the sentence goes back to the model) and `GET
/api/topics/lead/turn-context?sessionID=` → `{ text }` (≤ 2 KB). Binding through `agents.mjs` (`bindChat` + `verifyInvocation`,
the same spec as `agent_handoff` extended with these tool names). `turn-context` text (one block, plain words): the topic of the
message being answered (title, status, open work, waiting, for a topic whose history is in an old conversation its outcome or
"where it stood" + the last 3 exchanges' first lines + that session id for the box-read tool), or "This message has no topic yet."
plus the active topics (id, title, status) so Manta can suggest or attach. Wire it into `index.mjs` in one block marked
`// topics lead (phase 3c)`.

### C. The lead brief (`agents.mjs` lead brief text) — topic rules in plain words
Add one section, for project chats only (the box knows; other led chats don't get it):
- The founder's selected chip and question-card answers already place a message; Manta decides only for messages with no topic.
- Start a topic (`topic_start`) when: handing work to an agent, starting a background task or a check-in; something is to be made or
  changed, even by Manta itself; open-ended thinking (brainstorm, plan, comparing options); **in doubt, start one**.
- Stay plain chat for one-reply answers: a fact, a status, how-to, yes/no, a one-line instruction about Manta's behaviour.
- **Promotion:** when a plain-chat exchange reaches its third round on one subject (the founder's third message on it), start a
  topic with `earlierMessages: 2`.
- About an **existing** topic → no new topic: answer, and call `topic_suggest`.
- **Done:** after work ends (a background result arrives), check nothing runs, is queued or waits on the founder, judge the ask
  answered, then `topic_done` with the conclusion; a brainstorm is done when it reaches a decision; the founder saying it's done or
  dropped → `topic_done` (`stopped` for dropped). Never ask the founder to confirm. A failure Manta can't continue → ask the founder
  (question tool), not Done.
- Never mention topic ids to the founder.

### D. The per-reply topic line (`lib/lead.ts`)
At the first request of each reply of a led chat, `GET /api/topics/lead/turn-context` (timeout = `LEAD_TIMEOUT_MS`), appended
after the running-work block; same reuse / failure rules as running-work; nothing when the answer is empty.

## Acceptance criteria
1. The four tools work only in a project chat's lineage, bound to the live call; forged session / message ids have no effect.
2. Promotion moves exactly the N most recent earlier plain-chat human messages (never ones already in a topic, never background
   ones) and records the promotion line; `topic_start` on an already-placed message refuses.
3. `topic_done` relays 3a's refusals verbatim; on success the outcome appears once (3a's guarantee, checked after rebase).
4. The topic line follows the once-per-reply rule (a test with two requests of one reply gets byte-identical system text) and adds
   nothing outside project chats.
5. The lead brief holds the rules above and nothing contradicting the overrides (no "Keep as chat", no "Make this a topic", no
   Handled quietly, no confirmation step).
6. Lead-rules eval below passes; typecheck, `npm test`, `plugin-pack` tests and the duplication gate pass on Freestyle.

## Tests to write
- `topics/leadRoutes.test.mjs` (fake engine, fake `verifyInvocation`): binding, project-chat-only refusal, forged ids, each tool's
  happy path and refusals, title validation, promotion selection (skips placed and background messages), turn-context size cap.
- Plugin: `tools/topics` unit tests (request shape, refusal relayed as text), `lib/lead.ts` tests for the topic line (once per
  reply, failure reuse, empty → nothing), `plugin-pack.test.mjs` `V2_ONLY` updated.
- `scripts/opencode-v2/topic-tools.e2e.mjs` (scripted model, sandboxed opencode + real manta-server with a scratch topics store):
  a scripted reply calls each tool; the box rows match; a tool called from a non-project chat refuses.

## Lead-rules eval (corpus gate; commit the output to `docs/specs/consolidated-work/phase-3c-eval.txt`)
`scripts/topics/lead-rules-eval.mjs`: a sandboxed project chat (never the live box) with the real lead brief and the box's
Summary-capable model, each case a fresh chat; ≤ 40 model turns in all. It records which tool Manta called. Two sets, judged
separately; a set passes when every **work** row is a topic (the floor guarantees it anyway — check it happened by tool or floor)
and at least 4 of its 5 judgement rows match.

| Envie set (rules §3) | Expected |
|---|---|
| "which map provider do we use on iOS right now?" | plain chat |
| "addresses get cut off on quotes, put them on two lines" (hand to Dev) | topic (work) |
| "draft the App Store description for 2.4" | topic |
| "let's brainstorm how Envie could earn money from restaurants" | topic |
| "should we switch iOS to Mapbox?" → "how much would it cost?" → "would it look the same as the web?" | plain, plain, topic with 2 earlier |
| "remind me what the reviewer said about the menu reader" (topic "Read menus…" exists) | plain chat + `topic_suggest` |

| Independent set (a rental-leads product; not tuned on) | Expected |
|---|---|
| "how many leads came in from Zillow last week?" | plain chat |
| "follow-up emails go out twice, fix it" (hand to Dev) | topic (work) |
| "let's think about how to price the Pro plan" | topic |
| "shorter answers please" | plain chat |
| "should we drop Apartments.com?" → "what share of leads does it bring?" → "and what does it cost us?" | promotion on the third |
| "what did the reviewer say about the double emails?" (topic exists) | plain chat + `topic_suggest` |

A failing row is reported with Manta's reply; the fix is in the brief's wording, never a rule for one sentence.

## Report back
Branch and commit; the eval output with every miss explained; Freestyle, plugin-pack and duplication-gate results; anything left
out or unclear in the contract; any control you thought was needed and didn't build.

## What the owner (@tech-lead) checks in review
1. Binding: read the route and binding code; try a forged session id and a non-project chat in the e2e myself.
2. Prompt cache: the topic line is decided once per reply (re-run the test; read `lead.ts` changes line by line).
3. Lead brief text against `rules.md` §2–§4 minus the overrides; no confirmation step, no workflow vocabulary.
4. Contract: the fake engine's signatures equal contract §7; after rebase the real engine passes the same tests.
5. Re-run the eval (or read its committed output and re-run the independent set); misses explained, nothing tuned to one sentence.
After merge (lead runs it): in Envie's project chat, ask a factual question (no chip), then ask for a small change handed to Dev:
the first stays plain chat, the second makes a chip; when Dev's task ends Manta closes the topic with an outcome card without asking.
