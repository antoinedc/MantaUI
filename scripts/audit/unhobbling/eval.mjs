#!/usr/bin/env node
// Before/after eval of the prompt changes proposed in docs/audits/unhobbling-2026-12.md. --run costs money;
// it starts an isolated OpenCode with an eval-only direct-provider meter on the disposable VM.
//
//   node scripts/audit/unhobbling/eval.mjs                   # the plan and the spend estimate; no model call (default)
//   node scripts/audit/unhobbling/eval.mjs --verify-tasks    # each coding task's real tests fail at the parent commit and pass at the fix; no model call
//   node scripts/audit/unhobbling/eval.mjs --run --model anthropic/claude-sonnet-5-5 --judge-model openai/<model> --max-usd 45 [--repeats 2] [--only R1,C1] [--out results.json]
//
// The judge must be a different provider than the model that runs the tasks (a different model family scores the work);
// the run refuses otherwise. Every run is checked against the spend cap BEFORE it starts; the cap stops the whole eval.

import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { createBudget, estimateSpend } from "./evalCore.mjs";
import { runEval } from "./harness.mjs";
import { createCodingRunner, createJudge, createResearchRunner, createRoutingRunner } from "./runners.mjs";
import { ROOT, VARIANTS } from "./variants.mjs";
import { meteredModels, startProviderMeter } from "./providerMeter.mjs";
import { startSandbox } from "../../opencode-v2/sandbox.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const exec = promisify(execFile);
const args = process.argv.slice(2);
const flag = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
const has = (n) => args.includes(n);

