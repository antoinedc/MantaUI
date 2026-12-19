// Test support for the project feed: a real request store in a throwaway folder (artifactFixture) with helpers that insert the rows the box's writers would
// have made — items, runs, events, requests, waiting launches — at chosen times. Not product code.
import { openFixture } from "./artifactFixture.mjs";
import { createWorkFeed } from "./feed.mjs";

export const T = 1_800_000_000_000;
export const MIN = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
export const P = "envie";

/** A version that moves on any committed write (test support: a stand-in for W3's per-project hook, which writers name by hand). */
export const storeVersion = (handle) => () => Number(handle.get("SELECT total_changes() AS n").n);

/** `fx` = the artifact fixture; `feed(over)` builds the feed on it with the clock `fx.clock.now`. */
export function feedFixture({ now = T } = {}) {
  const clock = { now };
  const fx = openFixture({ now: () => clock.now });
  const h = fx.handle;
  let n = 0;
  const w = {
    fx, h, clock,
    close: () => fx.close(),
    /** counts the statements a feed read runs on the store (the version probe is not counted) */
    queries: [],
    counted() {
      const note = (sql) => { if (!/total_changes/.test(sql)) w.queries.push(sql); };
      return { get: (sql, ...a) => { note(sql); return h.get(sql, ...a); }, all: (sql, ...a) => { note(sql); return h.all(sql, ...a); }, run: (...a) => h.run(...a), tx: (fn) => h.tx(fn) };
    },
    feed(over = {}) {
      return createWorkFeed({ handle: w.counted(), versionOf: storeVersion(h), now: () => clock.now, artifacts: fx.book, ...over });
    },
    item({ project = P, number = ++n, title = `Task ${number}`, state = "open", priority = null, held = null, notBefore = null, id = `itm_${project}_${number}` } = {}) {
      h.run("INSERT INTO item (id,project_slug,number,title,why,filer_kind,filer_id,state_category,priority,suggested,held,not_before,dedupe_key,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        id, project, number, title, "why", "box", "launch", state, priority, "{}", held ? JSON.stringify(held) : null, notBefore, `k:${id}`, clock.now, clock.now);
      return { id, number, title };
    },
    run({ job, item = null, project = P, kind = "task", status = "running", agent = "dev", agentName = "Dev", model = null, title = "A run", session = undefined,
      createdAt = clock.now, startedAt = undefined, endedAt = null, endReason = null, autoRouted = null } = {}) {
      const id = job ?? `job_${++n}`;
      const started = startedAt === undefined ? (status === "queued" ? null : createdAt) : startedAt;
      h.run("INSERT INTO item_run(job_id,item_id,project_slug,kind,how,agent,agent_name,model,title,session_id,status,created_at,started_at,ended_at,end_reason,auto_routed) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        id, item, project, kind, "filed", agent, agentName, model, title, session === undefined ? `ses_${id}` : session, status, createdAt, started, endedAt, endReason, autoRouted);
      return id;
    },
    event({ item, kind, at = clock.now, actor = { kind: "system", id: "x" }, data = {} }) {
      h.run("INSERT INTO item_event(item_id,kind,actor,cause_seq,data,at,project_slug) VALUES (?,?,?,NULL,?,?,(SELECT project_slug FROM item WHERE id=?))", item, kind, JSON.stringify(actor), JSON.stringify(data), at, item);
    },
    request({ id = `req_${++n}`, project = P, title = "A request", at = clock.now, session = "ses_lead", messageId = "msg_u" } = {}) {
      const enr = `enr_${id}`;
      h.run("INSERT INTO enrollment(id,root_session,project_slug,enabled,since_at) VALUES (?,?,?,1,1)", enr, `${session}_${id}`, project);
      h.run("INSERT INTO request VALUES (?,?,?,?,?,?,?,?,?,?,?)", id, enr, project, 1, 1, title, title, JSON.stringify({ userMessageId: messageId, start: 0, end: 1, quote: "x" }), session, at, at);
      return id;
    },
    label(name = "L1") {
      const id = `lab_${name}`;
      if (!h.get("SELECT 1 AS x FROM label WHERE id=?", id)) h.run("INSERT INTO label (id,project_slug,name,handlers,next) VALUES (?,?,?,?,?)", id, P, name, "[]", "[]");
      return id;
    },
    openLabel(itemId, name = "L1", at = clock.now) { h.run("INSERT INTO item_label(item_id,label_id,round,added_at) VALUES (?,?,1,?)", itemId, w.label(name), at); },
    /** a waiting launch of an item; `wait` = a tracker_wait kind; `limit` = a plan limit {provider, label, resetsAt} */
    waiting({ item, handler = "dev", nextAt = clock.now, wait = null, limit = null }) {
      const id = `dsp_${++n}`;
      h.run("INSERT INTO dispatch (id,item_id,label_id,round,state,handler,job_id,session_id,message_id,completion_message_id,next_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)", id, item, w.label(`W${n}`), 1, "waiting", handler, `job_${id}`, `ses_${id}`, "m", "m2", nextAt);
      if (wait) h.run("INSERT INTO tracker_wait(dispatch_id,kind,reason,since,last_at) VALUES (?,?,?,?,?)", id, wait, "r", clock.now, clock.now);
      if (limit) h.run("INSERT INTO tracker_limit(dispatch_id,project_slug,provider,provider_label,resets_at) VALUES (?,?,?,?,?)", id, P, limit.provider, limit.label, limit.resetsAt);
      return id;
    },
  };
  return w;
}
