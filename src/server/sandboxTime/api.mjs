// The main-thread side of the sandbox time report (spec 2026-12-28-sandbox-time-report.md, §5, §6): `servers:time` and
// `servers:timeSteps`. The reading is the database worker's (task.mjs); here are the project names, the order and one update at a time.
import { statePath } from "../../shared/paths.mjs";
import { runDbTask } from "../dbOffload.mjs";

const BUDGET_MS = 8_000;
const STEPS_LIMIT_MS = 5_000;
const LISTED = 10;
// (class 1: it reaches the user's screen; the cause goes to the log only)
const SENTENCE = "Your box couldn’t read this just now. It tries again by itself.";

const add = (into, ms) => {
  for (const [kind, n] of Object.entries(ms)) into[kind] = (into[kind] ?? 0) + n;
  return into;
};
const sum = (ms) => Object.values(ms).reduce((a, b) => a + b, 0);

const rowOf = ({ id, title, provider, from, ms, rev, running, now }) => ({
  id, title, provider, from, ms, rev,
  ...(running ? { running: true } : {}),
  ...(running && now ? { now } : {}),
});

function reportOf(tasks) {
  const projects = new Map();
  const total = {};
  for (const t of tasks) {
    if (!projects.has(t.project)) projects.set(t.project, { id: t.project, name: t.name, running: 0, ms: {}, tasks: [] });
    const p = projects.get(t.project);
    p.running += t.running ? 1 : 0;
    add(p.ms, t.ms);
    add(total, t.ms);
    p.tasks.push(t);
  }
  const listed = [...projects.values()]
    .sort((a, b) => sum(b.ms) - sum(a.ms))
    .map((p) => ({ ...p, tasks: p.tasks.sort((a, b) => b.running - a.running || b.from - a.from).slice(0, LISTED).map(rowOf) }));
  return { ms: total, projects: listed };
}

/** `projects()`: the registry's list (`{ slug, displayName }`); it names the projects. */
export function createSandboxTime({ runTask = runDbTask, projects, file = statePath("sandbox-time.json"), now = Date.now, log = (line) => console.warn(`[sandboxTime] ${line}`) }) {
  let reading = null;

  const failed = (call, e) => {
    log(`${call}: ${e?.message ?? e}`);
    return { ok: false, code: "failed", message: SENTENCE };
  };

  async function read() {
    const names = Object.fromEntries((await projects()).map((p) => [p.slug, p.displayName]));
    const at = now();
    const summary = await runTask("sandboxTime", { file, now: at, budgetMs: BUDGET_MS, names }, { store: "only" });
    const tasks = summary?.tasks ?? [];
    return {
      at,
      since: summary?.older || !tasks.length ? null : Math.min(...tasks.map((t) => t.from)),
      ...(summary?.reading ? { reading: true } : {}),
      tasks: tasks.length,
      providers: [...new Set(tasks.map((t) => t.provider))].sort(),
      ...reportOf(tasks),
    };
  }

  return {
    /** One update at a time: calls that arrive meanwhile share its answer. */
    time() {
      reading ??= read()
        .catch((e) => failed("time", e))
        .finally(() => (reading = null));
      return reading;
    },
    async timeSteps({ id } = {}) {
      const notFound = { ok: false, code: "not_found", message: SENTENCE };
      if (typeof id !== "string" || !id) return notFound;
      try {
        return (await runTask("sandboxTimeSteps", { id, now: now() }, { store: "only", lane: "user", timeoutMs: STEPS_LIMIT_MS })) ?? notFound;
      } catch (e) {
        return failed("timeSteps", e);
      }
    },
  };
}