const tasks = (await readFile(join(HERE, "tasks.jsonl"), "utf-8")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
const only = flag("--only")?.split(",");
const selected = only ? tasks.filter((t) => only.includes(t.id)) : tasks;
const repeats = Number(flag("--repeats") ?? 2);

// What one run of a kind costs (USD): low / mid / high, assumptions for a Sonnet-class model at list price. A routing task is
// 4–14 one-shot calls of ~4 K tokens in; a coding task is a 20–60 step agent session on a repo with an 87 K-token AGENTS.md
// (mostly cache reads); a research task is a few web fetches. The judge is one call of 2–8 K tokens per run.
const PER_RUN = { routing: { low: 0.06, mid: 0.15, high: 0.3 }, coding: { low: 0.5, mid: 1.2, high: 3 }, research: { low: 0.4, mid: 1.0, high: 2.5 } };
const JUDGE = { low: 0.02, mid: 0.05, high: 0.12 };

function plan() {
  const byKind = {};
  for (const t of selected) byKind[t.kind] = (byKind[t.kind] ?? 0) + VARIANTS.length * repeats;
  const rows = Object.entries(byKind).map(([kind, runs]) => ({ kind, runs }));
  const e = estimateSpend(rows, PER_RUN, JUDGE);
  console.log(`tasks: ${selected.map((t) => t.id).join(" ")}  variants: ${VARIANTS.join(", ")}  repeats: ${repeats}  runs: ${rows.reduce((a, r) => a + r.runs, 0)}`);
  for (const r of rows) console.log(`  ${r.kind}: ${r.runs} runs`);
  console.log(`estimated spend (runs + judge): low $${e.low.toFixed(2)}  central $${e.mid.toFixed(2)}  high $${e.high.toFixed(2)}`);
  if (e.high > 50) console.log("the high case is above $50: run the cheap kinds first (--only R1,R2,R3,R4), then the others, and keep --max-usd at the cap you accept");
  return e;
}

const sh = async (cmd, a, o = {}) => {
  try {
    const r = await exec(cmd, a, { cwd: o.cwd ?? ROOT, timeout: o.timeoutMs ?? 120_000, maxBuffer: 64 * 1024 * 1024, uid: o.uid, gid: o.gid });
    return { code: 0, stdout: r.stdout, stderr: r.stderr };
  } catch (e) {
    if (typeof e.code === "number") return { code: e.code, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
    throw e; // a timeout or a missing binary is not "the tests failed"
  }
};
const git = async (a) => {
  const r = await sh("git", a);
  if (r.code !== 0) throw new Error(`git ${a.slice(0, 3).join(" ")} failed: ${r.stderr.slice(0, 200)}`);
  return r;
};
const readFileAtSha = async (sha, f) => (await git(["show", `${sha}:${f}`])).stdout;

async function verifyTasks() {
  const base = join(process.env.EVAL_TMP ?? tmpdir(), `unhobbling-verify-${process.pid}`);
  await mkdir(base, { recursive: true });
  let bad = 0;
  for (const t of selected.filter((x) => x.kind === "coding")) {
    const dir = join(base, t.id);
    await git(["worktree", "add", "--detach", dir, `${t.sha}^`]);
    try {
      await sh("ln", ["-s", `${ROOT}/node_modules`, `${dir}/node_modules`]);
      for (const f of t.hiddenTests) await writeFile(join(dir, f), await readFileAtSha(t.sha, f));
      const before = await sh("node", ["--import", "./scripts/testSandbox.mjs", "--test", ...t.hiddenTests], { cwd: dir, timeoutMs: 300_000 });
      await git(["-C", dir, "checkout", "--quiet", "--force", t.sha]);
      const after = await sh("node", ["--import", "./scripts/testSandbox.mjs", "--test", ...t.hiddenTests], { cwd: dir, timeoutMs: 300_000 });
      const ok = before.code !== 0 && after.code === 0;
      if (!ok) bad++;
      const tail = (r) => r.stdout.split("\n").filter((l) => /^# (pass|fail)/.test(l)).join(" ");
      console.log(`${ok ? "ok  " : "BAD "} ${t.id} ${t.sha.slice(0, 8)}: at parent + tests → exit ${before.code} (${tail(before)}); at the fix → exit ${after.code} (${tail(after)})`);
    } finally {
      await git(["worktree", "remove", "--force", dir]);
    }
  }
  await rm(base, { recursive: true, force: true });
  if (bad > 0) {
    console.error(`${bad} coding task(s) are not fail-to-pass: fix the task before running the eval`);
    process.exit(1);
  }
}

async function run() {
  const modelArg = flag("--model");
  const judgeArg = flag("--judge-model");
  const maxUsd = Number(flag("--max-usd"));
  if (!modelArg || !judgeArg || !Number.isFinite(maxUsd)) throw new Error("--run needs --model provider/model, --judge-model provider/model and --max-usd N");
  const split = (s) => {
    const i = s.indexOf("/");
    if (i <= 0) throw new Error(`"${s}" must look like provider/model`);
    return { providerID: s.slice(0, i), modelID: s.slice(i + 1) };
  };
  const model = split(modelArg);
  const judgeModel = split(judgeArg);
  if (model.providerID === judgeModel.providerID) throw new Error("the judge must come from a different provider (model family) than the model that runs the tasks");
  if (modelArg !== meteredModels[0] || judgeArg !== meteredModels[1]) throw new Error(`meter supports ${meteredModels.join(" and ")}`);
  if (!process.env.EVAL_OPENCODE_BIN || !process.env.EVAL_KEY_DIR || !process.env.EVAL_PREPARE_DIR) throw new Error("run on a disposable VM with the isolated OpenCode and worktree wrappers and key directory configured");
  plan();
  const key = async (name) => (await readFile(join(process.env.EVAL_KEY_DIR, name), "utf8")).trim();
  const gateway = await startProviderMeter({ cap: maxUsd, anthropicKey: await key("ANTHROPIC_API_KEY"), openaiKey: await key("OPENAI_API_KEY") });
  let sandbox;
  const work = join(process.env.EVAL_TMP ?? tmpdir(), `unhobbling-${Date.now()}`);
  try {
  const providerOption = (id) => ({ settings: { apiKey: "eval-meter", baseURL: `${gateway.url}/${id}/v1` } });
  sandbox = await startSandbox({ binary: process.env.EVAL_OPENCODE_BIN, config: {
    model: modelArg, enabled_providers: ["anthropic", "openai"],
    providers: {
      anthropic: {
        ...providerOption("anthropic"),
        // 2.0.30's native adapter auto-adds block_binding and its beta header on Claude 5.1+.
        // This eval meter deliberately calls the public API without beta headers.
        models: { [model.modelID]: { compatibility: { supportsThinkingBlockBinding: false } } },
      },
      openai: providerOption("openai"),
    },
    permission: { "*": "allow", question: "deny", external_directory: "deny" },
  } });
  process.env.MANTA_OPENCODE_PASSWORD = sandbox.password;
  process.env.MANTA_STATE_HOME = join(work, "state");
  process.env.HOME = sandbox.root + "/home"; // the one-shot helper expands '~' on the client
  const oc = await import("../../../src/server/opencode.mjs");
  oc._setApiBase(sandbox.url);
  await mkdir(join(work, "empty"), { recursive: true });
  const permissions = { uid: 65534, gid: 65534 }; // nobody:nogroup on the Freestyle Ubuntu image
  const prepare = async (dir) => {
    if ((await sh(process.env.EVAL_PREPARE_DIR, [dir])).code !== 0) throw new Error("could not prepare isolated task directory");
  };
  await prepare(join(work, "empty"));
  const cases = (await readFile(join(ROOT, "docs", "agents", "lead-routing-eval.jsonl"), "utf-8")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const runnerSh = async (cmd, a, o) => {
    if (cmd === "ln") await prepare(dirname(a.at(-1)));
    return sh(cmd, a, { ...o, ...permissions });
  };
  const writeHiddenTest = async (file, text) => {
    const written = await sh("node", ["-e", 'require("node:fs").writeFileSync(process.argv[1], process.argv[2])', file, text], permissions);
    if (written.code !== 0) throw new Error("could not install hidden test in the isolated worktree");
  };
  const runners = {
    routing: createRoutingRunner({ oc, model, cases, priceOf: () => ({ in: 2, out: 10 }) }),
    coding: createCodingRunner({ oc, model, sh: runnerSh, git, tmpRoot: work, root: ROOT, readFileAtSha, writeFile: writeHiddenTest }),
    research: createResearchRunner({ oc, model, emptyDir: join(work, "empty") }),
  };
  const metered = async (call) => {
    const before = gateway.meter.spent;
    try { return { result: await call(), usd: gateway.meter.spent - before }; }
    catch (e) { e.usd = gateway.meter.spent - before; throw e; }
  };
  const judge = createJudge({ oc, model: judgeModel });
  let smokeUsd = 0;
  if (has("--preflight")) {
    const routing = tasks.find((t) => t.id === "R1");
    const probe = { ...routing, cases: routing.cases.slice(0, 1) };
    try {
      const { result, usd } = await metered(() => runners.routing(probe, VARIANTS[0]));
      if (usd <= 0 || result.artifact.endsWith("got unparseable")) throw new Error("Anthropic routing reply was unmetered or unusable");
      console.log(`Smoke: Anthropic ${probe.id}, one case and one repeat: ${result.artifact.trim()} ($${usd.toFixed(5)})`);
      const fixture = {
        kind: "research", prompt: "What is 2 + 2?", key: ["The answer is 4."],
      };
      const verdict = await metered(() => judge({ id: "smoke", artifact: "The answer is 4." }, fixture));
      if (verdict.usd <= 0) throw new Error("OpenAI judge reply was not metered");
      console.log(`Smoke: OpenAI judge returned ${verdict.result.score}/10 ($${verdict.usd.toFixed(5)})`);
    } finally {
      smokeUsd = gateway.meter.spent;
      console.log(`Smoke spend: $${smokeUsd.toFixed(5)}; up to $${gateway.meter.unconfirmed.toFixed(5)} more unconfirmed`);
    }
  }
  const budget = createBudget(maxUsd);
  budget.add(smokeUsd);
  const out = await runEval({
    tasks: selected,
    variants: VARIANTS,
    repeats,
    budget,
    estimate: (t) => PER_RUN[t.kind].high + JUDGE.high + gateway.meter.unconfirmed,
    run: async (t, v, n) => {
      const { result, usd } = await metered(() => runners[t.kind](t, v, n));
      return { ...result, usage: { ...result.usage, usd } };
    },
    judge: async (item, task) => {
      const { result, usd } = await metered(() => judge(item, task));
      return { ...result, usd };
    },
    log: (l) => console.log(l),
  });
  console.log(`\n${out.table}\n\nspent $${gateway.meter.spent.toFixed(2)} of $${maxUsd}; up to $${gateway.meter.unconfirmed.toFixed(2)} more unconfirmed${out.stoppedBy ? `\nSTOPPED EARLY: ${out.stoppedBy} — the table covers only the runs that happened` : ""}`);
  if (out.leaks.length > 0) console.log(`Masked variant words in ${out.leaks.length} artifact(s) before judging.`);
  if (flag("--out")) await writeFile(flag("--out"), JSON.stringify({ model: modelArg, judge: judgeArg, repeats, results: out.results, noise: out.agg.noise, smokeUsd, spent: gateway.meter.spent, unconfirmed: gateway.meter.unconfirmed, stoppedBy: out.stoppedBy }, null, 2));
  process.exitCode = out.stoppedBy ? 2 : 0;
  } finally {
    gateway.close();
    try { await sandbox?.stop(); }
    finally { await rm(work, { recursive: true, force: true }); }
  }
}

if (has("--verify-tasks")) await verifyTasks();
else if (has("--run")) await run();
else plan();
