// `question_withdraw`: a conversation takes down (or restores) one of its own question cards. A thin registrar over
// POST /api/agent/question-withdraw (src/server/questionWithdrawRoute.mjs): the box proves the calling session from this very call and only lets it
// touch cards it asked, or its tasks asked. V2 only (listed in V2_ONLY in scripts/opencode-v2/plugin-pack.test.mjs).

import { call } from "../lib/server.ts";
import { bool, input, oneOf, str } from "../lib/schema.ts";
import type { ToolContext, ToolDef } from "../lib/types.ts";

export const tools: ToolDef[] = [
  {
    name: "question_withdraw",
    description: [
      "Take down a question card that stopped mattering, so the user no longer sees it. It works on the cards of this conversation, including its tasks' cards, never on a card Manta put up (a merge, a setting).",
      "Use it when the user answered in chat (\"approved, clear those\"), the work is done, the plan changed, or a newer question replaced it. Give id and reason.",
      "Withdrawing is never an answer and never approval. restore: true with the id puts a withdrawn card back (for 7 days), for \"put that question back\".",
    ].join(" "),
    // optional keys LAST: an optional key before a required one is silently dropped by strict tool schemas
    input: input(
      {
        id: str("The question's id (sq_…), as the reply to your question or your handoff listed it."),
        reason: oneOf(["answered_in_chat", "done", "plan_changed", "replaced"], "Why it no longer matters. Required unless restore."),
        note: str("Optional: one short line saying why."),
        replacedBy: str("With reason replaced: the id of the card that replaces it."),
        restore: bool("Put a withdrawn card back instead."),
      },
      ["reason", "note", "replacedBy", "restore"],
    ),
    async execute(args: Record<string, unknown>, context: ToolContext) {
      let res: any;
      try {
        res = await call("POST", "/api/agent/question-withdraw", { ...args, sessionID: context.sessionID, messageID: context.messageID, callID: context.callID });
      } catch (e: any) {
        return `Not done: ${e?.message ?? e}`;
      }
      return res?.ok === true ? res.message : `Not done: ${res?.error ?? "the call was refused"}`;
    },
  },
];
