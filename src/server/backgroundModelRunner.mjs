// src/server/backgroundModelRunner.mjs
// The box's background model runner (BET-1378, §3.1) + model task classes
// (§12.3). The one helper every background model call goes through (the shared
// knowledge: capture, corrections, curator, skills…): run a headless opencode
// session, read the result synchronously (GET …/message, no scoped SSE, no
// directory registration), delete it, and never leak.
//
// Pure logic + injected I/O in the style of delegate.mjs — no live
// tmux/opencode/network in tests.

import { statePath } from "../shared/paths.mjs";
import { startPoller } from "./startPoller.mjs";
import { createJsonStore, patchStore } from "./storeKit.mjs";
import { listRoutableModels } from "./opencode.mjs";
import { buildRoutingServices } from "./routingServices.mjs";
import { lookupModel, matchModel, allModels } from "./modelCatalog.mjs";
import { chooseSubagentModel } from "./delegate.mjs";
import { safeSummaryCode, runFailureClass, canFailover } from "./runOutcome.mjs";
import { endpointKey } from "../shared/endpointKey.mjs";
import { modelUsability } from "../shared/modelUsability.mjs";
import { tierRank } from "../shared/modelGuide.mjs";
import { tierForScore } from "../shared/modelQuality.mjs";

// ---------------------------------------------------------------------------
// Task classes (§12.3) — a literal table in code. NEVER a model id.
//
// `tier` is the routing band; `contextBudget` is the token cap for the
// assembled context (absent → no cap). `titlePrefix` titles the headless session
// (`<prefix><taskClass>`) so the reaper can sweep its own orphans. Model
// resolution always goes through the existing model catalog/router (never
// hardcoded).
// ---------------------------------------------------------------------------
// Knowledge runs are titled `knowledge:<class>` so the knowledge engine can sweep
// its own orphans (`createEphemeralReaper({ prefix: KNOWLEDGE_TITLE_PREFIX })`).
export const KNOWLEDGE_TITLE_PREFIX = "knowledge:";
const K = KNOWLEDGE_TITLE_PREFIX;

export const TASK_CLASSES = Object.freeze({
  // The check for what of a failed task already went out (work/recovery/outsideCheck.mjs). Its session rules come with the run (`deps.permissions`); with none, every tool is denied.
  "outside-check": Object.freeze({ tier: "mid", timeoutMs: 180_000, titlePrefix: K, agent: "general", denyTools: true }),
  // Shared knowledge (spec 2026-11-16-shared-knowledge §6.2). `timeoutMs` is the
  // synchronous-session wait; `strict` refuses to widen the band or fall back to
  // the box default (typed `no-qualifying-model`); `resolutionOnly` classes only
  // resolve a model for the caller's own session and are never run here.
  //
  // `agent: "general"` + `denyTools` on every class that runs a session (see "knowledge-actions" below for why): each of them asks for a JSON answer to a prompt and needs no
  // tools. Left on the primitive's default `title` agent, whose system prompt says "You output ONLY a thread title", a reply is only as good as the prompt's pull against it:
  // the tracker's sorter (agent-learning) got thread titles for every batch. These classes' recorded replies were still right (capture, wiki edits, rules), so this closes
  // the same hole before it shows rather than fixing a seen failure.
  "knowledge-capture": Object.freeze({ tier: "nano", contextBudget: 8000, timeoutMs: 90_000, titlePrefix: K, agent: "general", denyTools: true }),
  "knowledge-corrections": Object.freeze({ tier: "nano", contextBudget: 8000, timeoutMs: 90_000, titlePrefix: K, agent: "general", denyTools: true }),
  // Architect v2 §5.1: one cheap call per finished agent task, reading the user's corrections of it (src/server/agentLearning.mjs).
  // Its callers (the learning, the check-up's conversation summaries, the tracker's sorter and chaser) all ask for a JSON answer to a prompt and need no tools, so it runs
  // on the agent that answers the instruction with tools denied (see "knowledge-actions" below). On the primitive's default `title` agent the reply is a thread title:
  // the sorter's replies were "Tracker sorter tool-call schema triage" and "Triage of ronda repo, file-read and start issues".
  "agent-learning": Object.freeze({ tier: "nano", contextBudget: 8000, timeoutMs: 90_000, titlePrefix: K, agent: "general", denyTools: true }),
  // Agents Phase 3c: the one-shot scan that lists which commands of a project trigger each autonomy action.
  // `cheapest` orders the band by price (the router's economy ordering) instead of by quality: a plain read-and-list
  // job needs no more than the cheapest model of its band (live: the quality ordering put Opus 5.5 — the top of a
  // "fast" band that its benchmark percentile only just fits — on it).
  // `agent` is the opencode agent the one-shot session runs on. Left unset, runSynchronousSession uses the `title` agent,
  // whose own system prompt ("You output ONLY a thread title") turns every answer into a title — measured live on the
  // scan: the reply to the full instruction was "Classifying deploy and send-external commands in project scripts". The
  // other internal agent without tools, `summary`, writes a summary of the conversation instead ("I made no changes…").
  // `general` has no system prompt of its own; `denyTools` takes its tools away, since the prompt carries project files.
  "knowledge-actions": Object.freeze({ tier: "nano", contextBudget: 16000, timeoutMs: 120_000, titlePrefix: K, cheapest: true, agent: "general", denyTools: true }),
  "knowledge-trial": Object.freeze({ tier: "mid", resolutionOnly: true }),
  // The independent checks of the Architect's changes and of learned preferences (agentScriptReview.mjs): each one drives its own
  // tool-less session, so these classes only resolve a model — a strength, never a model id. Not strict: within the models ticked
  // in Settings → Subagents the router widens the band as for any other class (checkModel.mjs asks for another model than the
  // one being checked first, and for any model when that finds none).
  "agent-script-review": Object.freeze({ tier: "deep", resolutionOnly: true }),
  "agent-change-review": Object.freeze({ tier: "deep", resolutionOnly: true }),
  "agent-rule-check": Object.freeze({ tier: "mid", resolutionOnly: true }),
  // The independent grader of a trial run (agentTrialGrader.mjs): one tool-less call per run, the same band as the rule check. A strength, never a model id.
  "agent-trial-grade": Object.freeze({ tier: "mid", resolutionOnly: true }),
  // The V1 → V2 upgrade's one test turn (upgradeV2.mjs verify): the cheapest usable model of the user's approved ones, whatever the
  // subscription. Only resolves a model; the upgrade drives the turn itself and skips it when none is found.
  "upgrade-verify": Object.freeze({ tier: "nano", cheapest: true, resolutionOnly: true }),
  "curator-notes": Object.freeze({ tier: "mid", contextBudget: 12000, timeoutMs: 180_000, titlePrefix: K, agent: "general", denyTools: true }),
  "curator-rules": Object.freeze({ tier: "deep", contextBudget: 24000, timeoutMs: 300_000, strict: true, titlePrefix: K, agent: "general", denyTools: true }),
  "curator-skills": Object.freeze({ tier: "deep", contextBudget: 24000, timeoutMs: 300_000, strict: true, titlePrefix: K, agent: "general", denyTools: true }),
});

