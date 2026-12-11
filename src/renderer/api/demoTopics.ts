// demoTopics.ts — the `topics` demo state (consolidated work, phase 3; docs/screens/consolidated-work/mockup-r4.html): the Envie project
// chat with topics, answered by an in-memory "box". `&variant=` picks the moment of the mockup:
//
//   new          a brand-new project: nothing yet, no chips, no All topics button
//   two          two topics going (Dev builds a fix, a brainstorm) and two plain-chat rounds
//   back         back after a week: a waiting topic, work in progress, a brainstorm, finished topics, "Since you were here" (default)
//   focus        the same data as `back`; the capture selects a chip (a real click)
//   move         the same data as `back`; the capture opens ⋯ → Move to topic… on a message
//   panel        the same data as `back`; the capture opens All topics
//   outcome      the finished topics' outcome cards (done, went quiet, dropped, a report link) and the All topics button
//   unsupported  the box can't place the session: the phase-1 chat, with no chips, no button and no ⋯
//   livecard        (phase 4) `back` plus the App Store release's live progress card, one copy at the end of the chat
//   livecard-news   (phase 4) the same card after a check-in with news: it moved to the end (the older anchor's message is still in the
//                   transcript and draws nothing), the status changed and the history grew
//   livecard-ended  (phase 4) the check-ins stopped: the card shows its final status and no next time
//   note            (phase 4) a short note from Manta ("From the scheduled check-in"), a background-origin message as one line, and the card
//
// A move really changes the membership (and Undo puts it back), so the whole round trip is visible in the demo. Every time is relative
// to DEMO_T0, the renderer's pinned clock. Served only in the `topics` state, so no other baseline moves.

import type { OpencodeMessage, OpencodeSessionListItem, Project } from "../../shared/types.js";
import type { LiveCard, LiveCardsAnswer, TopicMembership, TopicMoveResult, TopicSummary, TopicThread } from "../../shared/topicsWire.js";
import { DEMO_T0 } from "./demoFixture.js";

export const TOPICS_VARIANTS = ["new", "two", "back", "focus", "move", "panel", "outcome", "unsupported", "livecard", "livecard-news", "livecard-ended", "note"] as const;
export type TopicsVariant = (typeof TOPICS_VARIANTS)[number];
export const pickTopicsVariant = (raw: string | null): TopicsVariant => ((TOPICS_VARIANTS as readonly string[]).includes(raw ?? "") ? (raw as TopicsVariant) : "back");

/** The moments that are the back-after-a-week chat plus phase 4's live card (one set of topics and one membership). */
export const isLiveCardVariant = (v: TopicsVariant): boolean => v === "livecard" || v === "livecard-news" || v === "livecard-ended" || v === "note";

export const SES_ENVIE = "ses_envie_chat";
export const TOPICS_CWD = "/home/dev/projects/envie";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const ago = (ms: number) => DEMO_T0 - ms;

export const topicsProjects: Project[] = [
  { tmuxSession: "envie", defaultCwd: TOPICS_CWD, attached: true, windows: [{ index: 0, name: "Envie", active: true, paneCurrentPath: TOPICS_CWD, opencodeSessionId: SES_ENVIE }] },
  { tmuxSession: "ronda", defaultCwd: "/home/dev/projects/ronda", attached: true, windows: [{ index: 0, name: "ronda", active: false, paneCurrentPath: "/home/dev/projects/ronda", opencodeSessionId: "ses_ronda" }] },
];

export const topicsStatus = {
  envie: { 0: { running: true, subagents: 0, attention: false } },
  ronda: { 0: { running: false, subagents: 0, attention: false, lastMessageAt: ago(3 * HOUR) } },
} as Record<string, Record<number, { running: boolean; subagents: number; attention: boolean; lastMessageAt?: number }>>;

export const topicsSessionList: OpencodeSessionListItem[] = [
  { id: SES_ENVIE, slug: "envie", title: "Envie", directory: TOPICS_CWD, time: { created: ago(30 * DAY), updated: ago(MIN) }, model: { id: "claude-opus-4-7", providerID: "anthropic" } },
  { id: "ses_ronda", slug: "ronda", title: "ronda", directory: "/home/dev/projects/ronda", time: { created: ago(9 * DAY), updated: ago(3 * HOUR) }, model: { id: "claude-opus-4-7", providerID: "anthropic" } },
];

