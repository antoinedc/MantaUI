// Consolidated work, phase 3c (docs/specs/consolidated-work/spec.md §4): Manta's four topic tools. Thin registrars over
// POST /api/topics/lead/<op> (src/server/topics/leadRoutes.mjs). The box proves each call is the lead's own live call in a project's
// chat, checks every id against that chat, and answers a refusal as a sentence the model can act on — never as an error.
// Topics are retired: `topic_start` starts nothing and says so (it calls no route); the other three still work on existing topics.
// V2 only: there is no V1 twin (listed in V2_ONLY in scripts/opencode-v2/plugin-pack.test.mjs).

import { call } from "../lib/server.ts";
import { input, oneOf, str } from "../lib/schema.ts";
import type { ToolContext, ToolDef } from "../lib/types.ts";

/** What the retired `topic_start` answers: the same sentence as the box's own refusal (`TOPICS_RETIRED_START` in src/server/topics/lead.mjs). */
const RETIRED = "Topics are retired; nothing was started.";
const TITLE = "A short title in plain words, at most 80 characters: no quotation marks, no full stop at the end.";

async function post(op: string, context: ToolContext, args: Record<string, unknown>): Promise<any> {
  return call("POST", `/api/topics/lead/${op}`, { sessionID: context.sessionID, messageID: context.messageID, callID: context.callID, ...args });
}

/** The box's refusal as one sentence, or `null` when the call went through. */
const refusal = (res: any): string | null => (res?.ok === true ? null : String(res?.error ?? "the box refused the call"));

export const tools: ToolDef[] = [
  {
    name: "topic_start",
    // Retired: topics are no longer created. The tool stays registered so an old habit (or an old brief in a long chat's history) gets this answer, not an unknown-tool error.
    description: "Retired: topics are no longer created, so this starts nothing and its answer says so. Don't call it; answer in plain chat.",
    // every field optional and ignored: a call with any arguments (or none) gets the answer, never a schema error
    input: input({ title: str("Ignored."), earlierMessages: { type: "integer", description: "Ignored." } }, ["title", "earlierMessages"]),
    // makes no call to the box: nothing can start a topic, and the sentence is the same on every box (the box's own `start` route says the same to an older copy of this tool)
    async execute() {
      return RETIRED;
    },
  },
  {
    name: "topic_suggest",
    description:
      "The message you are answering is about a topic that already exists: answer it in plain chat and call this with that topic's id. The founder sees 'Looks related to … · Move it there' under your reply and can move the message. Nothing moves by itself.",
    input: input({ topicId: str("The id of the existing topic, from the topic note in your instructions.") }),
    async execute(args, context) {
      let res: any;
      try {
        res = await post("suggest", context, { topicId: args.topicId });
      } catch (e: any) {
        return `Not suggested: ${e?.message ?? e}`;
      }
      const no = refusal(res);
      return no ? `Not suggested: ${no}` : "Suggested: the founder will see it under your reply.";
    },
  },
  {
    name: "topic_done",
    description: [
      "Close a topic with its outcome. Use it when its work has ended (a background result arrived), nothing is running or queued, nothing waits on the founder and you judge the ask answered; when a brainstorm reached a decision; or when the founder says it is done or dropped (kind `stopped`). Never ask the founder to confirm first.",
      "The conclusion is shown on the outcome card: what was asked and what came of it, a few plain sentences, at most 600 characters.",
      "The box refuses while work runs, is queued or a question waits, and says which; relay it, don't retry unchanged. A failure you can't continue from is a question to the founder, not Done.",
    ].join(" "),
    input: input({
      topicId: str("The id of the topic, from the topic note in your instructions."),
      conclusion: str("What was asked and what came of it, at most 600 characters."),
      kind: oneOf(["done", "stopped"], '"done": the work is finished. "stopped": the founder dropped it.'),
    }),
    async execute(args, context) {
      let res: any;
      try {
        res = await post("done", context, { topicId: args.topicId, conclusion: args.conclusion, kind: args.kind });
      } catch (e: any) {
        return `Not closed: ${e?.message ?? e}`;
      }
      const no = refusal(res);
      return no ? `Not closed: ${no}` : "Closed: the outcome card is in the chat.";
    },
  },
  {
    name: "topic_title",
    description: "Rename a topic whose subject has moved. Use it sparingly; a title is plain words.",
    input: input({ topicId: str("The id of the topic."), title: str(TITLE) }),
    async execute(args, context) {
      let res: any;
      try {
        res = await post("title", context, { topicId: args.topicId, title: args.title });
      } catch (e: any) {
        return `Not renamed: ${e?.message ?? e}`;
      }
      const no = refusal(res);
      return no ? `Not renamed: ${no}` : "Renamed.";
    },
  },
];