// Route-band per §12.3 tier — what the existing router is asked to satisfy.
export const TIER_TO_ROUTER_TIER = Object.freeze({
  nano: "fast", // cheapest qualifying
  mid: "balanced",
  deep: "deep",
});

// The synchronous-session wait polls the message list at this cadence
// (opencode.mjs `runSynchronousSession` default); a class `timeoutMs` becomes
// `maxAttempts` at the same cadence.
export const EPHEMERAL_POLL_INTERVAL_MS = 1000;

// Cascade rule (§12.3): an AMBIENT (nano) class may escalate exactly one tier
// when its structured output fails validation, at most once per call. Mid-tier
// classes, `deep` and `spawn` never escalate.
export const TIER_ESCALATION = Object.freeze({ nano: "mid" });

// Typed failure of a strict task class (spec shared-knowledge §6.2): the router
// had no model in the requested band. Thrown by defaultResolveModel, mapped to a
// run outcome by resolveModelOrVerdict — never reaches a caller as a throw.
export const NO_QUALIFYING_MODEL = "no-qualifying-model";

// Reaper (§3.1): every 10 min sweep orphaned `knowledge:` sessions Manta created (internal marker) older than 30 min
// that are not in the active set (so a crash between create and delete can't
// leak sessions).
export const REAPER_INTERVAL_MS = 10 * 60 * 1000;
export const REAPER_MAX_AGE_MS = 30 * 60 * 1000;

// `classes` is the task-class table (default: the knowledge classes above).
export function getTaskClass(taskClass, classes = TASK_CLASSES) {
  const meta = classes[taskClass];
  if (!meta) {
    throw new Error(`runEphemeral: unknown task class "${taskClass}" (see TASK_CLASSES)`);
  }
  return meta;
}

// One-step escalation for a class tier; null when the tier must not escalate.
export function escalateTier(tier) {
  return TIER_ESCALATION[tier] ?? null;
}

// Approximate token count (1 token ≈ 4 chars) for budget truncation.
export function estimateTokens(text) {
  return Math.ceil(String(text ?? "").length / 4);
}

/**
 * Pure context assembly (§3.1, §12.3). `context` is an ORDERED list of
 * `{ priority, text }` blocks. Budgets the result to the task class's token
 * budget by dropping the LOWEST-priority blocks first (high-priority kept),
 * then joining with a blank line. No budget on the class → all blocks kept in
 * priority order. A single highest-priority block that alone overflows the
 * budget is truncated rather than dropped, so the model always sees something.
 */
export function assembleContext(context = [], { taskClass, classes = TASK_CLASSES } = {}) {
  const meta = getTaskClass(taskClass, classes);
  const budget = meta?.contextBudget;
  const blocks = Array.isArray(context) ? context : [];
  const ordered = blocks
    .map((b) => ({ priority: Number(b?.priority) || 0, text: String(b?.text ?? "") }))
    .sort((a, b) => b.priority - a.priority);

  if (budget == null) {
    return ordered.map((b) => b.text).join("\n\n");
  }

  const kept = [];
  let tokens = 0;
  for (const b of ordered) {
    const t = estimateTokens(b.text);
    if (tokens + t > budget) {
      if (kept.length === 0) {
        const chars = Math.max(0, Math.floor(budget * 4));
        kept.push(b.text.slice(0, chars));
      }
      break; // this and every lower-priority block are dropped first
    }
    kept.push(b.text);
    tokens += t;
  }
  return kept.join("\n\n");
}

// ---------------------------------------------------------------------------
// Active-set bookkeeping (`~/.manta/background-runner.json` `activeEphemeral`).
// The active set protects a mid-flight session from the reaper.
// ---------------------------------------------------------------------------

// The store holding the active set. Callers (and tests) may inject their own `{ load, save }`.
export const activeSessionsStore = createJsonStore("background-runner", statePath("background-runner.json"));

export function addActive(set, id) {
  const out = new Set(Array.isArray(set) ? set : []);
  out.add(id);
  return [...out];
}

export function removeActive(set, id) {
  return (Array.isArray(set) ? set : []).filter((x) => x !== id);
}

async function activeAdd(sid, { activeStore }) {
  // BET-1425: per-key RMW — the add/remove is derived from the FRESH
  // activeEphemeral, so a concurrent writer's keys survive this save.
  await patchStore(activeStore, (fresh) => ({ activeEphemeral: addActive(fresh?.activeEphemeral, sid) }));
}

