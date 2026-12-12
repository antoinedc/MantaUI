# Consolidated work, phases 3–4 — the contract between the parallel tasks

Status: pinned by the Tech Lead, 2026-12-10, so five tasks can be built at once. **Every task codes against this file; nobody
changes it alone.** A task that finds it wrong or missing stops that part, says what is needed in its report, and builds the rest.
Spec: `spec.md` (§13 lists what this contract changes in the spec). Design source: `docs/screens/consolidated-work/rules.md`,
`decisions.md` rounds 2–4, `mockup-r4.html` (looks), with the founder's overrides of spec §11.

## 1. The tasks and their paths

| Task | Brief | Starts | Owns (only these paths; anything else = ask in the report) |
|---|---|---|---|
| **3a** box engine | `phase-3a-dev-brief.md` | when phase 2 merges (or from the phase-2 branch tip once its store + status modules are committed, rebasing as it lands) | `src/server/topics/**` (new files; in phase-2 files only the additions listed in 3a), `src/server/rpc.mjs` (the `topics:*` channels), `src/server/opencode.mjs` (the `topicId` on a prompt, the outcome-part posting helper if it lives there), `src/shared/opencodeV2.mjs` (mapping of the two new parts), `src/shared/sessionRail.mjs` + `.d.mts` (the new role), `src/server/sessionStatus.mjs` (role facts), `src/server/index.mjs` (one wiring block marked `// topics (phase 3a)`), `scripts/topic-migration-report.mjs` + `scripts/sidebar-roles-report.mjs` (flags) |
| **3b** renderer | `phase-3b-dev-brief.md` | **now**, from `write-phase-2-dev-brief-topic` (= main with phase 1); rebased on main when phase 2 / 3a merge | `src/renderer/topics/**` (new), `src/renderer/ChatPanel.tsx`, `Transcript*.tsx`, `InputArea.tsx`, `Sidebar.tsx`, `sessionTree.ts`, `App.tsx` (right-slot union), `src/shared/topicsWire.ts` (new, from §2 and §5 verbatim), `src/renderer/api/httpApi.ts` + `src/shared/api.ts` + `src/shared/types.ts` (part union, tree-node fields), `src/renderer/api/demo*.ts` (fixtures), `tests/visual/**` rows |
| **3c** Manta's topic tools | `phase-3c-dev-brief.md` | **now**, same base, engine faked; rebased onto 3a before its PR is marked ready | `docs/opencode-plugins-v2/manta/tools/topics.ts` (new), `docs/opencode-plugins-v2/manta/tools/index.ts`, `docs/opencode-plugins-v2/manta/lib/lead.ts`, `docs/opencode-plugins-v2/manta/tools/scopes.ts` (the four tools in the `lead` group; added 2026-12-11), `src/server/agents.mjs` (lead brief text, the binding of the four tools), `src/server/topics/leadRoutes.mjs` (new; the `/api/topics/lead/*` routes), `scripts/opencode-v2/plugin-pack.test.mjs` (`V2_ONLY`), one wiring block in `index.mjs` marked `// topics lead (phase 3c)` |
| **4a** background routing (box) | `phase-4a-dev-brief.md` | **now**, same base (needs nothing of phases 2–3; reads a topic through the injected `topicBrief`) | `src/server/background/**` (new), `src/server/promptDelivery.mjs`, `src/server/schedule.mjs` (fire-time fields only), `docs/opencode-plugins-v2/manta/tools/background.ts` (new) + `tools/index.ts` (one registration line), `src/shared/opencodeV2.mjs` (live-card and topic-note mapping only), `src/server/rpc.mjs` (one `background:*` block), one call beside the `info.command` stamping (§5), one wiring block in `index.mjs` marked `// background (phase 4a)` |
| **4b** live card + background labels (renderer) | `phase-4b-dev-brief.md` | when **3b** merges | `src/renderer/background/**` (new), the one transcript part switch line, 3b's focus (pin), `src/shared/types.ts` (4b types) |

Overlaps are deliberate and tiny: `index.mjs` (one marked block each), `tools/index.ts` (one line each), `opencodeV2.mjs`
(3a maps `topic-outcome`, 4a maps `live-card`, separate functions), `src/shared/types.ts` (3b, then 4b). The rebase is the later
task's job; a conflict outside those lines means someone left their paths — the reviewer treats it as a finding.

Merge order: phase 2 → 3a → 3c → 3b → 4a → 4b. 3b may merge before 3a: with no `topics:*` channel on the box it must degrade
to the phase-1 chat exactly (§6), so the order between 3a and 3b is free. 4a needs 3a for real topic briefs but works without
(§7). **Release rule:** no `server-v*` / `mac-v*` tag between the 3a and 3b merges — 3a alone hides migrated conversations
from the sidebar while only 3b shows their topics. Phase 4 may ship later than phase 3, but **4a and 4b ship in the same release** (4a's
notes and live cards are parts only 4b draws).

