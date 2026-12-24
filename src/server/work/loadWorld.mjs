// The whole work-modes backend over the ten-fold store (spec 2026-12-18-work-modes-backend §8 A9.2, build step W7): every read channel and every writer composed
// the way index.mjs composes them (the per-project version hook, the status reads, the feed, the artifact book and recorder, the run binder on the tracker engine's
// seam, the context-text read), on one real request store at about ten times today's size. Test support for `loadGate.test.mjs` only.
//
// What is stubbed is only what is outside the request store: the registry's project list, the Needs-you counts, opencode (the producing message), the clock.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTrackerEngine } from "../tracker/engine.mjs";
import { createArtifactBook } from "./artifactBook.mjs";
import { createArtifactRecorder } from "./artifactRecorder.mjs";
import { buildArtifactHandlers } from "./artifactRpc.mjs";
import { createContextText } from "./contextText.mjs";
import { createWorkFeed } from "./feed.mjs";
import { buildFeedHandlers } from "./feedRpc.mjs";
import { createMarkReader, createStatusBlock } from "./feedWiring.mjs";
import { createRunLookup } from "./runLookup.mjs";
import { createRunBinder } from "./runItem.mjs";
import { backfillEventProjects } from "./schema.mjs";
import { addFeedRows, buildScaleStore, projectOfIndex, SCALE_ITEMS, SCALE_PROJECTS } from "./scaleFixture.mjs";
import { createOverview } from "./overview.mjs";
import { createStatusReads } from "./statusReads.mjs";
import { buildWorkStatusHandlers } from "./statusRpc.mjs";
import { createWorkVersions } from "./versions.mjs";