// ---------------------------------------------------------------------------
// transcript
// ---------------------------------------------------------------------------

const u = (id: string, text: string, at: number): OpencodeMessage => ({
  info: { id, sessionID: SES_ENVIE, role: "user", time: { created: at } },
  parts: [{ type: "text", id: `${id}_t`, messageID: id, text }],
});
const a = (id: string, parent: string, text: string, at: number): OpencodeMessage => ({
  info: { id, sessionID: SES_ENVIE, role: "assistant", parentID: parent, modelID: "claude-opus-4-7", providerID: "anthropic", time: { created: at, completed: at + 8_000 } },
  parts: [{ type: "text", id: `${id}_t`, messageID: id, text }],
});
// `background: true` keeps the box-posted outcome out of the turn before it (a turn's "Reflected for …" must not stretch to the day the topic ended);
// the real box has to do the same for a `topic-outcome` message (see the report's doubts).
const outcome = (id: string, topicId: string, at: number): OpencodeMessage => ({
  info: { id, sessionID: SES_ENVIE, role: "assistant", background: true, time: { created: at, completed: at } },
  parts: [{ type: "topic-outcome", id: `${id}_p`, messageID: id, sessionID: SES_ENVIE, topicId }],
});
const result = (id: string, jobId: string, text: string, at: number): OpencodeMessage => ({
  info: { id, sessionID: SES_ENVIE, role: "assistant", background: true, time: { created: at, completed: at } },
  parts: [{ type: "background-result", id: `${id}_p`, messageID: id, sessionID: SES_ENVIE, childSessionId: `ses_${jobId}`, jobId, state: "completed", agent: "agent-dev", text }],
});

function twoMoment(): OpencodeMessage[] {
  return [
    u("m_u1", "addresses get cut off on quotes, put them on two lines", ago(40 * MIN)),
    a("m_a1", "m_u1", "On it. I've started a topic for this and handed the layout change to Dev; I'll tell you when it's in.", ago(39 * MIN)),
    u("m_u2", "which map provider do we use on iOS right now?", ago(25 * MIN)),
    a("m_a2", "m_u2", "Apple Maps on iOS, Google on the web.", ago(24 * MIN)),
    u("m_u3", "should we switch iOS to Mapbox?", ago(12 * MIN)),
    a("m_a3", "m_u3", "Mapbox would give us styled maps and offline tiles; it costs per active user. Apple Maps is free but we can't restyle it.", ago(11 * MIN)),
    u("m_u4", "how much would it cost?", ago(6 * MIN)),
    a("m_a4", "m_u4", "At your current volume about 40 USD a month on the first plan, rising with usage.", ago(5 * MIN)),
  ];
}

function backMoment(): OpencodeMessage[] {
  return [
    u("m_u1", "put the restaurant menus into the app, read them from the PDFs", ago(9 * DAY)),
    a("m_a1", "m_u1", "Started a topic: Read menus from PDFs. Dev is building the reader; I'll report when it's done.", ago(9 * DAY - 2 * MIN)),
    result("m_r1", "job_menus", "Menu reader merged: PDFs are parsed on upload, 14 of 15 sample menus read cleanly.", ago(8 * DAY)),
    outcome("m_o1", "t_menus", ago(8 * DAY)),
    u("m_u2", "addresses get cut off on quotes, put them on two lines", ago(2 * DAY)),
    a("m_a2", "m_u2", "Done in a branch; Dev is finishing the PDF template. I'll keep it as a topic.", ago(2 * DAY - 2 * MIN)),
    u("m_u3", "which map provider do we use on iOS right now?", ago(30 * HOUR)),
    a("m_a3", "m_u3", "Apple Maps on iOS, Google on the web.", ago(30 * HOUR - MIN)),
    u("m_u4", "submit 2.4 to the App Store and keep an eye on the review", ago(5 * HOUR)),
    a("m_a4", "m_u4", "Submitted. I'll check every 30 minutes and keep one card up to date instead of posting each check.", ago(5 * HOUR - 2 * MIN)),
    u("m_u5", "let's brainstorm how Envie could earn money from restaurants", ago(4 * HOUR)),
    a("m_a5", "m_u5", "Three directions: a listing fee, a booking commission, or a premium menu-publishing plan. The commission needs a payments partner.", ago(4 * HOUR - MIN)),
    result("m_r2", "job_quote", "Quote address layout is done: addresses now wrap on two lines in the PDF.", ago(90 * MIN)),
    a("m_a6", "m_u5", "Question for you: the map filters topic needs a decision.", ago(20 * MIN)),
  ];
}

