// What a worker's frame must be before the coordinator core may see it, beyond what `decode` and the core check themselves: ids the store
// can keep apart, numbers the views can use, and nothing that would grow the store without measure.
import { decode } from "../../shared/workerProtocol/frames.mjs";
import { formAnswerFromAnswers } from "../../shared/opencodeV2.mjs";

export const MAX_ID = 256;
/** A conversation's open questions are kept in one row, rewritten with each of its frames. */
export const MAX_ASK_BYTES = 64 * 1024;
/** A record's place in its session: the view puts the stays one after the other above it. */
export const MAX_MESSAGE_SEQ = 4294967296;
const ASK_TOO_LARGE = "This question was over 64 KiB and was not shown to anyone. Ask again in a few lines.";

const badId = (v) => typeof v === "string" && (v.length > MAX_ID || v.includes("\u0000") || !v.isWellFormed());
const unsoundIds = (o) => Object.entries(o).find(([k, v]) => /(^id|Id)$/.test(k) && badId(v))?.[0];

function unsound(type, b) {
  const own = unsoundIds(b);
  if (own) return `${own} is not a usable id`;
  if (type === "hello") {
    for (const [list, max] of [["runs", 64], ["convs", 1000], ["ptys", 64]]) {
      if (b[list].length > max) return `too many ${list}`;
      if (b[list].some(unsoundIds)) return `an id in ${list} is not usable`;
    }
  }
  if (type === "conv.part" && !(b.messageSeq < MAX_MESSAGE_SEQ)) return "messageSeq is out of range";
  if (type === "tool.call" && (b.path.length > 8192 || badId(b.callId))) return "bad call";
  return null;
}

/**
 * A question too large to keep. Closing the link would not help: the worker would send it again and be revoked for a question. It is
 * counted like a frame of an unknown type (never stored, never shown) and answered for the agent: a permission is refused, a question
 * gets the sentence as the answer to each of its fields.
 */
function tooLarge(f) {
  const { convId, askId, kind, body } = f.body;
  const fields = Array.isArray(body?.fields) ? body.fields : [];
  const answer = kind === "permission" ? "reject" : { answer: formAnswerFromAnswers(body, fields.map(() => [ASK_TOO_LARGE])) };
  return { frame: { ...f, type: "conv.ask.too-large" }, reply: { convId, askId, answer } };
}

/** → { frame, reply? } for the core (`reply`: a `conv.answer` to send once the frame is in) | { refuse: why } for `core.bad` */
export function guardFrame(text) {
  const r = decode(text);
  if (!r.ok) return { refuse: "not a valid frame" };
  const f = r.frame;
  if (r.unknown) return { frame: f };
  const e = unsound(f.type, f.body);
  if (e) return { refuse: `${f.type}: ${e}` };
  return f.type === "conv.ask" && Buffer.byteLength(JSON.stringify(f.body)) > MAX_ASK_BYTES ? tooLarge(f) : { frame: f };
}