## 2. RPC channels (box → renderer; class-1 errors: safe sentence + `console.warn`)

Every channel takes a **session id**, never a project slug: the box resolves the project and its project chat. A session the box
can't place answers `{ supported: false }` (not an error); the renderer then draws the phase-1 chat. An unknown channel (older box)
is handled the same way.

```ts
// src/shared/topicsWire.ts — created by 3b; 3a and 4a import the JSDoc shapes from it. Change only through the Tech Lead.
export type TopicStatus = "waiting" | "inProgress" | "open" | "done";
export type TopicDoneKind = "done" | "stopped" | "quiet";

export type TopicWaiting = {
  kind: "question" | "permission" | "tracker" | "failed" | "ask";   // "ask" = a background finding waiting on the founder (4a)
  sessionId?: string;            // where the question / permission is (the project chat or a job session)
  text?: string;                 // one line, plain, ≤ 160 chars
  workKey?: string;              // the TopicWork.key (job id) this is about, when the topic waits on a task: that row is marked in the card
  decision?: true;               // kind "failed" only: the task ended on an open decision question the person can answer (absent = nothing to answer: it failed, was stopped or never started)
};

export type TopicWork = {
  key: string;                   // job id, else session id
  sessionId: string | null;      // to open it (Open session); null = nothing to open
  title: string;                 // displayTitle, never a slug
  agent: string | null;          // agent display name
  model: string | null;          // "provider/model"
  state: "running" | "paused" | "queued" | "done" | "failed" | "stopped";
  startedAt: number | null;
  endedAt: number | null;
  resultMessageId: string | null; // the background-result message in the project chat, when one was posted
};

export type TopicLink = { kind: "pr" | "url" | "file"; url: string; label: string; source: "forge" | "report" | "receipt" };

export type TopicOutcome = {
  asked: string;                 // the topic's first human quote, ≤ 240 chars
  conclusion: string;            // or "Where it stood" for done_kind quiet
  startedAt: number; endedAt: number;
  links: TopicLink[];
  messageId: string | null;      // the outcome part's message in the chat; null for migrated topics (never posted)
};

export type TopicSummary = {
  id: string;
  title: string;
  status: TopicStatus;
  older: boolean;                // done and outcome seen > 2 days ago
  doneKind: TopicDoneKind | null;
  createdAt: number; updatedAt: number; doneAt: number | null;
  createdBy: "manta" | "handoff" | "promotion" | "user" | "migration";
  anchorMessageId: string | null;   // the user message the topic card hangs under (its first member in the live chat), null if none there
  source: { sessionId: string; title: string } | null;  // history lives in an old conversation ("Earlier, in …")
  startedFrom: string | null;    // plain label of a background source ("Scheduled check-in"), shown as "Started from …"
  waiting: TopicWaiting | null;
  work: TopicWork[];             // running/paused/queued first, then ended, newest first; at most 20
  messageCount: number;          // human messages in the topic
  outcome: TopicOutcome | null;
  liveCardIds: string[];         // phase 4 (empty before)
};

// topics:thread {sessionId}
export type TopicThread =
  | { supported: false }
  | {
      supported: true;
      revision: number;            // bumps on any change of this thread's topics/membership
      project: { slug: string; name: string };
      isProjectChat: boolean;      // this session is (in the lineage of) the project chat
      liveSessionId: string;       // the project chat's live session
      topics: TopicSummary[];      // every topic that is not older (active + done), newest updatedAt first
      olderCount: number;
      sinceYouWereHere: { at: number; firstMessageId: string | null } | null;  // null = nothing new or never seen
    };

// topics:list {sessionId, include: "older"} → { supported: true, topics: TopicSummary[] } (older ones only; active/done come with thread)

// topics:membership {sessionId}
export type TopicMembership =
  | { supported: false }
  | {
      supported: true;
      revision: number;
      sessionTopic: string | null;                 // the whole session is one topic (topic_source)
      messages: Record<string, string>;            // user message id → topic id (explicit rows only; assistants derive by parentID)
      suggestions: Record<string, { topicId: string; userMessageId: string }>;   // assistant message id → "Looks related to …"
      promotions: Record<string, { topicId: string; movedCount: number }>;       // assistant message id → "This became a topic …"
      cards: Record<string, string>;               // assistant message id → topic id: the topic card under this reply
    };

// topics:move {sessionId, messageId, toTopicId: string | null}  (null = plain chat)
export type TopicMoveResult = { ok: true; undoToken: string; fromTopicId: string | null; toTopicId: string | null } | { ok: false; error: string };
// topics:undo-move {undoToken} → { ok: true } | { ok: false, error }
// topics:seen {sessionId, at: number, outcomeTopicIds?: string[]} → { ok: true }
```