async function activeRemove(sid, { activeStore }) {
  await patchStore(activeStore, (fresh) => ({ activeEphemeral: removeActive(fresh?.activeEphemeral, sid) }));
}

// ---------------------------------------------------------------------------
// Session lifecycle
// ---------------------------------------------------------------------------

/**
 * Run ONE headless ephemeral session for a task class.
 *
 * 1. Resolves the model for the class tier through the existing model
 *    catalog/router (cheapest qualifying model; null → box default).
 * 2. Runs the session via the injected oc.runEphemeralSession — which (a)
 *    creates a headless session (no tmux window, no @manta-session-id stamp →
 *    no sidebar row) titled `<titlePrefix><taskClass>`, (b) calls onCreated(sid) BEFORE
 *    prompting (records the session in the activeEphemeral set),
 *    (c) prompts then reads the result synchronously, (d) deletes the session.
 * 3. On any path (success or error) removes the session from the active set.
 *
 * The production `oc` adapter wires opencode.mjs's `runSynchronousSession`
 * (the one non-SSE create→prompt→poll→read→delete primitive — used by
 * auto-rename and the optimizer too; never a second copy). Tests inject a mock.
 *
 * @param {object} a
 * @param {string} a.taskClass  a key of TASK_CLASSES
 * @param {Array<{priority,text}>} [a.context]  ordered rank-ordered blocks
 * @param {string} [a.directory]  headless session workdir (default "~")
 * @param {object} [a.deps]
 * @param {object} a.deps.oc  { runEphemeralSession(opts) -> {text, sid} }
 * @param {object} [a.deps.activeStore]  { load, save } holding the active set (default activeSessionsStore)
 * @param {object} [a.deps.taskClasses]  the task-class table (default TASK_CLASSES)
 * @param {string} [a.deps.titlePrefix]  the session title prefix of a class that names none (default KNOWLEDGE_TITLE_PREFIX)
 * @param {Function} [a.deps.onOperation]  async ({phase: "attempt"|"outcome", operation, taskClass, code, reason?}) => void —
 *   an observer of every model attempt and its outcome; failures of it never affect the run (default: none)
 * @param {Function} [a.deps.resolveModel]  async ({taskClass,tier,meta,configGet}) -> model|null
 * @param {Function} [a.deps.configGet]  async () -> AppConfig (for model routing)
 * @param {Function} [a.deps.validate]  async (result) => bool — structured-output check; triggers the cascade
 * @param {{take: Function, remainingMs: Function}} [a.deps.dispatchGate]  a caller's allowance for a batch of runs: `take()` → `{ok}|{ok:false, reason}` is asked right
 *   before EVERY model dispatch (the failover and the tier escalation included) and a refusal ends the run `{ok:false, code:"allowance", reason}` with no model
 *   call; `remainingMs()` bounds the wait of a call that is dispatched. Absent → no allowance.
 * @param {Function} [a.deps.reportCost]  async ({taskClass,tier,model,tokens}) => void — BET-1388 metering
 *   hook; every run reports its estimated token cost (default no-op). The caller wires it to the budget.
 * @returns {Promise<{text:string, taskClass:string, tier:string}>}
 */
export async function runEphemeral({ taskClass, context = [], directory = "~", deps = {} } = {}) {
  const meta = getTaskClass(taskClass, deps.taskClasses);
  if (meta.resolutionOnly) {
    throw new Error(`runEphemeral: task class "${taskClass}" only resolves a model (use resolveModelForClass)`);
  }
  const op = taskClass;
  const record = async (phase, code, reason) => {
    if (typeof deps.onOperation !== "function") return;
    try {
      await deps.onOperation({ phase, operation: op, taskClass, code, ...(reason ? { reason } : {}) });
    } catch { /* Diagnostics must not prevent cleanup or hide a result. */ }
  };

  let tier = meta.tier;
  let escalated = false;
  // BET-1537 (W6): the endpoint failover state — the exclusion set is built
  // from THIS operation's prior attempts (the endpointKeys already failed),
  // and the failover attempt must land on a DIFFERENT endpointKey. The
  // quality cascade and the failover share ONE budget: at most two runOnce
  // calls, so they can never compose into four.
  let excluded = [];
  let priorKey = "";
  let calls = 0;
  let out = null;
  while (calls < 2) {
    calls += 1;
    await record("attempt", null);
    try {
      out = await runOnce({ taskClass, meta, tier, context, directory, deps, operation: op,
        // W6: only the failover attempt (the second call) carries the
        // exclusion set + the different-endpoint requirement.
        ...(calls > 1 ? { excludeEndpointKeys: excluded, requireDifferentEndpointKey: priorKey } : {}) });
    } catch (error) {
      await record("outcome", "runner-error");
      throw error;
    }
    // W6: remember what we ran on — the exclusion set and the
    // different-endpoint gate are built from the attempts already made.
    if (out.model) {
      const k = endpointKey(out.model);
      if (k) {
        excluded = [...excluded, k];
        priorKey = k;
      }
    }
    if (out.cleanupCode) {
      await record("outcome", safeSummaryCode(out.code));
      return out;
    }
    if (out.ok === false) {
      const cls = runFailureClass(out);
      if (cls === "provider" && canFailover(out) && out.pinned === true && calls < 2) {
        // Provider failure on the first call — evidence against the endpoint,
        // not the box. The second call re-resolves with the exclusion set;
        // runOnce stops with no-alternate-endpoint when resolution provably
        // cannot yield a different endpoint (no model call is spent).
        await record("outcome", safeSummaryCode(out.code));
        continue;
      }
      if (cls !== "quality") {
        // Local lifecycle failure (or a resolution verdict): not evidence
        // against the provider — no failover, no escalation. A local failure
        // retried on the same endpoint would double the cost of a broken box.
        await record("outcome", safeSummaryCode(out.code), out.code === "budget" ? out.reason : undefined);
        return out;
      }
      // quality → fall through to the cascade below.
    }
    const valid = out.ok !== false && (typeof deps.validate === "function" ? await deps.validate(out) : true);
    await record("outcome", valid ? "ok" : out.code ?? "schema-invalid");
    if (valid) return out;
    const next = escalateTier(meta.tier); // nano -> mid; others null
    if (next && next !== tier && !escalated && calls < 2) {
      escalated = true;
      tier = next;
      continue; // cascade exactly one tier, at most once per call
    }
    return { ...out, ok: false, code: out.code ?? "schema-invalid" };
  }
  return out;
}

