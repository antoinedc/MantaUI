// Who produced an artifact: the producing session → its project, its item, its run and the request it serves.
//
// THE SEAM FOR THE RUN TABLE. Spec §1.6 gives every run an `item_run` row (W1). A run in that table is answered from it; a store or a run without
// one (older records) falls back to what existed before, all by key and all in the request store, never from delegate-jobs.json:
//   attempt (UNIQUE session_id) → operation.job_id        a run started for a request
//   dispatch (session_id)       → item_id, job_id          a run the tracker started
//   item_link(kind='job', ref)  → item                     a run linked to its item (reverse index item_link_ref)
//   item_link(kind='request')   → the request an item serves
//   session_scope → enrollment  → project                  a chat Manta leads
// `item_run_session` answers the first three in one lookup (`fromRunTable`). The request of a run in the table is the one its own attempt served
// when it has an attempt (the most precise), else the first request link of its item.

export const RUN_STATEMENTS = Object.freeze({
  hasRunTable: "SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='item_run'",
  runBySession: "SELECT job_id, item_id, project_slug, agent, agent_name, model FROM item_run WHERE session_id=?",
  branchOfJob: "SELECT branch, directory FROM item_run WHERE job_id=?",
  attemptBySession: "SELECT a.request_id AS request_id, o.job_id AS job_id, r.project_slug AS project FROM attempt a JOIN operation o ON o.id=a.operation_id JOIN request r ON r.id=a.request_id WHERE a.session_id=?",
  dispatchBySession: "SELECT item_id, job_id FROM dispatch WHERE session_id=?",
  itemOfJob: "SELECT i.id AS id, i.number AS number, i.project_slug AS project FROM item_link l JOIN item i ON i.id=l.item_id WHERE l.kind='job' AND l.ref=? LIMIT 1",
  itemById: "SELECT id, number, project_slug AS project FROM item WHERE id=?",
  requestOfItem: "SELECT ref FROM item_link WHERE item_id=? AND kind='request' LIMIT 1",
  enrollmentOfLead: "SELECT enrollment_id FROM session_scope WHERE session_id=?",
  enrollmentOfAttempt: "SELECT r.enrollment_id AS enrollment_id FROM attempt a JOIN request r ON r.id=a.request_id WHERE a.session_id=?",
  receiptsOfEnrollment: "SELECT id, request_id, data FROM request_receipt WHERE enrollment_id=? ORDER BY id LIMIT 200",
  enrolledProject: "SELECT e.project_slug AS project FROM session_scope s JOIN enrollment e ON e.id=s.enrollment_id WHERE s.session_id=?",
});

/**
 * @param {{ handle: { get: Function } }} deps  the request store's `trackerHandle()`
 * @returns {{ producerOf(sessionId: string): null | { project: string|null, itemId: string|null, itemNumber: number|null, jobId: string|null,
 *   requestId: string|null, requestLinked: boolean, agent: string|null, agentName: string|null, model: string|null } }}
 */
export function createRunLookup({ handle }) {
  let runTable = null;
  const hasRunTable = () => (runTable ??= !!handle.get(RUN_STATEMENTS.hasRunTable));

  function fromRunTable(sessionId) {
    const r = handle.get(RUN_STATEMENTS.runBySession, sessionId);
    return r ? { jobId: r.job_id, itemId: r.item_id, project: r.project_slug, agent: r.agent, agentName: r.agent_name, model: r.model } : null;
  }
  function fromToday(sessionId) {
    const a = handle.get(RUN_STATEMENTS.attemptBySession, sessionId);
    if (a) return { jobId: a.job_id, requestId: a.request_id, project: a.project };
    const d = handle.get(RUN_STATEMENTS.dispatchBySession, sessionId);
    return d ? { jobId: d.job_id, itemId: d.item_id } : null;
  }

  return {
    /**
     * The delivery receipts the request store holds for what this session sent or served (`send_file` / `serve_page` while its request was
     * tracked): `{id, requestId, kind: 'file'|'page', label, messageId}`. One bounded read of the session's enrollment (≤ 200 rows, the same
     * bound the store's own reader uses); a session with no enrollment has none.
     */
    receiptsOf(sessionId) {
      if (typeof sessionId !== "string" || !sessionId) return [];
      const enrollment = (handle.get(RUN_STATEMENTS.enrollmentOfLead, sessionId) ?? handle.get(RUN_STATEMENTS.enrollmentOfAttempt, sessionId))?.enrollment_id;
      if (!enrollment) return [];
      const out = [];
      for (const r of handle.all(RUN_STATEMENTS.receiptsOfEnrollment, enrollment)) {
        let d; try { d = JSON.parse(r.data); } catch { continue; }
        if (d?.producer?.sessionId !== sessionId) continue;
        out.push({ id: r.id, requestId: r.request_id ?? null, kind: d.kind, label: d.label ?? null, messageId: d.producer?.messageId ?? null });
      }
      return out;
    },
    /** The branch a run worked on and the folder it started in (what the forge is asked about), from the run table; null when the run has no row or no branch. */
    branchOf(jobId) {
      if (typeof jobId !== "string" || !jobId || !hasRunTable()) return null;
      const r = handle.get(RUN_STATEMENTS.branchOfJob, jobId);
      return r?.branch && r.directory ? { branch: r.branch, directory: r.directory } : null;
    },
    /** `jobId` (optional): the run's own id when the caller has it (a run whose item was linked by job id, with no attempt or dispatch to say so). */
    producerOf(sessionId, { jobId: knownJobId = null } = {}) {
      const named = typeof sessionId === "string" && sessionId;
      if (!named && !knownJobId) return null;
      let run = named && hasRunTable() ? fromRunTable(sessionId) : null;
      // a run in the table: the request its own attempt served is more precise than the item's first request link (read below)
      if (run) run.requestId = handle.get(RUN_STATEMENTS.attemptBySession, sessionId)?.request_id ?? null;
      else run = (named ? fromToday(sessionId) : null) ?? (knownJobId ? { jobId: knownJobId } : null);
      let { jobId = null, itemId = null, requestId = null, project = null, agent = null, agentName = null, model = null } = run ?? {};
      let item = null;
      if (!itemId && jobId) item = handle.get(RUN_STATEMENTS.itemOfJob, jobId);
      else if (itemId) item = handle.get(RUN_STATEMENTS.itemById, itemId);
      if (item) { itemId = item.id; project = item.project ?? project; }
      if (itemId && !requestId) requestId = handle.get(RUN_STATEMENTS.requestOfItem, itemId)?.ref ?? null;
      if (!project && named) project = handle.get(RUN_STATEMENTS.enrolledProject, sessionId)?.project ?? null;
      if (!run && !project) return null;
      return { project, itemId, itemNumber: item?.number ?? null, jobId, requestId, requestLinked: requestId != null, agent, agentName, model };
    },
  };
}
