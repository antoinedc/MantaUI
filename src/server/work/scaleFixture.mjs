// A synthetic request store at about ten times today's size (spec 2026-12-18-work-modes-backend §8 A9.2): 157k item events, 9k items, 50k runs, 10k artifacts, a
// queue of waiting tracker rows. Made with a few set-based statements, so building it takes seconds. Test support only (statusTiming.test.mjs).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "../requests/store.mjs";

export const DAY = 86_400_000;
export const SCALE_ITEMS = 9_000;
export const SCALE_PROJECTS = 37;
export const projectOfIndex = (i) => `proj-${i % SCALE_PROJECTS}`;

export const seq = (count) => `WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM c WHERE n<${count})`;

/**
 * @param {{ now: number, runs?: number, runsInWindow?: number, items?: number, events?: number, artifacts?: number, waiting?: number }} o
 *   `runsInWindow`: how many of the runs ended in the last 7 days (the window the status reads look at).
 */
export function buildScaleStore({ now, runs = 50_000, runsInWindow = 20_000, items = 9_000, events = 157_000, artifacts = 10_000, waiting = 650 }) {
  const dir = mkdtempSync(join(tmpdir(), "manta-scale-"));
  const store = createRequestStore({ path: join(dir, "state.sqlite"), now: () => now });
  const h = store.trackerHandle();
  h.tx(() => {
    // ~15 % open, ~10 % active, the rest done or dropped
    h.run(`${seq(items)} INSERT INTO item(id,project_slug,number,title,why,filer_kind,filer_id,state_category,priority,suggested,dedupe_key,created_at,updated_at)
      SELECT 'itm_'||n, 'proj-'||(n%${SCALE_PROJECTS}), n, 'Item '||n, 'why', 'box', 'launch',
        CASE WHEN n%20<3 THEN 'open' WHEN n%20<5 THEN 'active' WHEN n%20<18 THEN 'done' ELSE 'dropped' END,
        CASE n%5 WHEN 0 THEN 'high' WHEN 1 THEN 'normal' WHEN 2 THEN 'low' ELSE NULL END, '{}', 'k'||n, ${now} - n*60000, ${now} - n*30000 FROM c`);
    h.run(`${seq(events)} INSERT INTO item_event(item_id,kind,actor,data,at)
      SELECT 'itm_'||(n%${items}+1), CASE n%12 WHEN 0 THEN 'shipped' WHEN 1 THEN 'answered' WHEN 2 THEN 'work-started' WHEN 3 THEN 'work-ended' ELSE 'label-added' END, '{}', '{}', ${now} - n*3000 FROM c`);
    // runs: the newest `runsInWindow` ended inside 7 days, the rest are older; the last few are in flight
    h.run(`${seq(runs)} INSERT INTO item_run(job_id,item_id,project_slug,kind,how,title,session_id,status,created_at,started_at,ended_at)
      SELECT 'job_'||n, 'itm_'||(n%${items}+1), 'proj-'||((n%${items}+1)%${SCALE_PROJECTS}), 'task', 'filed', 'Run '||n, 'rses_'||n,
        CASE WHEN n<=10 THEN 'running' WHEN n<=30 THEN 'queued' WHEN n%25=0 THEN 'failed' WHEN n%50=1 THEN 'stopped' ELSE 'done' END,
        ${now} - n*${Math.floor((7 * DAY) / runsInWindow)} - 60000, ${now} - n*${Math.floor((7 * DAY) / runsInWindow)} - 50000,
        CASE WHEN n<=30 THEN NULL ELSE ${now} - n*${Math.floor((7 * DAY) / runsInWindow)} END FROM c`);
    h.run("INSERT INTO label(id,project_slug,name,handlers,next) VALUES ('lab_1','proj-0','L1','[]','[]')");
    // (the rows live on open and active items: those are the ones the reads look at)
    h.run(`${seq(waiting + 1500)} INSERT INTO dispatch(id,item_id,label_id,round,state,handler,job_id,session_id,message_id,completion_message_id,next_at)
      SELECT 'dsp_'||n, 'itm_'||(((n-1)/5)*20+((n-1)%5)+20), 'lab_1', 1, CASE WHEN n<=${waiting} THEN 'waiting' WHEN n<=${waiting + 8} THEN 'launched' ELSE 'ended' END, 'h1', 'djob_'||n, 'ses_'||n, 'm'||n, 'c'||n, ${now} FROM c`);
    h.run(`${seq(Math.floor(waiting * 0.95))} INSERT INTO tracker_wait(dispatch_id,kind,reason,since,last_at) SELECT 'dsp_'||n, CASE WHEN n%20=0 THEN 'other' WHEN n%10=0 THEN 'budget' ELSE 'slots' END, 'because', ${now}, ${now} FROM c`);
    h.run(`${seq(Math.floor(waiting * 0.15))} INSERT INTO tracker_limit(dispatch_id,project_slug,provider,provider_label,resets_at) SELECT 'dsp_'||(n+${Math.floor(waiting * 0.8)}), 'proj-'||(n%${SCALE_PROJECTS}), 'openai', 'Codex', ${now} + 3600000 FROM c`);
    h.run(`${seq(artifacts)} INSERT INTO artifact(id,source_key,version_key,project_slug,kind,source,title,payload,for_user,created_at,seen_at)
      SELECT 'art_'||n, 'sk_'||n, 'vk_'||n, 'proj-'||(n%${SCALE_PROJECTS}), 'file', 'send_file', 'f'||n, '{}', 1, ${now} - n*60000, CASE WHEN n%50=0 THEN NULL ELSE ${now} END FROM c`);
    h.run(`${seq(SCALE_PROJECTS)} INSERT INTO project_mark(project_slug,last_looked_at,updated_at) SELECT 'proj-'||(n-1), ${now} - n*3600000, ${now} FROM c`);
  });
  return { store, handle: h, dir, close() { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

/**
 * What the project feed reads beyond the status fixture, spread over 7 days like the rest (kinds and counts follow the spec's §9 measurements, ten-fold):
 * the event kinds it shows (created, state-set, held, your answers) and requests. `backfillEventProjects` gives the events their project afterwards.
 */
export function addFeedRows(h, { now }) {
  const step = (count) => Math.floor((7 * DAY) / count);
  h.tx(() => {
    h.run(`${seq(5_000)} INSERT INTO item_event(item_id,kind,actor,data,at) SELECT 'itm_'||(n*7%${SCALE_ITEMS}+1), 'created', '{"kind":"box","id":"launch"}', '{}', ${now} - n*${step(5_000)} FROM c`);
    h.run(`${seq(6_000)} INSERT INTO item_event(item_id,kind,actor,data,at) SELECT 'itm_'||(n*11%${SCALE_ITEMS}+1), 'state-set', '{"kind":"you","id":"user"}', CASE n%3 WHEN 0 THEN '{"state":"dropped","reason":"merged into #3"}' ELSE '{"state":"done"}' END, ${now} - n*${step(6_000)} FROM c`);
    h.run(`${seq(1_500)} INSERT INTO item_event(item_id,kind,actor,data,at) SELECT 'itm_'||(n*13%${SCALE_ITEMS}+1), 'held', '{"kind":"system","id":"x"}', CASE n%4 WHEN 0 THEN '{"reason":"stuck","text":"x"}' ELSE '{"reason":"scope","text":"A question?"}' END, ${now} - n*${step(1_500)} FROM c`);
    h.run(`${seq(1_100)} INSERT INTO item_event(item_id,kind,actor,data,at) SELECT 'itm_'||(n*17%${SCALE_ITEMS}+1), 'answered', '{"kind":"you","id":"user"}', '{"by":"you","choice":"Go"}', ${now} - n*${step(1_100)} FROM c`);
    h.run(`${seq(SCALE_PROJECTS)} INSERT INTO enrollment(id,root_session,project_slug,enabled,since_at) SELECT 'enr_'||n, 'ses_root_'||n, 'proj-'||(n-1), 1, 1 FROM c`);
    h.run(`${seq(2_000)} INSERT INTO request(id,enrollment_id,project_slug,revision,record_revision,title,objective,source_span,source_session,created_at,updated_at)
      SELECT 'req_'||n, 'enr_'||(n%${SCALE_PROJECTS}+1), 'proj-'||(n%${SCALE_PROJECTS}), 1, 1, 'Request '||n, 'o', '{}', 'ses_root', ${now} - n*${step(2_000)}, ${now} - n*${step(2_000)} FROM c`);
  });
}
