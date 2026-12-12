// src/shared/topicsWire.ts — the wire shapes of the `topics:*` channels, copied VERBATIM from
// docs/specs/consolidated-work/phase-3-4-contract.md §2 and §5. 3a (the box engine) and 4a import the JSDoc shapes from here.
// Change only through the Tech Lead: the contract file is the source, this file mirrors it.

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

// §5 — message parts (box-authored, posted as V2 synthetic messages; 3a maps `topic-outcome`).
// mapped in src/shared/opencodeV2.mjs from a synthetic with metadata.source === "manta"
export type OpencodeTopicOutcomePart = { id: string; messageID: string; sessionID: string; type: "topic-outcome"; topicId: string };
