// Which outside reads can hold the whole task list (#422)? Builds a probe from the real fixture of agentsScreens.test.mjs, one source silent at a time.
// Run from the repo root: node docs/reviews/evidence/task-list-waits-2026-12-24/make-probe.mjs && npm run test:file -- src/server/zz-task-list-waits.test.mjs; rm src/server/zz-task-list-waits.test.mjs
// "HELD" = no answer after 1.5 s with a source that never answers. The sources are fakes; the task-list code is the real one.
import { readFileSync, writeFileSync } from "node:fs";
const src = readFileSync("src/server/agentsScreens.test.mjs", "utf8");
const cut = src.indexOf("\nlet n = 0;\nconst change");
if (cut < 0) throw new Error("fixture not found");
writeFileSync("src/server/zz-task-list-waits.test.mjs", src.slice(0, cut) + `
import { createSessionLines } from "./sessionLine.mjs";
import { createIdentityResolver } from "./knowledge/identity.mjs";
const never = () => new Promise(() => {});
const running = { id: "run", rootJobId: "run", agent: "manta-agents-dev", specialist: true, status: "running", createdAt: T0 - 60_000, startedAt: T0 - 60_000, finishedAt: null, parentDirectory: "/repo/site", childSessionID: "ses_run", name: "t" };
const list = async () => [{ slug: "site-aaaaaaaaaa", displayName: "Site" }];
const paused = { status: async () => ({ level: "normal", plans: [{ paused: { reason: "x", resumesAt: 1 } }], payg: { providers: [] } }), check: async () => ({ ok: false, reason: "window-busy" }) };
const tree = { fleetSessions: () => ({ projects: [{ defaultCwd: "/repo/site", windows: [{ index: 1, paneCurrentPath: "/wt/new-task" }], tree: [] }], statusOf: () => ({ running: true }) }) };
const cases = {
  "nothing silent": {},
  "opencode: a row's last line": { sessionLines: createSessionLines({ readReports: async () => ({}), lastAssistantOf: never }) },
  "git: a task's start folder": { registry: { list, identify: never } },
  "git: one new window's folder": { ...tree, registry: { list, identify: (d) => (d === "/wt/new-task" ? never() : Promise.resolve({ slug: "site-aaaaaaaaaa" })) } },
  "tmux/store: routines and scheduled work": { scheduledWork: never },
  "budget status": { backgroundGate: { status: never, check: never } },
  "opencode: model list, every plan paused": { backgroundGate: paused, listApprovedModels: never },
  "git: is an ended branch landed": { branchState: never, branchTips: never },
};
for (const [name, extra] of Object.entries(cases)) test("probe: " + name, async () => {
  const f = await fixture({ extra });
  f.w.jobs = [running, { ...running, id: "e", rootJobId: "e", status: "done", finishedAt: T0 - 1000, isolation: "worktree", branch: "b", filesChanged: 1 }];
  let timer;
  const got = await Promise.race([f.engine.fleetTasks().then((r) => "answers (" + r.running.length + " running)"), new Promise((r) => { timer = setTimeout(r, 1500, "HELD"); })]);
  clearTimeout(timer);
  console.log("PROBE | " + name + " | " + got);
  await f.cleanup();
});
test("probe: git runs per folder, 12 new task folders", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ids-"));
  const dirs = await Promise.all(Array.from({ length: 12 }, async (_, i) => { const d = join(dir, "w" + i); await mkdir(d); return d; }));
  let runs = 0, live = 0, peak = 0, fail = false, clock = 0;
  const git = { run: async (a) => { runs++; peak = Math.max(peak, ++live); await new Promise((r) => setTimeout(r, 20)); live--; if (fail) throw new Error("timed out"); return a[0] === "rev-parse" ? dir : a[0] === "worktree" ? "worktree " + dir + "\\n" : "origin\\thttps://github.com/a/b.git (fetch)\\n"; } };
  const r = createIdentityResolver({ git, now: () => clock, staleMs: 3_600_000 });
  const read = async (label) => { runs = 0; peak = 0; await Promise.all(dirs.map((d) => r.resolve(d))); console.log("PROBE | " + label + " | " + runs + " git runs, " + peak + " at once"); };
  await read("first read"); await read("second read");
  r.invalidate(); fail = true; await read("git times out"); await read("next read after the timeout");
  await rm(dir, { recursive: true, force: true });
});
`);