Rules the box enforces (3a) and the renderer relies on (3b):
- `topics:move` only for a **user** message of the project chat lineage or a source session; the assistant replies follow it
  (derived). Moving reopens a Done target topic (rules §4.4). Undo restores exactly the previous row (or no row), once; a second
  undo or a token older than 24 h → `{ok:false, error:"This move can't be undone any more"}`.
- `topics:seen` sets the thread's `last_seen_at = max(stored, at)` and `outcome_seen_at` of the named topics if unset. The renderer
  calls it (a) when the project chat stops being the active, visible pane (navigate away, window blur) with `at` = the newest
  message time it showed, and (b) when an outcome card was ≥ 50 % on screen (IntersectionObserver), batched ≤ 1 per 2 s.
- `sinceYouWereHere` is the first message after `last_seen_at` that is not from the founder; null when none, or when nothing was
  ever seen (first open after the migration: no divider).

## 3. Send path

`opencode:prompt` gains one optional field `topicId: string`. The box records `topic_message {reason:"chip"}` (or `answer` —
not sent by the client; see below) **before** the prompt is posted, at the `beforePrompt` chokepoint, keyed by the client-minted
message id (the send already mints `msg_…`). An unknown or other-project `topicId` → the send is refused with "That topic isn't in
this chat any more" and nothing is posted. Sending into a Done topic reopens it (fact: a member message newer than `done_at`).
A question-card answer carries nothing: the turn continues in the topic of the message being answered (derived).

## 4. Bus hint

`{kind: "topics.updated", payload: {sessionIds: string[]}}` — coalesced to ≤ 1 per second per thread; `sessionIds` = the lineage
of the project chat plus any source session whose topics changed. The renderer re-reads `topics:thread` and
`topics:membership` when its session is listed, and on every `resync`. No payload data is trusted; it is a hint.

## 5. Message parts (box-authored, posted as V2 synthetic messages, `delivery: "queue"`, id minted and stored before posting, retried until delivered — the background-result mechanism)

```ts
// mapped in src/shared/opencodeV2.mjs from a synthetic with metadata.source === "manta"
export type OpencodeTopicOutcomePart = { id: string; messageID: string; sessionID: string; type: "topic-outcome"; topicId: string };
export type OpencodeLiveCardPart    = { id: string; messageID: string; sessionID: string; type: "live-card"; cardId: string };   // phase 4a
export type OpencodeTopicNotePart   = { id: string; messageID: string; sessionID: string; type: "topic-note"; topicId: string | null; text: string; source: string }; // phase 4a: bg_tell
```

Phase 4 channel (4a box, 4b renderer), same error class, same `supported:false` rule:

```ts
// background:live-cards {sessionId} → { supported: false } | { supported: true; revision: number; cards: LiveCard[] }
export type LiveCard = {
  id: string;
  topicId: string | null;
  watched: string;               // what is being watched, ≤ 80 chars ("App Store review of 2.4")
  status: string;                // the latest status in one line, ≤ 160 chars
  needsYou: boolean;             // the last check-in asked the founder (chip turns red via the topic's waiting)
  checkedAt: number; nextAt: number | null;
  messageId: string;             // the anchor's current message: only this copy is drawn
  history: { from: number; to: number; status: string }[];   // newest first; identical consecutive results already collapsed; ≤ 50
  endedAt: number | null;        // the check-ins stopped; the card shows its final status
};
// bus hint {kind: "background.updated", payload: {sessionIds: string[]}} — same rules as topics.updated
```

4a also stamps, in `opencode:messages` / `opencode:message`, `info.origin = { kind: "schedule" | "webhook" | "plugin" | "peer"
| "tracker" | "background-ask", label: string }` on a **user** message whose recorded prompt origin is not `user` / `unknown`
(the way `info.command` is stamped today). 4b draws such a message as a labelled box note instead of a founder bubble.

Parts carry ids only (plus `text` for a note): the card draws from `topics:thread` (outcome) / `background:live-cards` (live
card), so a card can change without a new message. Metadata on the synthetic: `metadata.manta = { kind: "topic-outcome" |
"live-card" | "topic-note", topicId?, cardId?, source? }`. The messages are `info.role: "assistant"`, `completed` stamped (like
background results), so turn readers treat them as finished. A synthetic is **not** a prompt: it starts no turn and costs no tokens.

## 6. Session tree (sidebar)

