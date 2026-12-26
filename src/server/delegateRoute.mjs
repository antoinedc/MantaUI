// /api/delegate/:id[/stop|/send|/extend] — the id matcher and the stop answer, extracted from index.mjs so both are unit-testable.
//
// A job id is 8 hex characters (`genId`) OR `job_<uuid>`: a request-tracked job (every handoff of Manta's lead and every task an agent
// starts from its own conversation) takes the id its durable reservation minted (`mint("job")` in requests/store.mjs). The route used to
// accept the 8-hex form only, so those jobs answered 404 to stop / send / extend and a chat could not end the tasks it had handed off.
// A routine's run is `job_<32 hex>` (routines.mjs).

import { verifyRequestCall } from "./requests/delivery.mjs";
import { RequestError } from "./requests/errors.mjs";
import { displayTitle } from "./jobTitle.mjs";

const JOB_ID = "[0-9a-f]{8}|job_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|job_[0-9a-f]{32}";
const JOB_PATH_RE = new RegExp(`^/api/delegate/(${JOB_ID})(?:/(stop|send|extend))?$`);

/** `{ id, action }` for a job path (`action` undefined for the bare `/api/delegate/:id`), else null. */
export function matchDelegateJobPath(path) {
  const m = JOB_PATH_RE.exec(typeof path === "string" ? path : "");
  return m ? { id: m[1], action: m[2] } : null;
}

/** The refusal (`{ status, body }`) for a call that is not the running `tool` call of its session with this input, or null when it is. */
export async function refuseUnverifiedCall(listMessages, tool, input, { doing, undone }) {
  try {
    await verifyRequestCall(listMessages, tool, input);
    return null;
  } catch (e) {
    if (e instanceof RequestError) return { status: e.status ?? 403, body: { ok: false, error: `Couldn't verify which session is ${doing}: ${e.message}` } };
    console.warn(`[delegate] couldn't read the calling chat to verify ${tool}:`, e?.message ?? e);
    return { status: 503, body: { ok: false, error: `Couldn't verify which session is ${doing}; nothing was ${undone}. Try again` } };
  }
}

/**
 * `POST /api/delegate/:id/stop`: only the session that started the job (or one of its handoff successors) may stop it, and the box
 * establishes WHICH session is calling before it believes the body: the box token says "something on this box", not "this chat". The body's
 * `sessionID` is accepted only when `messageID` + `callID` name the running `delegate_stop` tool call in that session's own transcript with
 * exactly this job id as its input (`verifyRequestCall`, the check every launching tool uses; it never consumes the call, so a retry of the
 * same call is harmless). Ownership of the job is then judged by the engine against that verified session.
 * `{ status, body }`; every refusal's `error` is the text the AI tool hands back to the model.
 * @param {{ listMessages: (sessionID: string, opts?: object) => Promise<any[]> }} deps
 */
export async function delegateStopResponse(engine, id, body, { listMessages }) {
  const sessionID = typeof body?.sessionID === "string" ? body.sessionID : "";
  if (!sessionID) return { status: 400, body: { ok: false, error: "sessionID is required: only the session that started a job can stop it" } };
  const refused = await refuseUnverifiedCall(listMessages, "delegate_stop", { sessionID, messageID: body?.messageID, callID: body?.callID, id }, { doing: "stopping this job", undone: "stopped" });
  if (refused) return refused;
  const result = await engine.stopOwnedJob(id, { sessionID });
  if (!result.ok) return { status: result.status ?? 409, body: { ok: false, error: result.error } };
  // a task that was still waiting for a slot never started: it is taken away and no result is posted
  return { status: 200, body: { ok: true, ...(result.queued ? { queued: true } : {}) } };
}

/**
 * `POST /api/delegate/:id/send` for a job that is RUNNING: the message steers it (`engine.steerOwnedJob`). `null` when the job isn't running when the request arrives: the
 * caller goes on to the follow-up round of a finished job, which answers every other state. Like a stop, a steer changes what a task does, so the
 * calling chat is established from its own running `delegate_send` call (same input as the tool was given), not from the body's say-so.
 * `{ status, body }`; every refusal's `error` is the text the AI tool hands back to the model.
 */
export async function delegateSteerResponse(engine, id, body, { listMessages }) {
  const sessionID = typeof body?.sessionID === "string" ? body.sessionID : "";
  const job = sessionID ? await engine.getJob(id) : null;
  if (!job || job.status !== "running") return null;
  const refused = await refuseUnverifiedCall(listMessages, "delegate_send", { ...body, sessionID, id }, { doing: "sending to this job", undone: "sent" });
  if (refused) return refused;
  const result = await engine.steerOwnedJob(id, { sessionID, prompt: body?.prompt, now: body?.now });
  // it ended while the call was verified: this is a steer, never a follow-up round, so the chat is told and nothing is started
  if (result.notRunning) return { status: 409, body: { ok: false, error: "that job just finished, so it can't take a message — its result is coming back, or send it another round once it has" } };
  if (!result.ok) return { status: result.status ?? 409, body: { ok: false, error: result.error } };
  return { status: 200, body: { ok: true, steered: true, ...(result.askNote ? { askNote: result.askNote } : {}) } };
}

/** `GET /api/delegate?sessionID=`: the session's jobs, each with `title` = the plain-language title (never the slug in `name`). */
export async function delegateListResponse(engine, sessionID) {
  const jobs = (await engine.listJobs({ sessionID })).map((j) => ({ ...j, title: displayTitle(j) }));
  return { status: 200, body: { jobs } };
}
