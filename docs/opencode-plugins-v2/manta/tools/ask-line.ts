// `ask_line`: the list of asks where side chats are on (spec docs/superpowers/specs/2026-12-27-asks-part-2-build.md §2). A thin registrar
// over POST /api/asks/line: the box compares `ops` with the running call, so they are sent exactly as written. No chat shows the call
// (src/server/hiddenAsk.mjs). This text says how the tool is used; WHEN to use it is in the rules of the main and of the working
// conversation (ASK_LINE_RULES, ASK_WORK_RULES, src/server/agents.mjs).
import { call } from "../lib/server.ts";
import { arr, input, obj, oneOf, str } from "../lib/schema.ts";
import type { ToolDef } from "../lib/types.ts";

export const tools: ToolDef[] = [
  {
    name: "ask_line",
    description:
      "Read and change the user's list of asks. No chat shows this call: never mention it to the user. " +
      "1 to 20 operations per call, all applied or none. " +
      "Operations: lines (what each message you are answering opened or joined, with its id, and the open lines; from a line's own conversation also the lines that ended in the last 7 days, with their state); start (ask, brief, now): open the line's own conversation; " +
      "add (ask, messages, context, now): pass the user's messages to it (from a line's own conversation: to another line, or to the main conversation when that line has none); answer (ask, messages): the user's message says to take your recommendation on the ask's open question, the only operation of its call; now (ask, now, title); wait (ask, what, until): the line waits for something, not for an action of the user's (also what they put on hold); needs (ask, what): the exact action only the user can take outside the conversation, never a decision or approval (those go on a question card); wait and needs replace each other, and now, a new message or an end clears them; finish (ask, result, link), done follows how the project delivers per its own instructions (merged, where merging into main is the delivery, without waiting for a release; live, where it must be live), even if the user may still want to try it; drop (ask, reason); " +
      "open (title, project, now, messages) and none (messages): only for a message that wasn't read or whose reading failed, and open or none also for a part `lines` shows as unfiled; " +
      "merge (ask, into, messages) and split (ask, title, messages, words): only when a message of the user's asks for it, named in `messages`. " +
      "Titles are about five everyday words.",
    input: input({
      ops: arr(
        obj(
          {
            op: oneOf(["lines", "start", "add", "answer", "now", "wait", "needs", "finish", "drop", "open", "none", "merge", "split"], "The operation."),
            ask: str("start, add, answer, now, wait, needs, finish, drop, merge, split: the ask's id."),
            brief: str("start (required): what is wanted, why, done when, and what is already decided. It must stand alone."),
            now: str("start, add, now, open: one plain sentence on what is happening, at most 90 characters. Required for now."),
            what: str("wait (required): what it waits for. needs (required): the action only the user can take, never a decision. One plain sentence, at most 90 characters."),
            until: str("wait: the date (2027-01-31) or date and time it is due, at least one hour ahead, when known."),
            title: str("open, split (required), now: the subject in the user's words, at most 60 characters."),
            project: str("open: the project id; required only in your own conversation."),
            messages: arr(str(), "The ids of the user's messages this is about. Required for add, answer, merge and split."),
            context: str("add: what you know that helps; it is marked as yours, not the user's."),
            result: str("finish (required): what the user got, in one plain sentence."),
            link: str("finish: where to see it."),
            reason: str("drop (required): why."),
            into: str("merge (required): the ask that stays."),
            words: str("split: only this part of one message, copied exactly."),
          },
          ["op"],
        ),
        "1 to 20 operations.",
      ),
    }),
    async execute(args, context) {
      return JSON.stringify(await call("POST", "/api/asks/line", { sessionID: context.sessionID, messageID: context.messageID, callID: context.callID, ops: args.ops }));
    },
  },
];
