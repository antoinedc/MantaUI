// delegateView.mjs — the box's reading of background-job records for the chat
// screen (WS02 server-first, D23/D24; audit items C9, C10, C6-enforce, S16).
//
// Clients render what this module returns and keep no job rules of their own:
//   - jobForSession(sessionId): is this session a read-only background job, and
//     if so the bar's headline / status line / parent line / stoppability;
//   - assertWritable(sessionId): the authority behind the read-only bar — a
//     prompt, inbox change, compaction, command, permission / question reply or
//     reject, or abort aimed at a job session is refused with HTTP 409
//     (ReadOnlyJobError.rpcStatus, read by handleRpcRequest). The guard is NOT
//     complete on purpose: clear / delete-session, the handoff channels and
//     prompts the box injects itself (schedule, webhooks, peers_message) are
//     deliberately unguarded — they are follow-ups, not part of this contract;
//   - decorateList(jobs): `statusLabel` + `summary` + the plain-language `title` on every delegate:list row;
//   - validateApprovalTools(tools): the rule check behind delegate:approve.
//
// Pure rules are exported for tests; `createDelegateView` takes its I/O as
// dependencies (no live box needed to test it).

import { newestRecordFor } from "./delegate.mjs";
import { displayTitle } from "./jobTitle.mjs";
import { waitingWords } from "../shared/jobQueue.mjs";

export const READ_ONLY_JOB_MESSAGE = "This is a background job — it can't take messages";
export const APPROVAL_RULES_MESSAGE = "A job needs at least one rule with a permission and a pattern.";

/** Thrown by assertWritable; `handleRpcRequest` answers `rpcStatus` with `{error, code}`. */
export class ReadOnlyJobError extends Error {
  constructor(message = READ_ONLY_JOB_MESSAGE) {
    super(message);
    this.name = "ReadOnlyJobError";
    this.code = "read_only_job";
    this.rpcStatus = 409;
  }
}

const MODELS_TTL_MS = 5 * 60 * 1000;

/** A background job's session is read-only. */
export function isReadOnlyJob(job) {
  return !!job;
}

/** "providerID/modelID" split on the FIRST "/" (model ids contain slashes, provider ids do not). */
export function parseModelRef(ref) {
  if (typeof ref !== "string" || ref.length === 0) return null;
  const idx = ref.indexOf("/");
  if (idx < 1 || idx === ref.length - 1) return null;
  return { providerID: ref.slice(0, idx), modelID: ref.slice(idx + 1) };
}

/** The status word; "unknown" when empty. */
export function jobStatusLabel(job) {
  if (job?.status === "queued") return waitingWords({ position: job.queuePosition, waitReason: job.waitReason });
  const s = typeof job?.status === "string" ? job.status.trim() : "";
  return s || "unknown";
}

/** "<branch> · N files changed" (branch only with a worktree) / "N file(s) changed". */
export function jobSummary(job) {
  const n = job?.filesChanged;
  const files = typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
  const filesLabel = `${files} file${files === 1 ? "" : "s"} changed`;
  if (!job?.worktree || !job?.branch) return filesLabel;
  return `${job.branch} · ${filesLabel}`;
}

export function jobHeadline(modelName) {
  return modelName
    ? `Read-only — this is a background job running ${modelName}.`
    : "Read-only — this is a background job.";
}

/** Running / paused → the live activity; terminal → summary (+ the reason for failed / stopped). */
export function jobStatusLine(job) {
  const status = jobStatusLabel(job);
  if (job?.status === "queued") return status;
  if (status === "running" || status === "paused") {
    const activity = typeof job?.activity === "string" ? job.activity.trim() : "";
    return activity || "running…";
  }
  const base = jobSummary(job);
  if (status === "failed" || status === "stopped") {
    const reason = (typeof job?.error === "string" && job.error.trim()) || status;
    return `${base} · ${reason}`;
  }
  return base;
}

export function isStoppable(job) {
  const s = jobStatusLabel(job);
  return s === "running" || s === "paused";
}

/** The first rule problem in an approval's edited tools, or null. `undefined` = use the original request. */
export function validateApprovalTools(tools) {
  if (tools === undefined) return null;
  if (!Array.isArray(tools) || tools.length === 0) return APPROVAL_RULES_MESSAGE;
  for (const t of tools) {
    const permission = typeof t?.permission === "string" ? t.permission.trim() : "";
    const pattern = typeof t?.pattern === "string" ? t.pattern.trim() : "";
    if (!permission || !pattern) return APPROVAL_RULES_MESSAGE;
  }
  return null;
}

