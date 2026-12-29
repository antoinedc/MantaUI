// The list of asks behind side chats (docs/superpowers/specs/2026-12-27-asks-part-2-build.md): what `asks:list`, `asks:find` and `asks:seen` answer, the
// `asks.changed` event, and the metadata of Manta's and the box's own messages about lines. The box builds these (src/server/asks/read.mjs).
import type { DelegateJobStatus } from "./types.js";

/**
 * Where a line stands, which is also the group it is listed in.
 * `running`: work is going on. `needs`: it waits for the user (with a `question` card, or for an action its `line` says). `stopped`: it
 * didn't finish. `waiting`: open, nothing running, nothing asked of the user.
 * `done`: finished on Manta's word and not seen yet. `earlier`: dropped, or finished and seen. A line the screen showed as `done` stays
 * where it was until the next visit: that is the screen's to keep.
 */
export type AskState = "running" | "needs" | "stopped" | "waiting" | "done" | "earlier";

/** A run of the ask's, shown as one folded step inside the line. */
export interface AskRun {
  id: string;
  /** The task's conversation. Absent when unknown: the step is shown but doesn't open. */
  sessionId?: string;
  /** Plain words: what the step is, then its outcome. */
  line: string;
  state: DelegateJobStatus;
}

/** What opens when the line is pressed. */
export interface AskTarget {
  sessionId: string;
  /** Set for something done on the spot: the message of the main conversation to open at. */
  messageId?: string;
  /** The conversation's folder (the chat view needs it; a working conversation has no window to take it from). */
  cwd: string;
}

export interface AskLine {
  id: string;
  title: string;
  state: AskState;
  /** The user dropped it: it is listed as `earlier`, and says "Dropped" rather than "Done". */
  dropped?: boolean;
  /** The second line: one plain sentence on what is true now. */
  line: string;
  result?: string;
  link?: string;
  /** For a `waiting` line: when what it waits for is due, in ms. */
  until?: number;
  /** When the ask last moved, in ms. Seeing a line doesn't move it. */
  movedAt: number;
  /** The open question that makes the line `needs`. `held`: it is on a work item (`id` is the item's), answered on its card only. */
  question?: { id: string; text: string; held?: true };
  /** The work items of this line with a question that waits for the user (`NeedsYou.itemWaits[].waitId`): its conversation shows their cards. */
  held?: string[];
  /** The user has seen it finished (stored on the box, so every device agrees). */
  seen: boolean;
  open: AskTarget;
  runs: AskRun[];
}

/**
 * An open question card of the project that no line shows: listed with the `needs` lines until it is answered, withdrawn or lapsed.
 */
export interface AskCard {
  /** The card's id. */
  id: string;
  /** The name of the conversation or task that asked. */
  title: string;
  /** The question, as a line shows its own. */
  line: string;
  /** When it was asked, in ms. */
  movedAt: number;
  /**
   * Where it is answered: the conversation that shows the card. `ask`: that conversation is this line's, so the line opens. `agent`: it
   * is this agent's own conversation. No `sessionId`: no conversation can be opened on it, and the project's Overview has the card.
   */
  open: { sessionId?: string; ask?: string; agent?: string };
}

/** A user message that opened a line or joined one: "Following" and "Added to" under Manta's reply to it. */
export interface AskFiled {
  messageId: string;
  ask: string;
  how: "opened" | "added";
}

/** The sentence that says a line is finished, for the main conversation (the last 7 days). */
export interface AskFinish {
  ask: string;
  title: string;
  text: string;
  /** The message it is posted as, and the conversation it belongs in. */
  messageId: string;
  sessionId: string;
  at: number;
}

export type AsksList =
  | { enabled: false }
  | {
      enabled: true;
      /** Newest movement first. */
      asks: AskLine[];
      /** Newest first. Absent on an older box. */
      cards?: AskCard[];
      /** How many runs belong to no ask. They never make a line. */
      untied: number;
      /** For the last 200 messages that opened or joined a line, oldest first. One message can have several. */
      filed: AskFiled[];
      finishes: AskFinish[];
    };