3a adds to every tree node the box sends (old clients ignore both):
- `role: "topicSource"` for a chat root that the applied migration turned into the source of topics of a project that has a
  project chat (it is not that chat's lineage). `isRootRole("topicSource") === false`, so phase-1 code already gives it no row
  (the open one keeps its row).
- `projectChat: true` on the project chat's live session node.
3b: in a workspace with a `projectChat` node, the live work found under `topicSource` roots joins the project chat's
"Agent work · N" line (not the loose group). Nothing else in the sidebar changes. Chats outside any project and chats in projects
with no project chat keep the phase-1 rows (§11 Q2).

## 7. Interfaces between box tasks (in-process, injected in `index.mjs`)

```js
// 3a — src/server/topics/engine.mjs: createTopicsEngine(deps) returns, besides the RPC handlers:
engine.ensureTopicForWork({ sessionId, messageId|null, kind: "handoff"|"task"|"delegate"|"schedule", title, jobId|null, scheduleJobId|null, at })
  // the handoff floor (spec §4): no topic on that message → make one (created_by "handoff") and attach it. Returns { topicId }.
engine.topicOfMessage(sessionId, messageId) → topicId | null          // explicit row, else derived (parentID / source session)
engine.topicOfJob(jobId) → topicId | null
engine.topicOfScheduleJob(scheduleJobId) → topicId | null           // the floor's topic_schedule link (3a §D)
engine.topicBrief(topicId) → { title, status, asked, whereItStood, openWork: string[], links } | null   // ≤ 2 KB of text in all
engine.projectChatOf(sessionId) → { slug, liveSessionId } | null
engine.lead.start({ sessionId, messageId, title, messageIds }) / .suggest({ sessionId, assistantMessageId, topicId })
       / .done({ topicId, conclusion, kind }) / .title({ topicId, title }) / .turnContext({ sessionId, messageId })   // used by 3c
  // each returns { ok: true, ... } or { ok: false, error: <one plain sentence the model can act on> }
engine.addHold({ topicId, kind: "ask", text, sourceRef }) / engine.clearHold({ topicId, sourceRef })   // used by 4a
engine.onLiveCardChange({ topicId })                                    // 4a → 3a: status "inProgress" while a live card runs
```

### 7a. `engine.lead.*` pinned in detail (Tech Lead, 2026-12-11, from the 3c owner review; binding on 3a, wins over the 3a brief's shorter lines)

Every `lead.*` call carries the BOUND chat's `sessionId` (3c passes it; it comes from the verified live call, never from the model).
The engine resolves `projectChatOf(sessionId)` and refuses any `topicId` that is not a topic of that project's thread with
`"That topic isn't in this chat."` — a model in one project's chat can never close, rename or point at another project's topic.

```js
engine.lead.start({ sessionId, messageId, title, messageIds })
  // messageId = the user message being answered; messageIds = the promotion's earlier plain-chat human messages, oldest first (3c picks them; [] = no promotion)
  // → { ok: true, topicId }  — created_by "promotion" when messageIds is non-empty (and the promotion line recorded under the current reply), else "manta"
  // → { ok: false, error: "This message is already in <title>." } when messageId already has a topic (explicit or derived)
engine.lead.suggest({ sessionId, assistantMessageId, topicId }) → { ok: true } | { ok: false, error }
engine.lead.done({ sessionId, topicId, conclusion, kind: "done" | "stopped" }) → { ok: true } | { ok: false, error }   // refusals as in the 3a brief
engine.lead.title({ sessionId, topicId, title }) → { ok: true } | { ok: false, error }
engine.lead.turnContext({ sessionId, messageId }) →
  | { ok: false, error }                                   // couldn't read: 3c reuses its last text
  | { ok: true,
      current: null | {                                    // the topic of messageId (topicOfMessage), null = plain chat
        id, title, status,                                 // status: TopicStatus
        openWork: string[],                                // ≤ 5 one-line labels of running / paused / queued work ("Dev: Fix cut-off addresses")
        waiting: string | null,                            // ONE plain line (TopicWaiting.text, else a short phrase for its kind) — a string, not the object
        source: { sessionId, title } | null,               // history lives in an old conversation
        resume: null | { outcome: string | null, whereItStood: string | null, exchanges: string[] },  // only when source is set; exchanges = first lines of the last 3, oldest first
      },
      active: { id, title, status }[],                     // the project's topics that are not done, newest updatedAt first, ≤ 30
    }
```
The engine returns facts only; 3c renders them (plain words, ≤ 2 KB, the "earlier messages" list it reads itself). The engine
never returns a ready-made `text`. Engine object shape in `index.mjs`: `{ lead, projectChatOf, topicOfMessage, … }` at top level;
3c's rebase assigns it in its own block (`topicsLeadRef.current = <3a's engine>`), 3a does not reference `topicsLeadRef`.

4a receives `topicBrief`, `topicOfMessage`, `topicOfScheduleJob`, `projectChatOf`, `addHold`, `clearHold`, `onLiveCardChange` as **optional** deps:
absent (3a not merged) → no brief appended, no topic attached, holds skipped, routing decided by the project folder alone (4a §2).
3c receives `engine.lead` as a dep; until 3a merges its tests use a fake with exactly these signatures.
