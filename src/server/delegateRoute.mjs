// /api/delegate/:id[/stop|/send|/extend] — the id matcher and the stop answer, extracted from index.mjs so both are unit-testable.
//
// A job id is 8 hex characters (`genId`) OR `job_<uuid>`: a request-tracked job (every handoff of Manta's lead and every task an agent
// starts from its own conversation) takes the id its durable reservation minted (`mint("job")` in requests/store.mjs). The route used to
// accept the 8-hex form only, so those jobs answered 404 to stop / send / extend and a chat could not end the tasks it had handed off.

const JOB_ID = "[0-9a-f]{8}|job_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const JOB_PATH_RE = new RegExp(`^/api/delegate/(${JOB_ID})(?:/(stop|send|extend))?$`);

/** `{ id, action }` for a job path (`action` undefined for the bare `/api/delegate/:id`), else null. */
export function matchDelegateJobPath(path) {
  const m = JOB_PATH_RE.exec(typeof path === "string" ? path : "");
  return m ? { id: m[1], action: m[2] } : null;
}

/**
 * `POST /api/delegate/:id/stop`: only the session that started the job (or one of its handoff successors) may stop it.
 * `{ status, body }`; every refusal's `error` is the text the AI tool hands back to the model.
 */
export async function delegateStopResponse(engine, id, body) {
  const sessionID = typeof body?.sessionID === "string" ? body.sessionID : "";
  if (!sessionID) return { status: 400, body: { ok: false, error: "sessionID is required: only the session that started a job can stop it" } };
  const result = await engine.stopOwnedJob(id, { sessionID });
  if (!result.ok) return { status: result.status ?? 409, body: { ok: false, error: result.error } };
  return { status: 200, body: { ok: true } };
}
