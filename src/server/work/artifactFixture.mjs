// Test support for the artifact record: a real request store in a throwaway folder, with small helpers that insert the rows a producing
// session would have (an enrollment, a request, an attempt, an item and its links). Not product code.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "../requests/store.mjs";
import { createArtifactBook } from "./artifactBook.mjs";

export function openFixture({ now = () => 1_800_000_000_000, publish = () => {}, setTimer, bodyPath, removeBody, wrapHandle = (h) => h, contextOf, onSeen, onRecorded, researchEntry, researchUsers } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "artifacts-"));
  const store = createRequestStore({ path: join(dir, "state.sqlite") });
  const handle = store.trackerHandle();
  const book = createArtifactBook({ handle: wrapHandle(handle), now, publish, bodyPath, removeBody, ...(setTimer ? { setTimer } : {}), ...(contextOf ? { contextOf } : {}), ...(onSeen ? { onSeen } : {}), ...(onRecorded ? { onRecorded } : {}), ...(researchEntry ? { researchEntry } : {}), ...(researchUsers ? { researchUsers } : {}), warn: () => {} });
  let n = 0;
  const fx = {
    dir, store, handle, book,
    close() { store.close(); rmSync(dir, { recursive: true, force: true }); },
    addItem({ project = "envie", number = ++n, id = `itm_${project}_${number}` } = {}) {
      handle.run("INSERT INTO item (id,project_slug,number,title,why,filer_kind,filer_id,state_category,suggested,dedupe_key,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        id, project, number, `Item ${number}`, "why", "box", "launch", "open", "{}", `k${id}`, 1, 1);
      return id;
    },
    linkJob(itemId, jobId) { handle.run("INSERT INTO item_link(item_id,kind,ref) VALUES (?,'job',?)", itemId, jobId); },
    linkRequest(itemId, requestId) { handle.run("INSERT INTO item_link(item_id,kind,ref) VALUES (?,'request',?)", itemId, requestId); },
    /** enrollment + session_scope for a chat Manta leads */
    enroll({ session, project = "envie" }) {
      const id = `enr_${session}`;
      handle.run("INSERT INTO enrollment(id,root_session,project_slug,enabled,since_at) VALUES (?,?,?,1,1)", id, session, project);
      handle.run("INSERT INTO session_scope(session_id,enrollment_id) VALUES (?,?)", session, id);
      return id;
    },
    /** a request and an attempt whose child session is `session` (a run started for a request) */
    attempt({ session, project = "envie", jobId = `job_${session}`, requestId = `req_${session}` }) {
      const enr = fx.enroll({ session: `lead_${session}`, project });
      const span = JSON.stringify({ userMessageId: "msg_u", start: 0, end: 1, quote: "x" });
      handle.run("INSERT INTO request VALUES (?,?,?,?,?,?,?,?,?,?,?)", requestId, enr, project, 1, 1, "ask", "ask", span, `lead_${session}`, 1, 1);
      handle.run("INSERT INTO operation (id,producer_key,input_hash,producer_kind,enrollment_id,request_id,request_revision,source_span,intent,agent,status,attempt_id,child_session_id,job_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        `op_${session}`, `pk_${session}`, "h", "request", enr, requestId, 1, span, "{}", "dev", "started", `att_${session}`, session, jobId);
      handle.run("INSERT INTO attempt (id,operation_id,request_id,request_revision,session_id,agent,inputs,status,started_at) VALUES (?,?,?,?,?,?,?,?,?)",
        `att_${session}`, `op_${session}`, requestId, 1, session, "dev", "[]", "started", 1);
      return { requestId, jobId };
    },
    /** a tracker dispatch of `itemId` whose run lives in `session` */
    dispatch({ itemId, session, jobId = `job_${session}` }) {
      handle.run("INSERT INTO label (id,project_slug,name,handlers,next) VALUES (?,?,?,?,?)", `lab_${session}`, "envie", `l_${session}`, "[]", "[]");
      handle.run("INSERT INTO dispatch (id,item_id,label_id,round,state,job_id,session_id,message_id,completion_message_id,next_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
        `dsp_${session}`, itemId, `lab_${session}`, 1, "claimed", jobId, session, "m", "m2", 1);
    },
  };
  return fx;
}

/** A recorded-artifact input with sensible defaults; `over` replaces any field. */
let seq = 0;
export function input(over = {}) {
  const k = ++seq;
  return { sourceKey: `file:ses:m${k}:c${k}`, versionKey: `file:envie:f${k}.txt`, project: "envie", kind: "file", source: "send_file", title: `f${k}.txt`, payload: { path: `/x/f${k}.txt` }, forUser: true, ...over };
}