function outcomeMoment(): OpencodeMessage[] {
  return [
    u("m_u1", "read the menu PDFs into the app", ago(9 * DAY)),
    a("m_a1", "m_u1", "Started a topic: Read menus from PDFs.", ago(9 * DAY - 2 * MIN)),
    result("m_r1", "job_menus", "Menu reader merged: PDFs are parsed on upload, 14 of 15 sample menus read cleanly.", ago(8 * DAY + HOUR)),
    outcome("m_o1", "t_menus", ago(8 * DAY)),
    u("m_u2", "let's brainstorm the pricing page", ago(5 * DAY)),
    a("m_a2", "m_u2", "Started a topic: Pricing page.", ago(5 * DAY - 2 * MIN)),
    outcome("m_o2", "t_pricing", ago(2 * DAY)),
    u("m_u3", "drop the map filters, we'll do them later", ago(DAY)),
    a("m_a3", "m_u3", "Dropped. I've closed that topic.", ago(DAY - MIN)),
    outcome("m_o3", "t_filters", ago(DAY - 2 * MIN)),
  ];
}

// ---- phase 4: the live progress card, Manta's note, and a message a background source sent ----

const CARD_ID = "lc_release";
/** The message a live-card part hangs on. The box posts a new one each time the card moves to the end of the chat. */
const cardMessage = (id: string, at: number): OpencodeMessage => ({
  info: { id, sessionID: SES_ENVIE, role: "assistant", background: true, time: { created: at, completed: at } },
  parts: [{ type: "live-card", id: `${id}_p`, messageID: id, sessionID: SES_ENVIE, cardId: CARD_ID }],
});
const noteMessage = (id: string, text: string, source: string, at: number): OpencodeMessage => ({
  info: { id, sessionID: SES_ENVIE, role: "assistant", background: true, time: { created: at, completed: at } },
  parts: [{ type: "topic-note", id: `${id}_p`, messageID: id, sessionID: SES_ENVIE, topicId: "t_release", text, source }],
});
const originMessage = (id: string, text: string, at: number): OpencodeMessage => ({
  info: { id, sessionID: SES_ENVIE, role: "user", origin: { kind: "schedule", label: "Scheduled check-in" }, time: { created: at } },
  parts: [{ type: "text", id: `${id}_t`, messageID: id, text }],
});

function liveCardMoment(variant: "livecard" | "livecard-news" | "livecard-ended" | "note"): OpencodeMessage[] {
  const base = backMoment();
  if (variant === "livecard") return [...base, cardMessage("m_lc2", ago(15 * MIN))];
  if (variant === "livecard-news") return [...base.slice(0, -1), cardMessage("m_lc1", ago(3 * HOUR)), ...base.slice(-1), cardMessage("m_lc2", ago(15 * MIN))];
  if (variant === "livecard-ended") return [...base, cardMessage("m_lc2", ago(15 * MIN))];
  return [
    ...base,
    originMessage("m_ubg", "Check the App Store review of 2.4 and tell me if anything changed.", ago(18 * MIN)),
    noteMessage("m_n1", "Apple asked for a new screenshot of the menu screen. I attached the updated ones and re-submitted; the review clock restarted.", "Scheduled check-in", ago(17 * MIN)),
    cardMessage("m_lc2", ago(15 * MIN)),
  ];
}

