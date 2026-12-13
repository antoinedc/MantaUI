// demoReceipts.ts — the background-receipts moments of the `topics` demo state (spec docs/specs/consolidated-work/2026-12-13-fix-design-
// background.md §4; docs/screens/background/conformance.md): the Envie project chat with scheduled checks, a webhook and a failed delivery,
// answered by an in-memory "box". `&variant=` picks the moment:
//
//   receipts        a project chat with two topics: source rows for confirmed inputs (one with merged repeats), a waiting check, a cancelled
//                   one, a failed webhook and a failed peer message; the Background line is closed and says the newest outcome + failures
//   receipts-error  the same chat, but the box fails every background read: the transcript is intact and the line says it is unavailable
//   receipts-old    the same chat on a box without the `background:*` channels: the chat draws as before, nothing added
//
// Plus `orphans()`: the failed deliveries that reach no chat, for Fleet (`?demo&desktop&state=agents&orphans`). Every time is relative to
// DEMO_T0, the renderer's pinned clock. Served only in those states, so no other baseline moves.

import type { OpencodeMessage } from "../../shared/types.js";
import type { BackgroundDetailAnswer, BackgroundListAnswer, Receipt } from "../../shared/backgroundTypes.js";
import type { TopicMembership, TopicSummary, TopicThread } from "../../shared/topicsWire.js";
import { DEMO_T0 } from "./demoFixture.js";

export const RECEIPTS_VARIANTS = ["receipts", "receipts-error", "receipts-old"] as const;
export type ReceiptsVariant = (typeof RECEIPTS_VARIANTS)[number];
export const isReceiptsVariant = (v: string): v is ReceiptsVariant => (RECEIPTS_VARIANTS as readonly string[]).includes(v);

// the same chat as the `topics` state (demoTopics.ts SES_ENVIE); kept as a literal so the two files do not import each other
const SES = "ses_envie_chat";
const MIN = 60_000;
const HOUR = 60 * MIN;
const ago = (ms: number) => DEMO_T0 - ms;

const u = (id: string, text: string, at: number): OpencodeMessage => ({
  info: { id, sessionID: SES, role: "user", time: { created: at } },
  parts: [{ type: "text", id: `${id}_t`, messageID: id, text }],
});
const a = (id: string, parent: string, text: string, at: number): OpencodeMessage => ({
  info: { id, sessionID: SES, role: "assistant", parentID: parent, modelID: "claude-opus-4-7", providerID: "anthropic", time: { created: at, completed: at + 8_000 } },
  parts: [{ type: "text", id: `${id}_t`, messageID: id, text }],
});

const CHECK_TEXT =
  "Check on the App Store review for Envie 2.4 (build 214). Look at the status in App Store Connect; if it changed since the last check, tell me what it is now and what it means for the release. " +
  "If it is still in review, say nothing new — one line is enough. If it was rejected, quote Apple's reason word for word and draft the reply to the reviewer.";
const HOOK_TEXT = "Webhook from App Store Connect: build 2.4 (214) changed state from WAITING_FOR_REVIEW to IN_REVIEW.";
const LONG_URL = "https://appstoreconnect.apple.com/apps/6792363427/appstore/ios/version/inflight/e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855?build=214&tab=review-submissions";
const FAILED_HOOK_TEXT = `Webhook from App Store Connect: build 2.4 (214) was rejected. Reason: guideline 2.1 — App Completeness. Details: ${LONG_URL}`;
const PEER_TEXT = "Message from the Ronda chat: the shared maps key is rotated; Envie needs the new key before the next release build.";

