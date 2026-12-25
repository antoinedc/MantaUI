// What the box has learnt about refusals (failed-tasks spec §7). Approval belongs to an organisation and can't be looked up, so the
// box keeps, per organisation and refusal category, the last refusal and the last time a task refused ELSEWHERE succeeded there,
// on an account chosen for it. A category that can't be read is never an approval.
// From that, `remediesFor` says what can be done now with a refused task. Nothing here starts a task or moves one.
//
// Read from typed facts only (the task record's `failure`), never from an error's words, and never from a credential.
import { offBox } from "../../../shared/jobPlace.mjs";
import { rootJobOf } from "../../delegate.mjs";
import { adapterForProviderID } from "../../usage.mjs";

export const REFUSAL_TYPE = "provider.content-filter";
export const SWEEP_WINDOW_MS = 24 * 60 * 60_000; // how far back the sweep looks for a missed refusal

export const SQL = Object.freeze({
  refused: `INSERT INTO account_refusal(provider,organisation,kind,refused_at) VALUES (?,?,?,?)
    ON CONFLICT(provider,organisation,kind) DO UPDATE SET refused_at=max(coalesce(refused_at,0),excluded.refused_at)`,
  passed: `INSERT INTO account_refusal(provider,organisation,kind,passed_at) VALUES (?,?,?,?)
    ON CONFLICT(provider,organisation,kind) DO UPDATE SET passed_at=max(coalesce(passed_at,0),excluded.passed_at)`,
  of: "SELECT organisation,refused_at,passed_at FROM account_refusal WHERE provider=? AND kind=?",
  any: "SELECT 1 AS x FROM account_refusal LIMIT 1",
  itemOf: "SELECT item_id FROM item_run WHERE job_id=?",
  runsOfItem: "SELECT job_id FROM item_run WHERE item_id=?",
});

const isRefused = (job) => job?.status === "failed" && job.failure?.type === REFUSAL_TYPE;
const UNREADABLE = "unknown";
const kindOf = (job) => job.failure.category ?? UNREADABLE;
/** A refusal after the last success there stands. */
const stands = (row) => row.refused_at != null && (row.passed_at == null || row.refused_at >= row.passed_at);
const providerOfModel = (job) => String(job.launch?.model?.providerID ?? (job.requestedModel ?? job.model ?? "").split("/")[0]) || null;
const modelIdOf = (job) => String(job.launch?.model?.modelID ?? (job.requestedModel ?? job.model ?? "").split("/").slice(1).join("/")) || null;

const MAKERS = [["anthropic", /claude/], ["openai", /gpt|codex|(^|\/)o\d/], ["google", /gemini|gemma/], ["moonshot", /kimi|moonshot/], ["zhipu", /glm/], ["deepseek", /deepseek/], ["alibaba", /qwen/], ["xai", /grok/], ["mistral", /mistral|codestral|devstral/], ["meta", /llama/], ["minimax", /minimax/]];
/** The company that made a model, also when another provider sells it; else the provider. */
export const companyOf = (providerID, modelID) => MAKERS.find(([, re]) => re.test(String(modelID ?? "").toLowerCase()))?.[0] ?? providerID;

/**
 * @param {object} deps
 * @param {{ get: Function, all: Function, run: Function }} deps.handle the request store's `trackerHandle()`
 * @param {() => Promise<any[]>} deps.loadJobs the job records; throws when the store can't be read
 * @param {{ ready: Function, accountsFor: Function, assignmentOf: Function, chosenOrg: Function }} deps.seats the seat assigner
 * @param {(job: any, allowed: (m: { providerID: string, modelID: string }) => boolean) => Promise<Array<{ providerID: string, modelID: string, name?: string }>>} [deps.otherModels]
 *   the models that can run the task now, best first, among those `allowed` keeps
 * @param {() => boolean} [deps.accountChoices] can a task be held to its own account now? (the running Claude plugin must be able to)
 */
