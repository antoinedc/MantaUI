// Test (and demo) builders for the topics wire shapes. One topic with sensible defaults; override what the case is about.

import type { TopicMembership, TopicSummary, TopicThread, TopicWork } from "../../shared/topicsWire";
import type { OpencodeMessage } from "../../shared/types";

export const T0 = Date.UTC(2026, 11, 10, 12, 0, 0);

export const topic = (id: string, over: Partial<TopicSummary> = {}): TopicSummary => ({
  id,
  title: `Topic ${id}`,
  status: "open",
  older: false,
  doneKind: null,
  createdAt: T0 - 86_400_000,
  updatedAt: T0 - 3_600_000,
  doneAt: null,
  createdBy: "manta",
  anchorMessageId: null,
  source: null,
  startedFrom: null,
  waiting: null,
  work: [],
  messageCount: 1,
  outcome: null,
  liveCardIds: [],
  ...over,
});

export const work = (key: string, over: Partial<TopicWork> = {}): TopicWork => ({
  key,
  sessionId: `ses_${key}`,
  title: `Work ${key}`,
  agent: "Dev",
  model: "anthropic/claude-sonnet-4",
  state: "running",
  startedAt: T0 - 600_000,
  endedAt: null,
  resultMessageId: null,
  ...over,
});

export const thread = (topics: TopicSummary[], over: Partial<Extract<TopicThread, { supported: true }>> = {}): Extract<TopicThread, { supported: true }> => ({
  supported: true,
  revision: 1,
  project: { slug: "envie", name: "Envie" },
  isProjectChat: true,
  liveSessionId: "ses_chat",
  topics,
  olderCount: 0,
  sinceYouWereHere: null,
  ...over,
});

export const membership = (over: Partial<Extract<TopicMembership, { supported: true }>> = {}): Extract<TopicMembership, { supported: true }> => ({
  supported: true,
  revision: 1,
  sessionTopic: null,
  messages: {},
  suggestions: {},
  promotions: {},
  cards: {},
  ...over,
});

export const user = (id: string, text = id, at = T0): OpencodeMessage => ({
  info: { id, sessionID: "ses_chat", role: "user", time: { created: at } },
  parts: [{ type: "text", id: `${id}_t`, messageID: id, text }],
});

export const assistant = (id: string, parentID?: string, at = T0): OpencodeMessage => ({
  info: { id, sessionID: "ses_chat", role: "assistant", ...(parentID ? { parentID } : {}), time: { created: at, completed: at + 1000 } },
  parts: [{ type: "text", id: `${id}_t`, messageID: id, text: `answer ${id}` }],
});

export const bgResult = (id: string, jobId = "job1"): OpencodeMessage => ({
  info: { id, sessionID: "ses_chat", role: "assistant", background: true, time: { created: T0, completed: T0 } },
  parts: [{ type: "background-result", id: `${id}_p`, messageID: id, sessionID: "ses_chat", childSessionId: "ses_child", jobId, state: "completed", text: "done" }],
});

export const outcomeMsg = (id: string, topicId: string): OpencodeMessage => ({
  info: { id, sessionID: "ses_chat", role: "assistant", time: { created: T0, completed: T0 } },
  parts: [{ type: "topic-outcome", id: `${id}_p`, messageID: id, sessionID: "ses_chat", topicId }],
});