export function receiptsTranscript(): OpencodeMessage[] {
  return [
    u("m_u0", "let's brainstorm how Envie could price the premium plan", ago(7 * HOUR)),
    a("m_a0", "m_u0", "Three options: flat per restaurant, per menu, or a booking commission. The flat plan is simplest to explain.", ago(7 * HOUR - MIN)),
    u("m_u1", "submit 2.4 to the App Store and check on the review every 30 minutes", ago(6 * HOUR)),
    a("m_a1", "m_u1", "Submitted. I'll check on the review every 30 minutes and tell you when something changes.", ago(6 * HOUR - 2 * MIN)),
    u("m_sched1", CHECK_TEXT, ago(3 * HOUR)),
    a("m_sched1a", "m_sched1", "Still waiting for review — nothing has changed.", ago(3 * HOUR - MIN)),
    u("m_hook", HOOK_TEXT, ago(95 * MIN)),
    a("m_hooka", "m_hook", "Apple has started the review of 2.4 (214). I'll keep watching.", ago(94 * MIN)),
    u("m_u2", "also tell me the moment it's approved", ago(40 * MIN)),
    a("m_a2", "m_u2", "Will do — an approval will reach you here as soon as it lands.", ago(39 * MIN)),
    u("m_sched2", CHECK_TEXT, ago(13 * MIN)),
    a("m_sched2a", "m_sched2", "The review is still in progress.", ago(12 * MIN)),
  ];
}

const T = (id: string, over: Partial<TopicSummary>): TopicSummary => ({
  id, title: id, status: "open", older: false, doneKind: null, createdAt: ago(8 * HOUR), updatedAt: ago(HOUR), doneAt: null, createdBy: "manta", anchorMessageId: null,
  source: null, startedFrom: null, waiting: null, work: [], messageCount: 1, outcome: null, liveCardIds: [], ...over,
});

const topics = (): TopicSummary[] => [
  T("t_release", { title: "App Store release for 2.4", status: "inProgress", updatedAt: ago(12 * MIN), anchorMessageId: "m_a1", messageCount: 3, startedFrom: "Scheduled check-in" }),
  T("t_money", { title: "Pricing the premium plan", status: "open", updatedAt: ago(7 * HOUR), anchorMessageId: "m_a0", messageCount: 1 }),
];

const RELEASE = "t_release";

/** Newest first, as the box sends them. */
function receipts(): Receipt[] {
  const r = (id: string, at: number, over: Partial<Receipt>): Receipt => ({ id, at, origin: "schedule", topicId: RELEASE, project: "envie", messageId: null, state: "posted", reason: null, leaderId: null, ...over });
  return [
    r("rc_wait", ago(MIN), { state: "waiting", reason: "busy" }),
    r("rc_hook_failed", ago(5 * MIN), { origin: "webhook", state: "failed", reason: "not-sent" }),
    r("rc_fold_b", ago(11 * MIN), { state: "folded", reason: "same-check", messageId: "m_sched2", leaderId: "rc_sched2" }),
    r("rc_fold_a", ago(12 * MIN), { state: "folded", reason: "same-check", messageId: "m_sched2", leaderId: "rc_sched2" }),
    r("rc_sched2", ago(13 * MIN), { messageId: "m_sched2" }),
    r("rc_cancelled", ago(30 * MIN), { topicId: null, state: "cancelled", reason: "schedule-cancelled" }),
    r("rc_hook", ago(95 * MIN), { origin: "webhook", messageId: "m_hook" }),
    r("rc_peer_failed", ago(2 * HOUR), { origin: "peer", topicId: "t_money", state: "failed", reason: "unconfirmed" }),
    r("rc_sched1", ago(3 * HOUR), { messageId: "m_sched1" }),
  ];
}

const ORIGINALS: Record<string, string> = {
  rc_wait: CHECK_TEXT,
  rc_hook_failed: FAILED_HOOK_TEXT,
  rc_fold_b: CHECK_TEXT,
  rc_fold_a: CHECK_TEXT,
  rc_sched2: CHECK_TEXT,
  rc_cancelled: CHECK_TEXT,
  rc_hook: HOOK_TEXT,
  rc_peer_failed: PEER_TEXT,
  rc_sched1: CHECK_TEXT,
};