export function createRefusals({ handle, loadJobs, seats, otherModels = async () => [], accountChoices = () => true, now = Date.now, log = console }) {
  const { get, all, run } = handle;

  async function accountsOf(provider) {
    return provider && (await seats.ready(provider)) ? seats.accountsFor(provider) : null;
  }

  /** The rounds of one piece of work: its item's runs, else its task's. */
  function workOf(job, jobs) {
    const item = get(SQL.itemOf, job.id)?.item_id;
    const ids = new Set(item ? all(SQL.runsOfItem, item).map((r) => r.job_id) : []);
    return jobs.filter((j) => ids.has(j.id) || rootJobOf(j) === rootJobOf(job));
  }

  /** The organisation a refused run was on: its recorded seat's, else the only one there is. */
  function refusingOrg(job, view) {
    const seat = view?.seats.find((s) => s.seatId === job.failure.seatId) ?? (view?.seats.length === 1 ? view.seats[0] : null);
    return seat?.org ?? null;
  }

  async function noteRefusal(job) {
    if (offBox(job)) return; // another computer's accounts aren't this box's
    const provider = adapterForProviderID(job.failure.provider);
    const view = await accountsOf(provider);
    if (!view) return; // no subscription account: there is no organisation to remember
    const org = refusingOrg(job, view);
    if (!org) return void log.warn(`[refusals] ${job.id} was refused on a seat that is no longer known; not recorded`);
    run(SQL.refused, provider, org, kindOf(job), job.finishedAt ?? now());
  }

  /** A task that had been refused on another organisation, and has now succeeded on this one. */
  async function noteSuccess(job) {
    if (!get(SQL.any) || job.decision || job.jobProgress?.modelState === "blocked") return;
    const jobs = await loadJobs();
    const earlier = workOf(job, jobs)
      .filter((j) => j.id !== job.id && j.createdAt < job.createdAt && (j.status === "done" || isRefused(j)))
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    // it has succeeded since that refusal (this success says nothing about it), or the refusal's category can't be read
    if (!isRefused(earlier) || kindOf(earlier) === UNREADABLE) return;
    const provider = adapterForProviderID(earlier.failure.provider);
    const view = await accountsOf(provider);
    const pin = view && seats.assignmentOf(provider, job.childSessionID);
    // only an account CHOSEN for this run that provably served it: held to it all along, used during it, by a model of this provider
    const chosen = view && seats.chosenOrg(provider, job.childSessionID, job.startedAt);
    if (!chosen || pin?.org !== chosen || !(pin.lastUsedAt >= job.startedAt)) return;
    const ran = providerOfModel(job);
    if (ran && adapterForProviderID(ran) !== provider) return;
    const refusedOn = refusingOrg(earlier, view);
    if (refusedOn && refusedOn !== chosen) run(SQL.passed, provider, chosen, kindOf(earlier), job.finishedAt ?? now());
  }

  async function jobEnded(job) {
    if (isRefused(job)) await noteRefusal(job);
    else if (job.status === "done") await noteSuccess(job);
  }

  return {
    jobEnded,

    /** Catches a refusal whose end was missed (a success that is missed only costs one more question). */
    async sweep() {
      const since = now() - SWEEP_WINDOW_MS;
      for (const job of (await loadJobs()).filter((j) => isRefused(j) && j.finishedAt >= since)) await noteRefusal(job);
    },

    /**
     * What can be done NOW with a refused task, or null when it wasn't refused.
     * `retry`: the one more try the box may make by itself: an organisation where a refused task has succeeded since its last refusal,
     * else the account that refused it; in manual mode only the active account, and only when it is one of those. None when the
     * refusal's category can't be read: the box asks.
     * `options`: for the question, the recommended one first. An organisation that refused this task is never offered. One that
     * refused this category for another task since its last success is never used by the box, and is listed last before `drop`.
     * @returns {Promise<null | { retry: { provider: string, seatId: string, proven: boolean } | null,
     *   options: Array<{ kind: "account", provider: string, seatId: string, label: string, proven: boolean } | { kind: "model", providerID: string, modelID: string } | { kind: "drop" }> }>}
     */
    async remediesFor(task) {
      if (!isRefused(task)) return null;
      const refusals = workOf(task, await loadJobs()).filter(isRefused);
      const provider = adapterForProviderID(task.failure.provider);
      // no account choice for OpenAI (its plugin can't block a request), nor while the running Claude plugin can't keep a task on one
      // nor for a task on another computer: a choice here would not hold its requests
      const view = provider === "codex" || offBox(task) || !accountChoices() ? null : await accountsOf(provider);
      let retry = null;
      let accounts = [];
      let demoted = [];
      if (view) {
        const rows = new Map(all(SQL.of, provider, kindOf(task)).map((r) => [r.organisation, r]));
        const refusedThis = new Set(refusals.filter((j) => adapterForProviderID(j.failure.provider) === provider).map((j) => refusingOrg(j, view)));
        const own = refusingOrg(task, view);
        if (own) refusedThis.add(own);
        const free = view.seats.filter((s) => s.usable && !s.full);
        // a later refusal whose kind couldn't be read cancels the organisation's approval too
        const unread = new Map(all(SQL.of, provider, UNREADABLE).map((r) => [r.organisation, r.refused_at]));
        const proven = (org) => rows.get(org)?.passed_at != null && !stands(rows.get(org)) && !(unread.get(org) >= rows.get(org).passed_at);
        const others = free.filter((s) => !refusedThis.has(s.org));
        // one option per organisation, its least loaded seat; the ones known to work first, the latest success first
        const byOrg = others.filter((s, i) => others.findIndex((o) => o.org === s.org) === i);
        byOrg.sort((a, b) => (proven(b.org) ? rows.get(b.org).passed_at : 0) - (proven(a.org) ? rows.get(a.org).passed_at : 0));
        const option = (s) => ({ kind: "account", provider, seatId: s.seatId, label: s.label, proven: proven(s.org) });
        const refusedElsewhere = (s) => rows.has(s.org) && stands(rows.get(s.org));
        accounts = byOrg.filter((s) => !refusedElsewhere(s)).map(option);
        demoted = byOrg.filter(refusedElsewhere).map(option);

        const same = free.find((s) => s.seatId === task.failure.seatId) ?? free.find((s) => s.org === own);
        const known = accounts.find((a) => a.proven);
        const pick = view.mode === "auto"
          ? (known ?? (same && { seatId: same.seatId }))
          : free.find((s) => s.seatId === view.activeSeatId && (s.org === own || byOrg.some((o) => o.org === s.org && proven(o.org))));
        if (pick && kindOf(task) !== UNREADABLE) retry = { provider, seatId: pick.seatId, proven: proven(view.seats.find((s) => s.seatId === pick.seatId).org) };
      }
      const refusedProviders = new Set(refusals.map((j) => j.failure.provider));
      const companies = new Set(refusals.map((j) => companyOf(j.failure.provider, modelIdOf(j))));
      const allowed = (m) => !refusedProviders.has(m.providerID) && !companies.has(companyOf(m.providerID, m.modelID));
      const model = (await otherModels(task, allowed)).find(allowed);
      return { retry, options: [...accounts, ...(model ? [{ kind: "model", providerID: model.providerID, modelID: model.modelID, ...(model.name ? { name: model.name } : {}) }] : []), ...demoted, { kind: "drop" }] };
    },
  };
}
