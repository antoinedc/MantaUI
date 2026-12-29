// Where the feedback on a page goes (spec §4.D, step 1: the whole-page note only). The page says who made it: a task (the run's job), a routine's run (its project's chat) or a
// conversation (Manta's, or the chat the page was made in).
//
//   task     the person's message reaches that task: steered into its turn while it runs, a new round when it has finished (`deliverToTask`, the way an answer does).
//   project  a routine's page: the project's chat. The app sends it there itself, with the composer's own send (steer while a turn runs).
//   chat     a page made in a conversation: that conversation, the same way.
// `artifacts:feedback-target` says which; `artifacts:send-feedback` does the first. Nothing here composes the words: the app frames them (title, version, id) and sends them as they are.
import { randomBytes } from "node:crypto";
import { ArtifactError } from "./artifactBook.mjs";
import { FEEDBACK_MAX_CHARS } from "../../shared/pageChanges.mjs";

const MESSAGE_ID = /^msg_[0-9a-f]{32}$/;
export { FEEDBACK_MAX_CHARS };

/**
 * @param {{ book: { rowOf: (id: string) => object }, delegate: { getJob: (id: string) => Promise<object|null>, rootJobOf: (job: object) => string,
 *   deliverToTask: (root: string, text: string, o: { messageID: string }) => Promise<{ delivery?: string, error?: string }> } | null }} deps
 */
export function createPageFeedback({ book, delegate }) {
  async function target({ id } = {}) {
    const row = book.rowOf(id);
    if (row.kind !== "page") throw new ArtifactError("invalid_input", "Only a page takes feedback.", 400);
    const who = { agent: row.agent ?? null, agentName: row.agentName ?? null, number: row.number ?? null, project: row.project };
    if (row.jobId) {
      if (!delegate) throw new ArtifactError("unavailable", "Sending to a task isn’t available on this box.", 503);
      const job = await delegate.getJob(row.jobId);
      if (!job) throw new ArtifactError("not_found", "The task that made this page is gone, so there is nowhere to send this.", 409);
      if (job.routine) return { to: "project", ...who };
      return { to: "task", running: job.status === "running", ...who };
    }
    if (row.sessionId) return { to: "chat", sessionId: row.sessionId, ...who };
    throw new ArtifactError("not_found", "This page doesn’t say who made it, so there is nowhere to send this.", 409);
  }

  async function send({ id, text, messageId } = {}) {
    if (typeof text !== "string" || !text.trim()) throw new ArtifactError("invalid_input", "Write something to send.", 400);
    if (text.length > FEEDBACK_MAX_CHARS) throw new ArtifactError("invalid_input", `The message is too long (at most ${FEEDBACK_MAX_CHARS} characters).`, 400);
    if (messageId != null && !(typeof messageId === "string" && MESSAGE_ID.test(messageId))) throw new ArtifactError("invalid_input", "Invalid message id.", 400);
    const to = await target({ id });
    if (to.to !== "task") throw new ArtifactError("invalid_input", "This page’s feedback goes to a conversation, not a task.", 400);
    const row = book.rowOf(id);
    const job = await delegate.getJob(row.jobId);
    if (!job) throw new ArtifactError("not_found", "The task that made this page is gone, so there is nowhere to send this.", 409);
    const out = await delegate.deliverToTask(delegate.rootJobOf(job), text, { messageID: messageId ?? `msg_${randomBytes(16).toString("hex")}` });
    if (out?.error) throw new ArtifactError("unavailable", out.error, 409);
    return { ok: true, delivery: out.delivery, agent: to.agent, agentName: to.agentName, number: to.number };
  }
  return { feedbackTarget: target, sendFeedback: send };
}