/** Failed deliveries with no chat to reach (Fleet). */
const orphanReceipts = (): Receipt[] => [
  { id: "rc_o1", at: ago(20 * MIN), origin: "webhook", topicId: null, project: "ronda-1b2c3d4e5f", messageId: null, state: "failed", reason: "target-gone", leaderId: null },
  { id: "rc_o2", at: ago(3 * HOUR), origin: "schedule", topicId: null, project: "ronda-1b2c3d4e5f", messageId: null, state: "failed", reason: "target-gone", leaderId: null },
  { id: "rc_o3", at: ago(26 * HOUR), origin: "peer", topicId: null, project: "manta-0a1b2c3d4e", messageId: null, state: "failed", reason: "target-gone", leaderId: null },
];
const ORPHAN_ORIGINALS: Record<string, string> = { rc_o1: HOOK_TEXT, rc_o2: CHECK_TEXT, rc_o3: PEER_TEXT };

const UNSUPPORTED: { ok: false; code: "UNSUPPORTED" } = { ok: false, code: "UNSUPPORTED" };

/** What the `topics` demo box answers for a receipts moment: the topics of the chat plus the background channels. */
export function createDemoReceiptsApi(variant: ReceiptsVariant) {
  const thread = (): TopicThread => ({
    supported: true,
    revision: 1,
    project: { slug: "envie", name: "Envie" },
    isProjectChat: true,
    liveSessionId: SES,
    topics: topics(),
    olderCount: 0,
    sinceYouWereHere: null,
  });
  const membership = (): TopicMembership => ({
    supported: true,
    revision: 1,
    sessionTopic: null,
    messages: { m_u0: "t_money", m_u1: RELEASE, m_sched1: RELEASE, m_hook: RELEASE, m_u2: RELEASE, m_sched2: RELEASE },
    cards: { m_a0: "t_money", m_a1: RELEASE },
    suggestions: {},
    promotions: {},
  });
  return {
    topicsThread: () => Promise.resolve(thread()),
    topicsMembership: () => Promise.resolve(membership()),
    topicsList: () => Promise.resolve({ supported: true as const, topics: [] }),
    topicsMove: () => Promise.resolve({ ok: false as const, error: "Moving messages isn't part of this demo." }),
    topicsUndoMove: () => Promise.resolve({ ok: false as const, error: "Moving messages isn't part of this demo." }),
    topicsSeen: () => Promise.resolve({ ok: true as const }),
    backgroundList: (): Promise<BackgroundListAnswer> => {
      if (variant === "receipts-old") return Promise.resolve(UNSUPPORTED);
      if (variant === "receipts-error") return Promise.reject(new Error("demo: the box did not answer"));
      const items = receipts();
      return Promise.resolve({ ok: true, items, next: null, failed: items.filter((x) => x.state === "failed").length });
    },
    backgroundDetail: ({ id }: { sessionId: string | null; id: string }): Promise<BackgroundDetailAnswer> =>
      variant === "receipts" && ORIGINALS[id] !== undefined ? Promise.resolve({ ok: true, text: ORIGINALS[id] }) : Promise.resolve({ ok: false, code: "NOT_FOUND" }),
  };
}

/** Fleet: the orphan scope (a null session) answers the failures that reach no chat; a chat's own scope has none here. */
export function createDemoOrphansApi() {
  return {
    backgroundList: ({ sessionId }: { sessionId: string | null }): Promise<BackgroundListAnswer> => {
      if (sessionId !== null) return Promise.resolve({ ok: true, items: [], next: null, failed: 0 });
      const items = orphanReceipts();
      return Promise.resolve({ ok: true, items, next: null, failed: items.length });
    },
    backgroundDetail: ({ id }: { sessionId: string | null; id: string }): Promise<BackgroundDetailAnswer> =>
      ORPHAN_ORIGINALS[id] !== undefined ? Promise.resolve({ ok: true, text: ORPHAN_ORIGINALS[id] }) : Promise.resolve({ ok: false, code: "NOT_FOUND" }),
  };
}