/** What `asks:find` is asked about: a conversation, or a question: a card's id, or the id of the work item it is held on (`AskLine.held`). */
export type AskFindInput = { sessionId: string } | { question: string };

/** The line it belongs to. `asks:find` answers null where side chats are off for that project, or when nothing matches. */
export interface AskFound {
  project: string;
  ask: string;
  /** That line's title, so a link can name it without reading the list. */
  title: string;
  /** For something done on the spot: the message of the main conversation to open at. */
  messageId?: string;
}

/** The `asks.changed` event's payload: read the project's list again. */
export interface AsksChangedHint {
  project: string;
}

/** Invented data in the shape of an `asks:list` answer, one line per state: the desktop's fake data. */
export const EXAMPLE_ASKS_LIST: Extract<AsksList, { enabled: true }> = {
  enabled: true,
  asks: [
    {
      id: "ask_0a1b2c3d4e5f", title: "Blocking berths for repairs", state: "needs", line: "What about berths that are already booked?", movedAt: 1798362000000, seen: false,
      question: { id: "tq_1", text: "What should happen when a berth is already booked on those days?" },
      open: { sessionId: "ses_berths", cwd: "/home/sam/harbor" },
      runs: [{ id: "job_1", line: "Checked by a second pair of eyes: one case isn't clear", state: "done" }],
    },
    {
      id: "ask_1b2c3d4e5f6a", title: "Slow calendar on phones", state: "running", line: "Found the cause, now testing the fix", movedAt: 1798361400000, seen: false,
      open: { sessionId: "ses_calendar", cwd: "/home/sam/harbor" },
      runs: [{ id: "job_2", line: "Trying it on older phones", state: "running" }],
    },
    {
      id: "ask_2c3d4e5f6a7b", title: "Import of last year's bookings", state: "stopped", line: "214 bookings have no email address", movedAt: 1798290000000, seen: false,
      open: { sessionId: "ses_import", cwd: "/home/sam/harbor" }, runs: [],
    },
    {
      id: "ask_3d4e5f6a7b8c", title: "Reviews from past guests", state: "waiting", line: "Waiting for the first guest reviews", movedAt: 1798030000000, seen: false,
      open: { sessionId: "ses_reviews", cwd: "/home/sam/harbor" }, runs: [],
    },
    {
      id: "ask_4e5f6a7b8c9d", title: "New-price email to owners", state: "done", line: "Sent to every owner", result: "The new prices went to every owner.",
      movedAt: 1798280000000, seen: false, open: { sessionId: "ses_main", messageId: "msg_prices", cwd: "/home/sam/harbor" }, runs: [],
    },
    {
      id: "ask_5f6a7b8c9d0e", title: "Shorter sign-up", state: "earlier", line: "Four questions instead of nine", result: "Sign-up now asks four questions.",
      link: "https://harbor.example/signup", movedAt: 1798000000000, seen: true, open: { sessionId: "ses_signup", cwd: "/home/sam/harbor" }, runs: [],
    },
  ],
  finishes: [
    { ask: "ask_4e5f6a7b8c9d", title: "New-price email to owners", text: "The new prices went to every owner.", messageId: "msg_prices_done", sessionId: "ses_main", at: 1798280000000 },
  ],
  untied: 1,
  filed: [
    { messageId: "msg_prices", ask: "ask_4e5f6a7b8c9d", how: "opened" },
    { messageId: "msg_calendar_more", ask: "ask_1b2c3d4e5f6a", how: "added" },
  ],
};

/** The metadata of a user message that was passed from the main conversation into a working one: where it was written. */
export interface AskFromMetadata {
  askFrom: { sessionId: string; messageId: string };
}

/** The metadata of a user message that is not the user's words: Manta's brief or a note of the box's. Drawn folded. */
export interface AskMantaMetadata {
  askManta: { ask: string };
}

/** The metadata of the one finish sentence posted in the main conversation. */
export interface AskDoneMetadata {
  askDone: { ask: string; title: string };
}
