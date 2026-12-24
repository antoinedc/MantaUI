// POST /api/agent/question-withdraw — the route behind the `question_withdraw` tool: a conversation takes down (or restores) one of its own
// question cards (taskQuestions.mjs `takeDown` / `putBack`). The box token says "something on this box", not "this chat", so the session is
// accepted only when `messageID` + `callID` name that session's running `question_withdraw` call with exactly this input. A refusal of the store
// is a 200 `{ ok: false, error }`; a call that can't be verified is a 403/503 whose `error` is the text the tool hands back.
import { refuseUnverifiedCall } from "./delegateRoute.mjs";

const FIELDS = ["id", "reason", "note", "replacedBy", "restore"];
const NEVER_APPROVAL = "This is not an answer and not approval of anything: nothing the question proposed may be done because of it.";

export async function questionWithdrawResponse(body, { questions, listMessages }) {
  const sessionID = typeof body?.sessionID === "string" ? body.sessionID : "";
  if (!sessionID) return { status: 400, body: { ok: false, error: "sessionID is required" } };
  const input = { sessionID, messageID: body?.messageID, callID: body?.callID };
  for (const f of FIELDS) if (body?.[f] !== undefined) input[f] = body[f];
  const refused = await refuseUnverifiedCall(listMessages, "question_withdraw", input, { doing: "withdrawing this question", undone: "changed" });
  if (refused) return refused;
  const { id, reason, note, replacedBy, restore } = input;
  const out = restore === true ? await questions.putBack(sessionID, id) : await questions.takeDown(sessionID, id, { reason, note, replacedBy });
  if (!out.ok) return { status: 200, body: { ok: false, error: out.error } };
  const message = restore === true
    ? `Restored: ${id} is waiting for the user again.`
    : `Withdrawn: ${id} has left the user's list. ${NEVER_APPROVAL} To put it back within 7 days, call question_withdraw with this id and restore: true.`;
  return { status: 200, body: { ok: true, message: out.warning ? `${message} ${out.warning}` : message } };
}