export function topicsTranscript(variant: TopicsVariant): OpencodeMessage[] {
  if (variant === "new" || variant === "unsupported") return variant === "unsupported" ? twoMoment() : [];
  if (variant === "two") return twoMoment();
  if (variant === "outcome") return outcomeMoment();
  if (isLiveCardVariant(variant)) return liveCardMoment(variant as "livecard" | "livecard-news" | "livecard-ended" | "note");
  return backMoment();
}

/** The live cards the box would answer with (`background:live-cards`); null = this moment has none (an older box / not placed). */
function liveCardsFor(variant: TopicsVariant): LiveCard[] | null {
  if (!isLiveCardVariant(variant)) return null;
  const earlier = { from: ago(4 * HOUR + 30 * MIN), to: ago(45 * MIN), status: "Waiting for Apple’s review" };
  const first = { from: ago(5 * HOUR), to: ago(4 * HOUR + 30 * MIN), status: "Submitted: in the queue" };
  const base: LiveCard = {
    id: CARD_ID, topicId: "t_release", watched: "App Store review of 2.4", status: "Waiting for Apple’s review", needsYou: false,
    checkedAt: ago(15 * MIN), nextAt: DEMO_T0 + 15 * MIN, messageId: "m_lc2", history: [earlier, first], endedAt: null,
  };
  if (variant === "livecard-news") return [{ ...base, status: "In review: Apple started reviewing 2.4", history: [{ from: ago(45 * MIN), to: ago(30 * MIN), status: "Waiting for Apple’s review" }, earlier, first] }];
  if (variant === "livecard-ended") return [{ ...base, status: "Approved: 2.4 is live on the App Store", nextAt: null, endedAt: ago(15 * MIN), history: [{ from: ago(45 * MIN), to: ago(30 * MIN), status: "In review: Apple started reviewing 2.4" }, earlier, first] }];
  return [base];
}

// ---------------------------------------------------------------------------
// topics
// ---------------------------------------------------------------------------

const T = (id: string, over: Partial<TopicSummary>): TopicSummary => ({
  id, title: id, status: "open", older: false, doneKind: null, createdAt: ago(DAY), updatedAt: ago(HOUR), doneAt: null, createdBy: "manta", anchorMessageId: null,
  source: null, startedFrom: null, waiting: null, work: [], messageCount: 1, outcome: null, liveCardIds: [], ...over,
});