/** Find the window hosting `parentSessionID` across the tmux projects. */
function findParentWindow(projects, parentSessionID) {
  if (!parentSessionID || !Array.isArray(projects)) return null;
  for (const p of projects) {
    for (const w of p?.windows ?? []) {
      if (w?.opencodeSessionId === parentSessionID) {
        return { sessionId: parentSessionID, name: w.name ?? p.tmuxSession, project: p.tmuxSession, windowIndex: w.index };
      }
    }
  }
  return null;
}

/**
 * `loadJobs` is the RAW record list (no per-job progress reads): assertWritable
 * runs on every guarded request in every session, so it must stay one cheap read.
 * @param {{ loadJobs: () => Promise<any[]>, listProjects: () => Promise<any[]>,
 *           listModels: () => Promise<any[]>, now?: () => number }} deps
 */
export function createDelegateView({ loadJobs, listProjects, listModels, recovery = () => null, now = Date.now }) {
  let modelsCache = null; // { at, models }

  async function modelNameFor(ref) {
    const parsed = parseModelRef(ref);
    if (!parsed) return null;
    const t = now();
    if (!modelsCache || t - modelsCache.at >= MODELS_TTL_MS) {
      try {
        modelsCache = { at: t, models: (await listModels()) ?? [] };
      } catch {
        return null; // a catalogue hiccup only loses the name, never the bar
      }
    }
    const m = modelsCache.models.find((x) => x?.providerID === parsed.providerID && x?.id === parsed.modelID);
    return typeof m?.name === "string" && m.name ? m.name : null;
  }

  async function readJobs() {
    const r = await loadJobs();
    return Array.isArray(r) ? r : [];
  }

  // childSessionID -> its records, built once per record list. The box's list is a shared snapshot that keeps its identity
  // until the store file changes, so the per-window `delegate:job-for-session` calls stop scanning every record each time.
  const byChild = new WeakMap(); // record list -> Map<childSessionID, record[]>
  function recordsByChild(list) {
    let idx = byChild.get(list);
    if (!idx) {
      idx = new Map();
      for (const j of list) {
        const id = j?.childSessionID;
        if (typeof id !== "string" || !id) continue;
        const group = idx.get(id);
        if (group) group.push(j);
        else idx.set(id, [j]);
      }
      byChild.set(list, idx);
    }
    return idx;
  }

  async function jobFor(sessionId) {
    if (typeof sessionId !== "string" || !sessionId) return null;
    const group = recordsByChild(await readJobs()).get(sessionId);
    return group ? newestRecordFor(group, sessionId) : null;
  }

  return {
    async jobForSession(sessionId) {
      const job = await jobFor(sessionId);
      if (!job || !isReadOnlyJob(job)) return { readOnly: false };
      const [modelName, projects] = await Promise.all([
        modelNameFor(job.model),
        Promise.resolve().then(listProjects).catch(() => []),
      ]);
      const parent = findParentWindow(projects, job.parentSessionID);
      return {
        readOnly: true,
        job: {
          id: job.id,
          status: jobStatusLabel(job),
          statusLabel: jobStatusLabel(job),
          headline: jobHeadline(modelName),
          statusLine: jobStatusLine(job),
          parentLine: parent ? `It reports to ${parent.name}.` : "It reports to a session that's closed.",
          stoppable: isStoppable(job),
          parent,
        },
      };
    },

    async assertWritable(sessionId) {
      const job = await jobFor(sessionId);
      if (job && isReadOnlyJob(job)) throw new ReadOnlyJobError();
    },

    decorateList(jobs) {
      if (!Array.isArray(jobs)) return jobs;
      const recovering = recovery()?.jobs() ?? null; // null: failure recovery is off
      return jobs.map((j) => {
        const r = j.status === "failed" ? recovering?.get(j.id) : null;
        // `status` stays failed; the current iPhone app prints `statusLabel`, so the word reaches it without an update
        return { ...j, statusLabel: r && r.state !== "asking" ? "recovering" : jobStatusLabel(j), summary: jobSummary(j), title: displayTitle(j), ...(r ? { recovery: r } : {}) };
      });
    },

    validateApprovalTools,
  };
}