// BET-1535 (S3): run the model resolver and surface its verdict. A resolver
// that throws the router's typed no-healthy-endpoint error maps to a
// {ok:false, code} result (the run fails with that reason); any other throw
// propagates unchanged (a resolver crash is still a runner-error, as before).
// Strict classes add the typed `no-qualifying-model` verdict the same way.
async function resolveModelOrVerdict(resolveModel, args) {
  try {
    return await resolveModel(args);
  } catch (e) {
    if (e?.code === "no-healthy-endpoint" || e?.code === NO_QUALIFYING_MODEL) {
      return { ok: false, code: e.code, taskClass: args.taskClass, tier: args.tier };
    }
    throw e;
  }
}

/**
 * Resolve the model for a task class WITHOUT running a session — for callers
 * that drive their own session (the knowledge skill trial). Same resolver as
 * runEphemeral, same typed verdicts.
 *
 * @param {string} taskClass  a key of TASK_CLASSES
 * @param {{ configGet?: Function, resolveModel?: Function, excludeEndpointKeys?: string[] }} [opts]  `excludeEndpointKeys`: endpoints (`provider/model`) that must not be picked
 * @returns {Promise<object|null | {ok:false, code:string, taskClass:string, tier:string}>}
 *   a {providerID, modelID} (null → box default, non-strict only) or a verdict
 *   `{ok:false, code: "no-healthy-endpoint"|"no-qualifying-model", …}`
 */
export async function resolveModelForClass(taskClass, { configGet, resolveModel = defaultResolveModel, excludeEndpointKeys = [] } = {}) {
  const meta = getTaskClass(taskClass);
  return resolveModelOrVerdict(resolveModel, { taskClass, tier: meta.tier, meta, configGet, excludeEndpointKeys });
}

/**
 * The budget preflight (§17.2). Returns null when the call may go ahead, else the refusal reason. Never throws: a
 * missing preflight or one that cannot answer refuses with `unavailable` (the gate fails closed).
 */
async function runPreflight({ preflight, resolveDefaultModel, taskClass, tier, model }) {
  if (typeof preflight !== "function") return "unavailable";
  try {
    let billed = model ?? null;
    if (!billed && typeof resolveDefaultModel === "function") {
      try {
        billed = (await resolveDefaultModel()) ?? null;
      } catch {
        billed = null;
      }
    }
    const verdict = await preflight({ taskClass, tier, model: billed });
    if (verdict && verdict.ok === true) return null;
    return typeof verdict?.reason === "string" && verdict.reason ? verdict.reason : "unavailable";
  } catch {
    return "unavailable";
  }
}