function topicsFor(variant: TopicsVariant): TopicSummary[] {
  if (isLiveCardVariant(variant)) {
    return topicsFor("back").map((t) => {
      if (t.id !== "t_release") return t;
      if (variant === "livecard-ended") {
        return { ...t, status: "done", doneKind: "done", doneAt: ago(15 * MIN), updatedAt: ago(15 * MIN), liveCardIds: [CARD_ID],
          outcome: { asked: "submit 2.4 to the App Store and keep an eye on the review", conclusion: "Envie 2.4 is live on the App Store. Apple took 4 days to start its review and 1 hour to approve it.", startedAt: ago(5 * HOUR), endedAt: ago(15 * MIN), links: [], messageId: null } };
      }
      return { ...t, liveCardIds: [CARD_ID], messageCount: variant === "note" ? 2 : 1 };
    });
  }
  if (variant === "new" || variant === "unsupported") return [];
  if (variant === "two") {
    return [
      T("t_quote", { title: "Quote addresses on two lines", status: "inProgress", updatedAt: ago(39 * MIN), anchorMessageId: "m_a1", messageCount: 1,
        work: [{ key: "job_quote", sessionId: "ses_job_quote", title: "Wrap addresses in the quote PDF", agent: "Dev", model: "anthropic/claude-sonnet-4", state: "running", startedAt: ago(38 * MIN), endedAt: null, resultMessageId: null }] }),
      T("t_mapbox", { title: "Switch iOS maps to Mapbox?", status: "open", updatedAt: ago(5 * MIN), createdBy: "promotion", anchorMessageId: "m_a4", messageCount: 2 }),
    ];
  }
  const menus: TopicSummary = T("t_menus", {
    title: "Read menus from PDFs", status: "done", doneKind: "done", doneAt: ago(8 * DAY), updatedAt: ago(8 * DAY), older: false, messageCount: 1, anchorMessageId: "m_a1",
    work: [{ key: "job_menus", sessionId: "ses_job_menus", title: "Menu reader", agent: "Dev", model: "anthropic/claude-sonnet-4", state: "done", startedAt: ago(9 * DAY), endedAt: ago(8 * DAY), resultMessageId: "m_r1" }],
    outcome: { asked: "put the restaurant menus into the app, read them from the PDFs", conclusion: "Menus are read when a PDF is uploaded; 14 of 15 sample menus read cleanly. The odd one needs a manual fix.", startedAt: ago(9 * DAY), endedAt: ago(8 * DAY),
      links: [{ kind: "pr", url: "https://github.com/envie/envie/pull/212", label: "PR #212", source: "forge" }, { kind: "file", url: `${TOPICS_CWD}/docs/menu-reader.md`, label: "docs/menu-reader.md", source: "report" }], messageId: "m_o1" },
  });
  if (variant === "outcome") {
    const pricing = T("t_pricing", { title: "Pricing page", status: "done", doneKind: "quiet", doneAt: ago(2 * DAY), updatedAt: ago(2 * DAY), messageCount: 3,
      outcome: { asked: "let's brainstorm the pricing page", conclusion: "Settled on a flat plan per restaurant with a free trial month. Left open: whether to charge for extra menus.", startedAt: ago(5 * DAY), endedAt: ago(2 * DAY), links: [], messageId: "m_o2" } });
    const filters = T("t_filters", { title: "Map filters", status: "done", doneKind: "stopped", doneAt: ago(DAY - 2 * MIN), updatedAt: ago(DAY), messageCount: 2,
      outcome: { asked: "which map filters do we need", conclusion: "You dropped it: filters will come later.", startedAt: ago(4 * DAY), endedAt: ago(DAY - 2 * MIN), links: [], messageId: "m_o3" } });
    return [filters, pricing, menus];
  }
  return [
    T("t_filters", { title: "Map filters: which provider should power the search?", status: "waiting", updatedAt: ago(20 * MIN), anchorMessageId: "m_a6", messageCount: 3, waiting: { kind: "question", text: "Which provider should power the search?" } }),
    T("t_release", { title: "App Store release for 2.4", status: "inProgress", updatedAt: ago(30 * MIN), anchorMessageId: "m_a4", messageCount: 1, startedFrom: "Scheduled check-in" }),
    T("t_quote", { title: "Quote addresses on two lines", status: "inProgress", updatedAt: ago(2 * HOUR), anchorMessageId: "m_a2", messageCount: 1,
      work: [
        { key: "job_quote", sessionId: "ses_job_quote", title: "Wrap addresses in the quote PDF", agent: "Dev", model: "anthropic/claude-sonnet-4", state: "done", startedAt: ago(3 * HOUR), endedAt: ago(90 * MIN), resultMessageId: "m_r2" },
        { key: "job_tpl", sessionId: "ses_job_tpl", title: "Finish the PDF template", agent: "Dev", model: "anthropic/claude-sonnet-4", state: "running", startedAt: ago(70 * MIN), endedAt: null, resultMessageId: null },
      ] }),
    T("t_money", { title: "How Envie could earn money from restaurants", status: "open", updatedAt: ago(4 * HOUR), anchorMessageId: "m_a5", messageCount: 1 }),
    menus,
  ];
}

