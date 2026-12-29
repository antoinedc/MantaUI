// What the Architect's tools answer when its task runs on a machine: a stored secret in an agent's files stays here, as it does when
// that agent's own files are sent to a machine (src/coordinator/workers/packs.mjs). Who is asking is `workers.authorizes(req)`.
import { createOffBox } from "./knowledge/offBox.mjs";

export const HOLDS_SECRET = "That agent's files hold something that looks like a secret, so they aren't sent to this machine. End blocked and say that this task has to be started again with onBox: true, or the secret taken out of the agent's files.";

/** `answer` of `agent_read` or `agent_propose`, fit to leave the box. Throws when the secret scanner can't run. */
export async function architectAnswerOffBox(answer, { scanner, read = false }) {
  const offBox = createOffBox({ scanner });
  const { redact } = await offBox.redactor();
  const safe = await offBox.scrub(answer, redact);
  // (never half a file: the Architect would write the gap back into the agent)
  return read && JSON.stringify(safe) !== JSON.stringify(answer) ? { ok: false, error: HOLDS_SECRET } : safe;
}