async function runOnce({ taskClass, meta, tier, context, directory, deps, operation,
  excludeEndpointKeys = [], requireDifferentEndpointKey = "" }) {
  const {
    oc,
    activeStore = activeSessionsStore,
    resolveModel = defaultResolveModel,
    configGet,
    reportCost = async () => {},
  } = deps;
  if (!oc || typeof oc.runEphemeralSession !== "function") {
    throw new Error("runEphemeral requires deps.oc with runEphemeralSession()");
  }
  // BET-1535 (S3): the router's typed health verdict must not be swallowed into
  // "no model pinned" — that would dispatch the run on the box default, which
  // is exactly the possibly-dead endpoint the verdict exists to refuse. The
  // verdict fails the run: the {ok:false} result flows through runEphemeral's
  // non-quality-failure branch (reported verbatim to `onOperation`, no tier
  // escalation — escalating a tier cannot fix health).
  const resolved = typeof resolveModel === "function"
    ? await resolveModelOrVerdict(resolveModel, { taskClass, tier, meta, configGet, excludeEndpointKeys })
    : null;
  if (resolved && typeof resolved === "object" && resolved.ok === false) {
    return { ok: false, code: resolved.code, taskClass, tier };
  }
  const model = resolved;
  // BET-1537 (S5, W6): the failover gate. The retry only runs when resolution
  // yields a DIFFERENT endpointKey — identical, unpinned (a box default the
  // exclusion set cannot name, which may be the very endpoint that failed), or
  // still-excluded all stop with `no-alternate-endpoint` BEFORE any model
  // call, so the two-call budget is never spent on a provable repeat.
  if (requireDifferentEndpointKey) {
    const key = model ? endpointKey(model) : "";
    if (!key || key === requireDifferentEndpointKey || excludeEndpointKeys.includes(key)) {
      return { ok: false, code: "no-alternate-endpoint", taskClass, tier };
    }
  }
  // Background work budget (spec 2026-11-17 §7.1, §17.2): after model resolution and before EVERY dispatch (the
  // failover and the tier escalation included) the budget may refuse. A refusal is a typed outcome and spends no
  // model call. A null model is the box default, resolved by the injected resolver so the preflight sees the billed one.
  const refusal = await runPreflight({ preflight: deps.preflight, resolveDefaultModel: deps.resolveDefaultModel, taskClass, tier, model });
  if (refusal) return { ok: false, code: "budget", reason: refusal, taskClass, tier };
  // The caller's own allowance (a call count and a deadline for a whole batch of runs), taken at the dispatch itself, after the budget said yes: a retry
  // is a dispatch like any other, and what is dispatched may not wait longer than the time that is left.
  let waitMs = meta.timeoutMs;
  if (deps.dispatchGate) {
    const taken = deps.dispatchGate.take();
    if (!taken?.ok) return { ok: false, code: "allowance", reason: taken?.reason, taskClass, tier };
    const left = deps.dispatchGate.remainingMs();
    waitMs = waitMs ? Math.min(waitMs, left) : left;
  }
  const instruction = assembleContext(context, { taskClass, classes: deps.taskClasses });

  let sid = null;
  // Metering (BET-1388 §12.1; shared-knowledge §6.7): every run reports its cost, best-effort — a metering
  // failure must never mask the run. `tokens` is ALWAYS the prompt+answer size estimate: it is what a one-rate
  // budget prices, so such callers cost exactly what they did before real usage existed
  // (a real total with cache reads/writes would be priced at that blended rate and inflate them). When the
  // ephemeral session recorded its spend, `usage` ({input, output, reasoning, cacheRead, cacheWrite}) and `usd`
  // (its recorded cost) travel BESIDE it for callers that price per component (the knowledge runner swaps them in
  // for `tokens`); `estimated` says no real usage was available. A run that throws still reports the estimate.
  const report = async (res) => {
    const u = res?.usage;
    const real = u && typeof u === "object" && u.input + u.output + u.reasoning + u.cacheRead + u.cacheWrite > 0;
    try {
      await reportCost({
        taskClass,
        tier,
        model,
        tokens: estimateTokens(instruction) + estimateTokens(res?.text ?? ""),
        estimated: !real,
        ...(real ? { usage: { input: u.input, output: u.output, reasoning: u.reasoning, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite } } : {}),
        ...(real && typeof u.usd === "number" && u.usd > 0 ? { usd: u.usd } : {}),
      });
    } catch {
      /* metering is best-effort */
    }
  };
  try {
    const dispatch = (wait) => oc.runEphemeralSession({
      directory,
      title: `${meta.titlePrefix ?? deps.titlePrefix ?? KNOWLEDGE_TITLE_PREFIX}${taskClass}`,
      // Only a class that names an agent overrides the primitive's own default (the `title` agent).
      ...(meta.agent ? { agent: meta.agent } : {}),
      ...(meta.denyTools === true ? { denyTools: true } : {}),
      ...(deps.permissions ? { permissions: deps.permissions } : {}),
      // Per-class wait (only classes that declare one; the others keep the
      // primitive's own default).
      ...(wait != null
        ? {
          timeoutMs: wait,
          pollIntervalMs: EPHEMERAL_POLL_INTERVAL_MS,
          maxAttempts: deps.dispatchGate ? Math.max(1, Math.floor(wait / EPHEMERAL_POLL_INTERVAL_MS)) : Math.ceil(wait / EPHEMERAL_POLL_INTERVAL_MS),
        }
        : {}),
      // §4.1: the operation record's label must match the `operation` reported to `onOperation`
      // (the task class or the explicit op), not the title tag.
      operation: operation ?? taskClass,
      instruction,
      model,
      onCreated: async (s) => {
        sid = s;
        await activeAdd(s, { activeStore });
      },
    });
    let res;
    try {
      res = await dispatch(waitMs);
      if (res?.ok === false && res.createFailed === true) {
        // #62: the session could not even be created, so nothing was sent and no model call was spent: make the call once more.
        // It is the same dispatch, not a new one: no second allowance, no second budget check, and the failed try books no cost.
        // What is already sent is never retried (only a create failure carries the flag), and the wait for its reply is cut to the caller's time left (creating the session has its own limit).
        const left = deps.dispatchGate ? deps.dispatchGate.remainingMs() : null;
        if (left == null || left > 0) res = await dispatch(left == null ? waitMs : (waitMs ? Math.min(waitMs, left) : left));
      }
    } catch (e) {
      await report(null); // the prompt was (probably) sent: charge the instruction estimate
      throw e;
    }
    await report(res);
    return { text: res?.text ?? "", taskClass, tier, sid: res?.sid ?? sid,
      // W6: the run's resolved model + whether it was pinned — runEphemeral
      // builds the exclusion set and classifies §4.1a refusals from these.
      ...(model ? { model } : {}),
      pinned: model != null,
      ...(res?.ok === false ? { ok: false, code: safeSummaryCode(res.code) } : {}),
      // W3/D6: the structured cause fields survive the caller boundary (the
      // transport runner only ever emits name/status/isRetryable, no text).
      ...(res?.errorName ? { errorName: res.errorName } : {}),
      ...(typeof res?.httpStatus === "number" ? { httpStatus: res.httpStatus } : {}),
      ...(typeof res?.retryable === "boolean" ? { retryable: res.retryable } : {}),
      ...(typeof res?.retryAfterMs === "number" ? { retryAfterMs: res.retryAfterMs } : {}),
      ...(res?.cleanupCode ? { cleanupCode: safeSummaryCode(res.cleanupCode) } : {}) };
  } finally {
    // Remove from the active set even when the run errored (finally).
    if (sid) {
      try {
        await activeRemove(sid, { activeStore });
      } catch {
        /* a failed removal must not mask the run's own result/error */
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Model resolution (productions default — the existing catalog/router path).
// ---------------------------------------------------------------------------

// BET-1535 (W0): the routing readers the composition root (index.mjs) registers
// once — the SAME live readers it wires into delegate's startJob and rpc's
// routing:choose (provider health working state, usage snapshots, the DB-backed
// endpoint ledger, the optimizer pacing state). Defaults stay null → the
// services build degrades exactly as before, so a module that never registers
// (or a test) keeps today's absent-context behaviour. Reuses the ONE
// buildRoutingServices assembly — no second reader wiring. Shape contracts are
// enforced at consume time: `snapshots` through readSnapshotsForRouting (the
// services build only reads arrays), the others as registered.
const defaultResolveReaders = {
  providerHealthState: null,
  // W4/BET-1536: the endpoint register's routing snapshot + the engine
  // itself (the W8 last-resort probe + self-doubt alarm in
  // defaultResolveModel). Null → routing runs with no endpoint-health
  // context and no recovery hook, exactly as before S4.
  endpointHealthSnapshot: null,
  endpointHealth: null,
  snapshots: null,
  endpointSummary: null,
  pacing: null,
};

export function setDefaultResolveReaders(readers = {}) {
  for (const k of Object.keys(defaultResolveReaders)) {
    if (readers[k] !== undefined) defaultResolveReaders[k] = readers[k];
  }
}

/**
 * BET-1535 (W0): normalize the registered snapshots reader into the ARRAY
 * buildRoutingServices consumes. `buildRoutingServices` reads `deps.snapshots`
 * only through `Array.isArray(...)` guards (and `accountsFromSnapshots`
 * likewise), so a function-valued reader reads as ABSENT — the exact inert
 * wiring this fix closes. delegate's own wiring calls its reader first
 * (`quota = listSnapshots()`); this helper gives the registration the same
 * contract. A reader that rejects, or resolves to a non-array, degrades to an
 * empty array — never an exception, never a silent no-op.
 *
 * @param {Function|Array|null|undefined} reader — the registered `snapshots`
 *   entry: either the live reader function (called once per resolution) or an
 *   already-resolved array (passthrough).
 * @returns {Promise<Array<object>>} usage snapshots for the services build
 */
export async function readSnapshotsForRouting(reader) {
  if (typeof reader === "function") {
    try {
      const out = (await reader()) ?? [];
      return Array.isArray(out) ? out : [];
    } catch {
      return [];
    }
  }
  return Array.isArray(reader) ? reader : [];
}

function noQualifyingModelError(taskClass, tier, why) {
  const err = new Error(`no qualifying model for ${taskClass} (${tier} band): ${why}`);
  err.code = NO_QUALIFYING_MODEL;
  err.taskClass = taskClass;
  err.tier = tier;
  return err;
}

/**
 * Pure strict-mode check over `chooseSubagentModel(..., {withTrace:true})`'s
 * `{ model, trace }`: a reason string when the result does not qualify for the
 * class's band, else null. A null model, a widened band (the router fell back
 * to a neighbouring tier because the target was empty) and a winner whose
 * quality tier is below the requested band all refuse.
 */
export function strictBandRefusal(routed, tier) {
  if (!routed?.model) return "no model qualified";
  const trace = routed.trace;
  if (trace?.target?.widened === true) return "the band is empty (the router would widen it)";
  const q = trace?.winner?.quality;
  const winnerTier = tierForScore(q && q.known ? q.score : undefined);
  if (tierRank(winnerTier) < tierRank(TIER_TO_ROUTER_TIER[tier])) return "the winner is below the band";
  return null;
}

/**
 * Default model resolver: pick the CHEAPEST model satisfying the class tier
 * through the existing router. Reuses the same inputs delegate.mjs builds
 * (routable catalogue + RoutingServices), but FORCES the §12.3 tier via a
 * per-agent routing directive, so an ambient (nano) or digest/suggest (mid)
 * step is never up-routed by the user's own modelRouting and never hardcodes a
 * model id. Returns the structured {providerID, modelID} (or null → box
 * default, which chooseSubagentModel returns when nothing survives).
 *
 * BET-1535 (S3): a no-healthy-endpoint verdict is NOT null — it THROWS the
 * router's typed error so runOnce fails the run instead of dispatching on the
 * box default (the very endpoint the verdict refused).
 *
 * BET-1537 (S5, W6): `excludeEndpointKeys` — endpointKeys THIS operation
 * already ran on (the failover exclusion set). Filtering the CANDIDATE
 * CATALOGUE is the whole mechanism: the router cannot pick what is not a
 * candidate, so no new exclusion state, no router change, no second health
 * overlay to keep in sync.
 */
export async function defaultResolveModel(
  { taskClass, tier, meta, configGet, excludeEndpointKeys = [] },
  // Test seams: the routable catalogue reader and the router wrapper.
  { listModels = listRoutableModels, route = chooseSubagentModel } = {},
) {
  const nowMs = Date.now();
  let cfg = {};
  if (typeof configGet === "function") {
    try {
      cfg = (await configGet()) ?? {};
    } catch {
      cfg = {};
    }
  }
  const policy = (cfg && cfg.modelRouting) || {};
  const agent = `background:${taskClass}`;
  // Force the class tier; never let the user's own perAgent/preset override it.
  // A `cheapest` class also forces the economy ordering (within the band the cheapest endpoint wins, where the other
  // presets put the highest-quality one first), whatever preset the user runs.
  const forcedPolicy = {
    ...policy,
    ...(meta?.cheapest === true ? { preset: "economy" } : {}),
    perAgent: { ...(policy.perAgent ?? {}), [agent]: TIER_TO_ROUTER_TIER[tier] },
  };

  let catalog = [];
  try {
    catalog = (await listModels("sub", cfg)) ?? [];
  } catch {
    catalog = [];
  }
  const exclusions = Array.isArray(excludeEndpointKeys) ? excludeEndpointKeys.filter((k) => typeof k === "string" && k) : [];
  if (exclusions.length > 0) {
    const dropped = new Set(exclusions);
    catalog = catalog.filter((m) => !dropped.has(endpointKey(m)));
  }

  // BET-1535 (W0) reader shapes must match buildRoutingServices' contracts:
  // `snapshots` is consumed as an ARRAY (delegate calls its reader first —
  // `quota = listSnapshots()` — and passes the array), so a function-valued
  // reader is CALLED here via readSnapshotsForRouting and a failure degrades
  // to an empty array (never an inert function silently read as absent). The
  // other readers are consumed as functions/state objects and pass through as
  // registered.
  const quota = await readSnapshotsForRouting(defaultResolveReaders.snapshots);

  let services = null;
  try {
    services = await buildRoutingServices(cfg, {
      catalogIndex: { lookupModel, matchModel, allModels },
      endpoints: catalog,
      snapshots: quota,
      providerHealthState: defaultResolveReaders.providerHealthState,
      endpointHealthSnapshot: defaultResolveReaders.endpointHealthSnapshot,
      endpointSummary: defaultResolveReaders.endpointSummary,
      pacing: defaultResolveReaders.pacing,
    }, nowMs);
  } catch {
    services = null; // degraded → router routes on absent context (box default)
  }

  // Strict classes (rule/skill work) never take a widened band, a below-band
  // winner or the box default: every one of those is a typed refusal.
  const strict = meta?.strict === true;
  const nullOrRefuse = (why) => {
    if (strict) throw noQualifyingModelError(taskClass, tier, why);
    return null;
  };

  try {
    const routed = route({
      incumbent: null,
      catalog,
      policy: forcedPolicy,
      agent,
      nowMs,
      contextTokens: meta?.contextBudget ?? undefined,
      services,
      ...(strict ? { withTrace: true } : {}),
    });
    const chosen = strict ? routed.model : routed;
    if (strict) {
      const why = strictBandRefusal(routed, tier);
      if (why) throw noQualifyingModelError(taskClass, tier, why);
    }
    // BET-1388 (§12.1 / §13.3): attach the catalogue's pricing data (`cost`) to
    // the resolved model so the budget can price the turn. chooseSubagentModel
    // returns a provider/model id only; the run does not need cost, but the
    // spend meter prices on it. Unknown → the model is unpriceable (prices 0).
    if (chosen && chosen.providerID && chosen.modelID) {
      const priced = catalog.find(
        (x) => x && x.providerID === chosen.providerID && x.id === chosen.modelID,
      );
      if (priced && priced.cost) return { ...chosen, cost: priced.cost };
    }
    return chosen;
  } catch (e) {
    // BET-1535 (S3): the typed verdict propagates to runOnce — it fails the
    // run. Everything else is a resolution failure → null (box default), as
    // before.
    if (e?.code === NO_QUALIFYING_MODEL) throw e;
    if (e?.code !== "no-healthy-endpoint") return nullOrRefuse("model resolution failed");
    // W8 anti-brick (BET-1536): ONE bounded last-resort probe against the
    // least-recently-failed excluded endpoint before failing the run; a pass
    // lifts the exclusion and the resolution retries once. The final
    // fail-closed raises the self-doubt alarm when every drop was a health
    // drop — the health model may simply be wrong.
    const engine = defaultResolveReaders.endpointHealth ?? null;
    if (engine && typeof engine.lastResortRecovery === "function") {
      let recovered = false;
      try {
        recovered = await engine.lastResortRecovery(e.excluded);
      } catch {
        recovered = false;
      }
      if (recovered) {
        try {
          // One re-resolution with fresh readers (the lifted exclusion must be
          // visible to the router — services are rebuilt inside). The
          // operation's own exclusion set still applies: the endpoints this
          // operation already failed on do not re-enter.
          return await defaultResolveModel({ taskClass, tier, meta, configGet, excludeEndpointKeys }, { listModels, route });
        } catch (e2) {
          if (e2?.code === NO_QUALIFYING_MODEL) throw e2;
          if (e2?.code !== "no-healthy-endpoint") return nullOrRefuse("model resolution failed");
          if (e2.healthOnly === true && typeof engine.raiseSelfDoubtAlarm === "function") {
            try {
              await engine.raiseSelfDoubtAlarm({ excluded: e2.excluded, reason: e2.message });
            } catch { /* never break the refusal on the alarm */ }
          }
          throw e2;
        }
      }
    }
    if (e.healthOnly === true && engine && typeof engine.raiseSelfDoubtAlarm === "function") {
      try {
        await engine.raiseSelfDoubtAlarm({ excluded: e.excluded, reason: e.message });
      } catch { /* never break the refusal on the alarm */ }
    }
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Reaper (§3.1): sweep orphaned background sessions every 10 min.
// ---------------------------------------------------------------------------

/**
 * The age of a session (epoch ms created), for reaping. Unknown → null (the
 * reaper never reaps a session it cannot date — safe default).
 */
export function sessionCreatedMs(session) {
  const t = session?.time;
  if (t && typeof t === "object") {
    if (typeof t.created === "number") return t.created;
    if (typeof t.updated === "number") return t.updated;
  }
  if (typeof session?.time === "number") return session.time;
  if (typeof session?.created === "number") return session.created;
  return null;
}

/**
 * Pure reaper selection: sessions Manta created for itself (they carry the internal marker) with the given title prefix
 * (default `knowledge:`) that are older than `maxAgeMs` and NOT in the active set. Returns the session ids to delete.
 * The title alone never makes a session deletable: a chat of the user's that happens to start with the prefix is not Manta's.
 */
export function selectReapCandidates({
  sessions = [],
  activeSet = [],
  nowMs = Date.now(),
  maxAgeMs = REAPER_MAX_AGE_MS,
  prefix = KNOWLEDGE_TITLE_PREFIX,
} = {}) {
  const active = new Set(Array.isArray(activeSet) ? activeSet : []);
  const cut = nowMs - maxAgeMs;
  const doomed = [];
  for (const s of Array.isArray(sessions) ? sessions : []) {
    const id = s?.id;
    if (!id) continue;
    const title = typeof s?.title === "string" ? s.title : "";
    if (!title.startsWith(prefix)) continue;
    if (s?.metadata?.manta?.internal !== true) continue; // not stamped by Manta: someone's own chat, never reaped
    if (active.has(id)) continue;
    const ts = sessionCreatedMs(s);
    if (ts == null || ts >= cut) continue; // recent, or undatable → not an orphan
    doomed.push(id);
  }
  return doomed;
}

/**
 * The reaper, as a poller. `listSessions` + `deleteSession` default to the
 * injected `oc`; construction is injected I/O only. `tick()` sweeps once;
 * `start()` runs it on the 10-min cadence via the shared startPoller (inFlight
 * guard + timer.unref()). First tick is NOT immediate — nothing to sweep at
 * boot that isn't already handled, and the interval is the contract.
 */
export function createEphemeralReaper({
  oc,
  activeStore = activeSessionsStore,
  listSessions,
  deleteSession,
  now = () => Date.now(),
  poller = startPoller,
  intervalMs = REAPER_INTERVAL_MS,
  maxAgeMs = REAPER_MAX_AGE_MS,
  prefix = KNOWLEDGE_TITLE_PREFIX,
} = {}) {
  const list = listSessions ?? oc?.listSessions;
  const del = deleteSession ?? oc?.deleteSession;
  if (typeof list !== "function" || typeof del !== "function") {
    throw new Error("createEphemeralReaper requires listSessions + deleteSession (or an oc client)");
  }

  async function tick() {
    let sessions = [];
    let active = new Set();
    try {
      sessions = (await list()) ?? [];
    } catch {
      sessions = [];
    }
    try {
      const payload = await activeStore.load();
      active = new Set(Array.isArray(payload?.activeEphemeral) ? payload.activeEphemeral : []);
    } catch {
      active = new Set();
    }
    const doomed = selectReapCandidates({
      sessions,
      activeSet: [...active],
      nowMs: now(),
      maxAgeMs,
      prefix,
    });
    for (const id of doomed) {
      try {
        await del(id);
      } catch {
        /* a failed delete is retried next sweep */
      }
    }
    return doomed;
  }

  return {
    tick,
    start() {
      return poller(tick, { intervalMs, label: "backgroundEphemeralReaper", immediate: false });
    },
  };
}

/** Convenience: build + start the reaper; returns the poller handle ({ stop }). */
export function startEphemeralReaper(deps) {
  return createEphemeralReaper(deps).start();
}


// ---------------------------------------------------------------------------
// Usable models (2026-09-25 audit). A background turn that goes out with NO
// model falls back to an agent's default — which once sat on an exhausted plan
// for 11 hours while the usage poller already knew. These helpers answer "which
// of these can take a turn right now?" from the SAME live readers the router uses.
// ---------------------------------------------------------------------------

export async function buildLiveRouting(configGet, nowMs) {
  let cfg = {};
  if (typeof configGet === "function") {
    try {
      cfg = (await configGet()) ?? {};
    } catch {
      cfg = {};
    }
  }
  let catalog = [];
  try {
    catalog = (await listRoutableModels("sub", cfg)) ?? [];
  } catch {
    catalog = [];
  }
  const quota = await readSnapshotsForRouting(defaultResolveReaders.snapshots);
  let services = {};
  try {
    services = (await buildRoutingServices(cfg, {
      catalogIndex: { lookupModel, matchModel, allModels },
      endpoints: catalog,
      snapshots: quota,
      providerHealthState: defaultResolveReaders.providerHealthState,
      endpointHealthSnapshot: defaultResolveReaders.endpointHealthSnapshot,
      endpointSummary: defaultResolveReaders.endpointSummary,
      pacing: defaultResolveReaders.pacing,
    }, nowMs)) ?? {};
  } catch {
    services = {};
  }
  return { cfg, catalog, services };
}

export function parseModelRef(ref) {
  if (ref && typeof ref === "object" && typeof ref.providerID === "string") {
    const modelID = ref.modelID ?? ref.id;
    return typeof modelID === "string" && modelID ? { providerID: ref.providerID, id: modelID } : null;
  }
  if (typeof ref !== "string") return null;
  const i = ref.indexOf("/");
  return i > 0 && i < ref.length - 1 ? { providerID: ref.slice(0, i), id: ref.slice(i + 1) } : null;
}

/**
 * Usability of each candidate right now. `candidates` = "provider/model"
 * strings or {providerID, modelID}; omitted → the whole routable catalogue.
 * Each row: { model, usable, reason, resetsAt } (resetsAt epoch ms or null).
 */
export async function usableModelsNow({ candidates, configGet, nowMs = Date.now(), live } = {}) {
  const { catalog, services } = live ?? (await buildLiveRouting(configGet, nowMs));
  const list = Array.isArray(candidates) && candidates.length > 0
    ? candidates.map(parseModelRef).filter(Boolean).map((c) =>
      catalog.find((m) => m?.providerID === c.providerID && m?.id === c.id) ?? c)
    : catalog;
  return list.map((c) => modelUsability(c, services, nowMs));
}

export function describeUnusable(row) {
  const when = typeof row?.resetsAt === "number" && Number.isFinite(row.resetsAt)
    ? ` until ${new Date(row.resetsAt).toISOString()}`
    : "";
  return `${row?.model ?? "model"} is unavailable (${row?.reason ?? "unusable"})${when}`;
}
