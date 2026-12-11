// What the chat panel hands the transcript so it can draw topics. ONE memoized object (or undefined: a box without topics, or a chat that
// is not a project chat — the transcript then draws exactly as before). The transcript filters Virtuoso's DATA with `focusIds` /
// `hiddenIds` and draws the extras OUTSIDE the memoized MessageRow; no memoized row ever receives a new prop because of topics.

import type { ReactNode } from "react";
import type { OpencodePart } from "../../shared/types";
import type { TopicExtra } from "./focus";

export type TopicsTranscript = {
  sessionId: string;
  /** While a topic is selected: the ids of the messages shown. null = the whole chat. */
  focusIds: ReadonlySet<string> | null;
  /** Whole chat only: messages drawn inside a topic card instead of as rows (a background result of a topic's work). */
  hiddenIds: ReadonlySet<string>;
  /** What hangs under an assistant reply, by the message id it hangs under (the topic card, "This became a topic", "Looks related to"). */
  extras: ReadonlyMap<string, ReadonlyArray<TopicExtra>>;
  /** The background-result parts of the chat by message id (a card embeds its work's result). */
  resultParts: ReadonlyMap<string, OpencodePart>;
  /** Cards embed their results (whole chat) or not (focus: the result is a row). */
  embedResults: boolean;
  /** User messages get the ⋯ → "Move to topic…". */
  canMove: boolean;
  /** The "Since you were here · when" divider goes before this message (whole chat only). */
  since: { messageId: string; label: string } | null;
  /** The chat scrolls to the divider once when this token changes (once per open). null = nothing to do. */
  scrollToSinceToken: string | null;
  /** An empty project chat: the first-use page ("Tell Manta what you need in {project}") replaces the Welcome line. null = the Welcome line. */
  firstUse: { projectName: string } | null;
  /** The focus line, the "Earlier, in …" fold and (when its reply is not shown) the topic card — at the top of a focused topic. */
  header: ReactNode;
};