/** The artifact id of fixture row `n` (the book only accepts `art_` + a 36-character uuid). */
export const artifactId = (n) => `art_${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
const CONTEXT_EVERY = 5; // one artifact in five has a context row (written, or the agent's own words)
const SETUP = { labels: [{ name: "L1", handlers: ["h1"], next: [], oneAtATime: false }], rules: [] };

const NEEDS = { "proj-3": 2, "proj-11": 1 }; // a few projects with something waiting for the person (the box's real figure is 13 open asks)

/**
 * @param {{ now: number, runsInWindow?: number, chased?: number }} o
 *   `chased`: the share of the watched items (those with a chase deadline) the chaser took in the last 48 hours. The live store has 48 % of them in that window.
 * @returns the world: `handlers` (the `/rpc` channel functions by name), `writers`, `book`, `versions`, `hints` (what the bus was told), `projects`, `close()`.
 */
export function buildLoadWorld({ now, runsInWindow, chased = 0.5 }) {
  const fx = buildScaleStore({ now, runsInWindow });
  const h = fx.handle;
  addFeedRows(h, { now });
  backfillEventProjects(h, { now }); // (what the box does at boot for events written without their project: the fixture's rows)

  // artifacts: every kind, an item each, valid ids, bodies and a real file for the ones a panel opens
  const bodyDir = join(fx.dir, "bodies");
  mkdirSync(bodyDir, { recursive: true });
  const sentFile = join(fx.dir, "sent.txt");
  writeFileSync(sentFile, "a file an agent sent\n");
  h.run(`UPDATE artifact SET id='art_'||printf('%08x', rowid)||'-0000-4000-8000-000000000000',
    kind=CASE rowid%4 WHEN 0 THEN 'text' WHEN 1 THEN 'link' WHEN 2 THEN 'file' ELSE 'report' END,
    item_id='itm_'||CASE WHEN rowid<=${SCALE_ITEMS} THEN rowid ELSE rowid-1110 END, -- (the same project as the artifact: 1110 = 30 × 37 projects)
    payload=CASE rowid%4 WHEN 1 THEN '{"url":"https://box.example/pages/p","subdomain":"p"}' WHEN 2 THEN '{"path":${JSON.stringify(sentFile)},"name":"sent.txt","mime":"text/plain"}' ELSE '{}' END`);
  h.run("UPDATE artifact SET seen_at=NULL WHERE rowid%10=0"); // (a tenth of them are Ready: more than the box has today, so the writers have rows to mark)
  for (let n = 4; n <= 400; n += 4) writeFileSync(join(bodyDir, `${artifactId(n)}.md`), `# Note ${n}\n${"A paragraph an agent wrote for a person to read. ".repeat(40)}\n`); // (text: rowid%4 = 0)
  for (let n = 3; n <= 399; n += 4) writeFileSync(join(bodyDir, `${artifactId(n)}.md`), `Report ${n}\n${"Findings and what they mean. ".repeat(200)}\n`); // (report: rowid%4 = 3)
  h.run(`INSERT INTO context_text(key,kind,state,text,sources,from_seq,attempts,next_at,written_at,item_id)
    SELECT 'a:'||id, 'artifact', CASE WHEN rowid%10=0 THEN 'written' ELSE 'fallback' END,
      CASE WHEN rowid%10=0 THEN '{"what":"A report","why":"You asked for it","request":{"quote":"Please look at it","messageRef":"m"},"whatToDo":"Read it"}' ELSE '{"agentOwn":"Here it is."}' END,
      '[{"kind":"artifact","ref":"x","at":1}]', 1, 0, ${now}, CASE WHEN rowid%10=0 THEN ${now} END, item_id FROM artifact WHERE rowid%${CONTEXT_EVERY}=0`);

  // every item the tracker watches has a chase deadline (an active item, an open one nobody has sorted yet): the fixture has none, and the tracker re-reads those rows after each write
  h.run(`UPDATE item SET deadline_at=${now} + 86400000 WHERE state_category='active' OR (state_category='open' AND priority IS NULL)`);

  // ...and a share of them were chased lately (each at some hour of the last 48): the tracker's next-wake read has to take those one by one or in one statement, and the live store has half of its watched items there
  const every = Math.max(1, Math.round(1 / chased));
  h.run(`INSERT INTO item_event(item_id,kind,actor,data,at) SELECT id, 'chased', '{"kind":"chaser","id":"x"}', '{}', ${now} - (1 + rowid%47)*3600000 FROM item WHERE deadline_at IS NOT NULL AND rowid%${every}=0`);
  const watched = Number(h.get("SELECT COUNT(*) AS n FROM item WHERE deadline_at IS NOT NULL").n);
  const chasedItems = Number(h.get("SELECT COUNT(DISTINCT item_id) AS n FROM item_event WHERE kind='chased' AND at>?", now - 48 * 3_600_000).n);

  // the box's pieces, composed as index.mjs does
  const hints = [];
  const publish = (evt) => hints.push(evt);
  const versions = createWorkVersions({ publish, now: () => now });
  const projects = Array.from({ length: SCALE_PROJECTS }, (_, i) => ({ slug: projectOfIndex(i), name: `Project ${i}` }));
  const engine = createTrackerEngine({
    requestStore: fx.store, setup: async () => SETUP, capabilities: async () => [{ slug: "h1", duties: ["handle L1"] }], now: () => now, autoKick: false,
    ensureTrackerSession: async (project, existing) => existing ?? `ses_tracker_${project}`, launch: async () => ({ ok: true }),
    setTimer: () => ({ unref() {} }), clearTimer: () => {}, log: { warn: () => {} },
    onChange: (info) => { if (info?.unknown) versions.touch([]); else if (info?.projects?.length) versions.touch(info.projects); },
  });
  const book = createArtifactBook({ handle: h, now: () => now, publish, projectName: (s) => s, bodyPath: (id) => join(bodyDir, `${id}.md`), onChange: (p) => versions.touch([p]), warn: () => {} });
  const runs = createRunLookup({ handle: h });
  const recorder = createArtifactRecorder({ book, runs, projectOfSession: async () => null, turnOf: async () => ({ byPerson: true, agent: "agent-dev", model: "anthropic/claude" }), now: () => now, warn: () => {} });
  const binder = createRunBinder({ seam: engine.workSeam, now: () => now, log: { warn: () => {} } });
  const needsStamp = { n: 1 };
  const reads = createStatusReads({
    handle: h, versions, now: () => now,
    needs: { get: async () => ({ stamp: needsStamp.n, counts: { byProject: NEEDS, total: 3 } }) },
    readyCounts: () => book.readyCounts(), projects: async () => projects,
  });
  const feed = createWorkFeed({
    handle: h, versionOf: (p) => versions.of(p), now: () => now, artifacts: book, lastLooked: createMarkReader(h), statusBlock: createStatusBlock(reads),
    liveLine: () => null, scheduled: async () => [], agentModels: async () => ({ dev: "anthropic/claude" }),
  });
  const context = createContextText({ handle: h, ask: async () => ({ ok: false }), gather: async () => null, scanner: { snapshot: () => ({}), redact: async (text) => ({ text }) }, now: () => now, warn: () => {} });

  const noWarn = { warn: () => {} };
  const handlers = {
    ...buildWorkStatusHandlers({ reads, handle: h, versions, projects: async () => projects, now: () => now, overview: createOverview({ reads, readNeeds: async () => ({}), readReady: () => book.ready().rows, now: () => now }) }, noWarn),
    ...buildFeedHandlers(feed, noWarn),
    ...buildArtifactHandlers(book, noWarn),
    // (no /rpc channel for it yet: the panel's read is the engine's `read`, which is what a channel would call)
    "needs:context": async ({ key }) => context.read(key),
  };

  // ---- the writers, each as one call the way the box makes it ----
  let seq = 0;
  const bound = []; // the jobs bind made, so `end` has runs to end
  const projectOfItemNumber = (n) => projectOfIndex(n);
  const writers = {
    /** A run starts: a third name an item (R1), a third continue an earlier run (R2), a third file a new item from their title (R4). */
    async bind(i) {
      seq += 1;
      const project = projectOfIndex(i);
      const job = { id: `job_load_${seq}`, origin: "delegate", completionOwner: "manta", status: "running", engine: "v2", agent: "agent-dev", agentName: "Dev", titleSource: "given", name: "load",
        title: `Load run ${seq}`, projectKey: project, childSessionID: `ses_load_${seq}`, launch: { model: { providerID: "anthropic", modelID: "claude" } }, createdAt: now, startedAt: now };
      let ctx = {};
      if (i % 3 === 0) { // an open or active item of the project (items n with n%20<5 are)
        let n = (i * 40 + 1) % 8_000;
        while (n % SCALE_PROJECTS !== i % SCALE_PROJECTS || n % 20 >= 5 || n === 0) n += 1;
        ctx = { named: { item: `#${n}` } };
        job.projectKey = projectOfItemNumber(n);
      } else if (i % 3 === 1) {
        const earlier = 31 + (i * 7) % 40_000; // a run that ended earlier and has its item
        const itemN = earlier % SCALE_ITEMS + 1;
        job.continues = `job_${earlier}`;
        job.projectKey = projectOfItemNumber(itemN);
      }
      const out = await binder.bindRun(job, ctx);
      if (!out.item) throw new Error(`bind skipped a run: ${out.skip}`);
      bound.push(job);
      return out;
    },
    /** The oldest run bind made ends. */
    async end() {
      const job = bound.shift();
      if (!job) throw new Error("no run to end");
      return binder.runEnded({ ...job, status: "done", finishedAt: now, endHead: "b".repeat(40), baseSha: "a".repeat(40) });
    },
    /** `send_file` finished: the recorder places the producing session (a run in the table) and records the artifact; a third replace an earlier version. */
    async artifact(i) {
      seq += 1;
      // a third are new versions of a file an item already has (the same item and name: the older one is superseded), the rest are new files
      const again = i % 3 === 0;
      const n = again ? 31 + ((i / 3) % 20) * 7 : 31 + (i * 13) % 40_000;
      const name = again ? "report.pdf" : `file-${seq}.txt`;
      return recorder.file({ sessionID: `rses_${n}`, messageID: `msg_${seq}`, callID: `call_${seq}`, notify: true, row: { name, path: `/outbox/${name}`, size: 2048, mtime: now, expiresAt: now + 7 * 86_400_000 } });
    },
    seen: (id) => handlers["artifacts:seen"]({ id }),
    dismiss: (id) => handlers["artifacts:dismiss"]({ id }),
    looked: (project, at) => handlers["work:looked"]({ project, at }),
  };
  /** Ids of rows that are Ready now (of one project, or any): rows to mark seen or dismiss. */
  const readyIds = (count, project = null) => h.all(`SELECT id FROM artifact INDEXED BY artifact_ready WHERE ${project ? "project_slug=? AND " : ""}for_user=1 AND seen_at IS NULL AND dismissed_at IS NULL AND superseded_by IS NULL ORDER BY created_at DESC LIMIT ?`, ...(project ? [project] : []), count).map((r) => r.id);
  let churned = 0;
  /** A write that changes nothing the person sees but moves the artifact book's version (and the project's): what makes the next artifact read cold. */
  const churn = (project) => { churned += 1; book.record({ sourceKey: `churn:${churned}`, versionKey: `churn:${churned}`, project, kind: "file", source: "send_file", title: "churn", payload: {}, forUser: false }); };

  return {
    fx, handle: h, watched, chasedItems, handlers, writers, book, versions, hints, projects, readyIds, churn, bodyDir, needsStamp, feed, reads,
    /** the first filing of a project sets the tracker up (labels, seats): done once per project, not counted in a timing */
    async warmTracker() { for (const p of projects) await engine.ensureProject(p.slug); },
    close() { versions.stop(); engine.stop(); fx.close(); },
  };
}