function membershipFor(variant: TopicsVariant): Extract<TopicMembership, { supported: true }> {
  const base = { supported: true as const, revision: 1, sessionTopic: null, suggestions: {}, promotions: {} };
  if (isLiveCardVariant(variant)) {
    const m = membershipFor("back");
    return variant === "note" ? { ...m, messages: { ...m.messages, m_ubg: "t_release" } } : m;
  }
  if (variant === "new" || variant === "unsupported") return { ...base, messages: {}, cards: {} };
  if (variant === "two") {
    return { ...base, messages: { m_u1: "t_quote", m_u3: "t_mapbox", m_u4: "t_mapbox" }, cards: { m_a1: "t_quote", m_a4: "t_mapbox" }, promotions: { m_a4: { topicId: "t_mapbox", movedCount: 1 } },
      suggestions: { m_a2: { topicId: "t_quote", userMessageId: "m_u2" } } };
  }
  if (variant === "outcome") return { ...base, messages: { m_u1: "t_menus", m_u2: "t_pricing", m_u3: "t_filters" }, cards: { m_a1: "t_menus", m_a2: "t_pricing" } };
  return { ...base, messages: { m_u1: "t_menus", m_u2: "t_quote", m_u4: "t_release", m_u5: "t_money" }, cards: { m_a1: "t_menus", m_a2: "t_quote", m_a4: "t_release", m_a5: "t_money", m_a6: "t_filters" },
    suggestions: { m_a3: { topicId: "t_quote", userMessageId: "m_u3" } } };
}

// ---------------------------------------------------------------------------
// the box
// ---------------------------------------------------------------------------

export function createDemoTopicsApi(variant: TopicsVariant) {
  const topics = topicsFor(variant);
  const m = membershipFor(variant);
  const undo = new Map<string, { messageId: string; from: string | null }>();
  let revision = 1;
  const supported = variant !== "unsupported";
  const sinceAt = ago(5 * DAY);
  const backLike = variant === "back" || variant === "focus" || variant === "move" || variant === "panel" || isLiveCardVariant(variant);
  const cards = liveCardsFor(variant);

  const thread = (): TopicThread =>
    supported
      ? {
          supported: true,
          revision,
          project: { slug: "envie", name: "Envie" },
          isProjectChat: true,
          liveSessionId: SES_ENVIE,
          topics: topics.map((t) => ({ ...t })),
          olderCount: backLike ? 2 : 0,
          // the live-card moments open at the end of the chat (where the card is), not scrolled up to the divider
          sinceYouWereHere: backLike && !isLiveCardVariant(variant) ? { at: sinceAt, firstMessageId: "m_u2" } : null,
        }
      : { supported: false };

  return {
    topicsThread: () => Promise.resolve(thread()),
    topicsMembership: () => Promise.resolve<TopicMembership>(supported ? { ...m, revision, messages: { ...m.messages } } : { supported: false }),
    topicsList: () =>
      Promise.resolve(
        supported
          ? { supported: true as const, topics: [T("t_old1", { title: "Menu photos", status: "done", doneKind: "done", older: true }), T("t_old2", { title: "Onboarding email copy", status: "done", doneKind: "quiet", older: true })] }
          : { supported: false as const },
      ),
    topicsMove: ({ messageId, toTopicId }: { sessionId: string; messageId: string; toTopicId: string | null }): Promise<TopicMoveResult> => {
      if (toTopicId && !topics.some((t) => t.id === toTopicId)) return Promise.resolve({ ok: false, error: "That topic isn't in this chat any more" });
      const from = m.messages[messageId] ?? null;
      const token = `undo_${undo.size + 1}`;
      undo.set(token, { messageId, from });
      if (toTopicId) m.messages[messageId] = toTopicId;
      else delete m.messages[messageId];
      revision++;
      return Promise.resolve({ ok: true, undoToken: token, fromTopicId: from, toTopicId });
    },
    topicsUndoMove: ({ undoToken }: { undoToken: string }) => {
      const u = undo.get(undoToken);
      if (!u) return Promise.resolve({ ok: false as const, error: "This move can't be undone any more" });
      undo.delete(undoToken);
      if (u.from) m.messages[u.messageId] = u.from;
      else delete m.messages[u.messageId];
      revision++;
      return Promise.resolve({ ok: true as const });
    },
    topicsSeen: () => Promise.resolve({ ok: true as const }),
    // phase 4: the live progress cards (a moment without any answers like an older box: nothing drawn)
    backgroundLiveCards: (): Promise<LiveCardsAnswer> => Promise.resolve(cards ? { supported: true, revision: 1, cards: cards.map((c) => ({ ...c, history: [...c.history] })) } : { supported: false }),
  };
}
