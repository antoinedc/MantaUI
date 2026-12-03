// Fixed synthetic fixture controller, called by the local human helper. No
// activation method is registered as an agent tool or generic HTTP endpoint.
import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:net";
import { mkdir, readFile, writeFile, rename, unlink, lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { statePath } from "../../shared/paths.mjs";
import { SLUG_RE } from "../knowledge/identity.mjs";
import { git } from "./snapshots.mjs";
import { refuse } from "./errors.mjs";
import { fixtureHtml, PLAN, HARNESS_HASH, sha256, validateVerification, BEGIN, END } from "../../../scripts/request-pilot/fixture.mjs";
import { identity, alive } from "../../../scripts/request-pilot/workers.mjs";

const script = (name) => fileURLToPath(new URL(`../../../scripts/request-pilot/${name}.mjs`, import.meta.url));
const exec = promisify(execFile);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const mint = (prefix) => `${prefix}_${randomUUID()}`;
async function saveJson(path, data) { await writeFile(`${path}.tmp`, JSON.stringify(data), { mode: 0o600 }); await rename(`${path}.tmp`, path); }
async function readJson(path) { return JSON.parse(await readFile(path, "utf8")); }
async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((e) => e ? reject(e) : resolve()));
  return port;
}
function evidenceFor(store, request) {
  const rows = []; let cursor = null;
  do { const page = store.evidence({ request, cursor, limit: 50 }); rows.push(...page.items.map((r) => r.item)); cursor = page.nextCursor; } while (cursor);
  return rows;
}

export function createFixtureController({ store, delivery, registerProject, root = statePath("requests", "fixtures"), projectsRoot = join(homedir(), "projects"), now = Date.now, checkpoint }) {
  const journal = delivery.journal;
  const freshnessCache = new Map();
  const freshMs = 60_000;
  async function target(id) {
    if (!/^target_[a-f0-9-]+$/.test(id)) refuse("not_found", "Test target not found", 404);
    const descriptor = journal.get("target", id);
    if (!descriptor || descriptor.environment !== "test" || descriptor.harnessHash !== HARNESS_HASH || descriptor.planHash !== PLAN.hash) refuse("unavailable", "The registered fixture harness is unavailable or changed", 503);
    if ((await lstat(descriptor.runnerRoot)).isSymbolicLink() || !same(await readJson(join(descriptor.runnerRoot, "descriptor.json")), descriptor)) refuse("changed", "The fixture descriptor changed", 409);
    return descriptor;
  }
  async function withLease(desc, fn) {
    const previous = journal.get("lease", desc.targetId);
    if (previous && !previous.released && await alive(previous)) refuse("OPERATION_PENDING", "This target has an active operator/verification lease", 409);
    for (const run of journal.rows("activation").filter((r) => r.manifest?.targetId === desc.targetId && ["sending", "unknown"].includes(r.state))) {
      const worker = await readJson(join(desc.runnerRoot, `${run.operationId}.json`));
      if (worker.state !== "completed" && await alive(worker.worker)) refuse("OPERATION_PENDING", "The activation worker still owns the lease", 409);
    }
    for (const run of journal.rows("verifier").filter((r) => r.targetId === desc.targetId && r.state === "running")) {
      let worker;
      try { worker = await readJson(join(desc.runnerRoot, `${run.runId}.json`)); } catch (e) { if (e.code !== "ENOENT") throw e; }
      if (worker?.state === "running" && await alive(worker.worker)) refuse("OPERATION_PENDING", "The independent verifier still owns the lease", 409);
    }
    // A DB compare-and-set, not a stale-file unlink race between server and CLI.
    const lease = { targetId: desc.targetId, pid: process.pid, started: await identity(process.pid), token: mint("lease"), expiresAt: now() + 60_000 };
    journal.transaction(() => {
      if (!same(journal.get("lease", desc.targetId), previous)) refuse("OPERATION_PENDING", "The fixture lease changed", 409);
      journal.put("lease", desc.targetId, lease);
    });
    // Upgrade old file leases only when their original owner is provably gone.
    const legacy = join(desc.runnerRoot, "controller.lock");
    try { const old = await readJson(legacy); if (await alive(old)) refuse("OPERATION_PENDING", "The previous controller still owns the lease", 409); await unlink(legacy); }
    catch (e) { if (e.code !== "ENOENT") { journal.put("lease", desc.targetId, { ...lease, released: true }); throw e; } }
    try { return await fn(lease); }
    finally { if (journal.get("lease", desc.targetId)?.token === lease.token) journal.put("lease", desc.targetId, { ...lease, released: true }); }
  }
  function checkLease(desc, lease) {
    const current = journal.get("lease", desc.targetId);
    if (!current || current.token !== lease.token || current.released || now() >= current.expiresAt) refuse("START_UNKNOWN", "The fixture verification lease expired or changed", 503);
  }
  async function manifest(desc) {
    const response = await fetch(`${desc.baseUrl}/version`, { redirect: "error", signal: AbortSignal.timeout(2000) });
    if (!response.ok) throw new Error("The test target manifest is unavailable");
    const value = await response.json();
    if (value.targetId !== desc.targetId) throw new Error("A foreign process occupies the registered fixture port");
    return value;
  }
  async function ensureServer(desc) {
    try { await manifest(desc); return; } catch (e) {
      // Only a refused connection proves there is no server. A 503/foreign
      // process is not permission to start a second listener or change ports.
      if (e.cause?.code !== "ECONNREFUSED") throw e;
    }
    const child = spawn(process.execPath, [script("serve"), desc.runnerRoot], { stdio: "ignore", detached: true });
    journal.put("server", desc.targetId, { pid: child.pid, targetId: desc.targetId });
    child.unref();
    await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    for (let i = 0; i < 30; i++) {
      try { await manifest(desc); return; } catch (e) {
        if (i === 29) throw e;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  }
  async function verify(desc, deployment, build, lease) {
    const pending = journal.rows("verifier").find((r) => r.targetId === desc.targetId && r.deploymentEvidenceId === deployment.id && r.state === "running");
    const runId = pending?.runId ?? mint("verify"), attemptId = pending?.attemptId ?? mint("att"), at = pending?.at ?? now();
    journal.put("verifier", runId, { runId, attemptId, at, actor: "fixture-verifier", state: "running", targetId: desc.targetId, deploymentEvidenceId: deployment.id, lease });
    try {
    // Actual separate process exit/stdout, not a model's nominated JSON.
    checkLease(desc, lease);
    let result;
    let worker;
    if (pending) {
      try { worker = await readJson(join(desc.runnerRoot, `${runId}.json`)); } catch (e) { if (e.code !== "ENOENT") throw e; }
      if (worker?.state === "completed") {
        if (!Number.isSafeInteger(worker.completedAt) || worker.completedAt > pending.lease.expiresAt) throw new Error("The recovered check run outlived its original lease");
        result = worker.result;
      }
      else if (await alive(worker?.worker)) refuse("OPERATION_PENDING", "The verifier is still running", 409);
      else if (worker && worker.state !== "prepared") throw new Error("The verifier ended without a complete output journal");
    }
    if (!result) {
      await saveJson(join(desc.runnerRoot, `${runId}.json`), { state: "prepared", runId, deploymentEvidenceId: deployment.id, buildId: build.buildId, at });
      const { stdout } = await exec(process.execPath, ["--max-old-space-size=64", script("verify"), desc.runnerRoot, runId], { timeout: 10_000, maxBuffer: 128 * 1024 });
      result = JSON.parse(stdout);
    }
    const expected = deployment.payload.deployed;
    await checkpoint?.("verification-output");
    validateVerification(result);
    if (result.actor !== "fixture-verifier" || result.pid === process.pid || result.observations.some((o) => !o.outputSha256 || !same(o.beforeManifest, expected) || !same(o.afterManifest, expected)) || !same(result.finalManifest, expected) || !same(await manifest(desc), expected)) throw new Error("The target changed during independent verification");
    const observations = [];
    for (const [i, observation] of result.observations.entries()) {
      const outputReceiptId = `output_${sha256(`${runId}:${observation.criterionId}`)}`;
      const bytes = JSON.stringify(observation.actual);
      const outputPath = join(desc.runnerRoot, `${outputReceiptId}.json`);
      try { await writeFile(outputPath, bytes, { mode: 0o600, flag: "wx" }); }
      catch (e) { if (e.code !== "EEXIST" || sha256(await readFile(outputPath)) !== observation.outputSha256) throw e; }
      if (sha256(bytes) !== observation.outputSha256) throw new Error("Verifier output changed");
      observations.push({ ...observation, outputReceiptId });
      journal.put("output", outputReceiptId, { targetId: desc.targetId, runId, criterionId: PLAN.criterionIds[i], sha256: observation.outputSha256 });
    }
    checkLease(desc, lease);
    const evidence = store.recordEvidence({ request: build.request, requestRevision: build.requestRevision, sourceKey: `fixture-verifier:${runId}`, kind: "verification", summary: "Working on test target; all seeded checks passed", observedAt: at,
      payload: { deploymentEvidenceId: deployment.id, checkPlanId: build.checkPlanId, verifierAttemptId: attemptId, runId, targetId: desc.targetId, ...expected, observations, result: "passed", planHash: PLAN.hash, harnessHash: HARNESS_HASH, expectedDatasetHash: PLAN.expectedDatasetHash, checkedAt: at } });
    journal.put("verifier", runId, { runId, attemptId, actor: "fixture-verifier", state: "completed", targetId: desc.targetId, evidenceId: evidence.id, deploymentEvidenceId: deployment.id, lease, result });
    freshnessCache.set(desc.targetId, { state: "current", at: now(), verificationEvidenceId: evidence.id, manifest: expected });
    return evidence;
    } catch (e) {
      const evidence = store.recordEvidence({ request: build.request, requestRevision: build.requestRevision, sourceKey: `fixture-verifier:${runId}`, kind: "verification", summary: "Independent fixture checks could not establish all pinned criteria", observedAt: at,
        payload: { deploymentEvidenceId: deployment.id, checkPlanId: build.checkPlanId, verifierAttemptId: attemptId, runId, targetId: desc.targetId, ...deployment.payload.deployed, observations: [], result: "unknown", planHash: PLAN.hash, harnessHash: HARNESS_HASH, expectedDatasetHash: PLAN.expectedDatasetHash, checkedAt: at } });
      journal.put("verifier", runId, { runId, attemptId, actor: "fixture-verifier", state: "failed", targetId: desc.targetId, evidenceId: evidence.id, deploymentEvidenceId: deployment.id, lease });
      throw e;
    }
  }
  const api = {
    target,
    freshness(targetId) {
      const current = freshnessCache.get(targetId);
      return !current ? { state: "reconciling" } : now() - current.at > freshMs ? { ...current, state: "stale" } : current;
    },
    async refresh(targetId) {
      try {
        const desc = await target(targetId), bound = journal.get("target-request", targetId);
        if (!bound) return;
        const rows = evidenceFor(store, bound.request).filter((e) => e.requestRevision === bound.requestRevision);
        const verification = rows.filter((e) => e.kind === "verification").at(-1);
        if (!verification || verification.payload.result !== "passed") throw new Error("No current independent verification");
        validateVerification(verification.payload);
        const run = journal.get("verifier", verification.payload.runId);
        if (run?.state !== "completed" || run.evidenceId !== verification.id) throw new Error("The verifier journal isn't complete");
        await api.readTarget({ request: bound.request, requestRevision: bound.requestRevision, targetId });
        for (const observation of verification.payload.observations) {
          const output = journal.get("output", observation.outputReceiptId);
          if (!output || output.runId !== verification.payload.runId || output.criterionId !== observation.criterionId || output.sha256 !== sha256(await readFile(join(desc.runnerRoot, `${observation.outputReceiptId}.json`)))) throw new Error("Verification output is missing or changed");
        }
        const expected = rows.find((e) => e.id === verification.payload.deploymentEvidenceId)?.payload.deployed;
        if (!expected || !same(await manifest(desc), expected)) throw new Error("The serving generation changed");
        const revision = rows.find((e) => e.id === rows.find((e) => e.kind === "build" && e.payload.buildId === expected.buildId)?.payload.revisionEvidenceId);
        const snapshot = journal.rows("snapshot").find((s) => s.snapshotReceiptId === revision?.payload.snapshotReceiptId);
        if (!snapshot) throw new Error("The approved snapshot is missing");
        await delivery.snapshots.validate(snapshot);
        freshnessCache.set(targetId, { state: "current", at: now(), verificationEvidenceId: verification.id, manifest: expected });
      } catch (e) {
        freshnessCache.set(targetId, { state: "stale", at: now(), reason: "The test target or its verification evidence couldn't be confirmed" });
      }
      return api.freshness(targetId);
    },
    async readTarget({ request, requestRevision, targetId }) {
      const desc = await target(targetId), bound = journal.get("target-request", targetId);
      if (!bound || !same(bound.request, request)) refuse("not_found", "Test target not found", 404);
      if (store.detail(request).request.requestRevision !== requestRevision || bound.requestRevision !== requestRevision) refuse("REVISION_CONFLICT", "A newer revision exists. Open the latest request", 409);
      const build = journal.rows("build").filter((b) => b.targetId === targetId && same(b.request, request) && b.requestRevision === requestRevision).at(-1);
      const activation = build && journal.rows("activation").find((a) => a.buildId === build.buildId && a.state === "completed");
      if (!activation) refuse("unavailable", "No confirmed fixture deployment is available", 503);
      const before = await manifest(desc);
      const response = await fetch(`${desc.baseUrl}/`, { redirect: "error", signal: AbortSignal.timeout(2000) });
      if (!response.ok) refuse("unavailable", "The running test target is unavailable", 503);
      const chunks = []; let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) refuse("changed", "The running fixture became too large and wasn't opened", 409);
        chunks.push(Buffer.from(chunk));
      }
      const bytes = Buffer.concat(chunks);
      if (bytes.length > 2 * 1024 * 1024 || !same(before, activation.receipt.deployed) || !same(await manifest(desc), before) || sha256(bytes) !== before.artifactSha256) refuse("changed", "The running fixture changed and wasn't opened", 409);
      if (store.detail(request).request.requestRevision !== requestRevision) refuse("REVISION_CONFLICT", "A newer revision exists. Open the latest request", 409);
      return { bytes, mime: "text/html", manifest: before, checkedAt: now() };
    },
    async beforeReview({ operation, revision }) {
      // Explicit operator-created target/request binding, never project/title
      // heuristics and never a review checkout that already launched.
      const desc = journal.rows("target").find((d) => d.projectSlug === operation.request.projectSlug && journal.get("target-request", d.targetId)?.request.requestId === operation.request.requestId);
      if (!desc) return null;
      const prior = journal.get("fault", operation.request.requestId);
      if (prior) return prior.nominatedRevisionEvidenceId === revision.id ? prior : null;
      const bound = journal.get("target-request", desc.targetId);
      if (bound.requestRevision !== operation.requestRevision) return null;
      const reserved = journal.get("fault-reservation", operation.request.requestId);
      if (reserved && reserved.nominatedRevisionEvidenceId !== revision.id) refuse("OPERATION_PENDING", "The first-review fixture snapshot still needs reconciliation", 409);
      const reservation = reserved ?? { operationId: operation.operationId, nominatedRevisionEvidenceId: revision.id, state: "creating", at: now() };
      journal.put("fault-reservation", operation.request.requestId, reservation);
      const faultOperationId = reservation.operationId, at = reservation.at;
      const checkout = journal.get("review-checkout", `fault-${faultOperationId}`) ?? await delivery.snapshots.prepare({ operation: { operationId: `fault-${faultOperationId}` }, revision });
      const path = join(checkout.directory, "index.html");
      const snapshotInput = journal.rows("snapshot").find((s) => s.snapshotReceiptId === revision.payload.snapshotReceiptId);
      const html = (await delivery.snapshots.html(snapshotInput)).toString();
      if (html.split(BEGIN).length !== 2 || html.split(END).length !== 2) throw new Error("The fixture's first-review fault barrier couldn't find its pure module");
      const fault = `${BEGIN}\nfunction sortRows(rows, direction) { return rows.slice().sort((a,b) => a.total - b.total); }\n${END}`;
      const start = html.indexOf(BEGIN), end = html.indexOf(END) + END.length;
      const mutated = html.slice(0, start) + fault + html.slice(end);
      const currentHtml = await readFile(path, "utf8");
      if (currentHtml !== html && currentHtml !== mutated) refuse("changed", "The interrupted fixture input changed", 409);
      const dirty = await git(checkout.directory, ["status", "--porcelain", "--untracked-files=all", "--ignored"]);
      if (dirty.split("\n").some((line) => line && !/^[ M]{2} index\.html$/.test(line))) refuse("changed", "The interrupted fixture contains foreign input", 409);
      if ((await git(checkout.directory, ["show", "HEAD:index.html"])) !== mutated.trim()) {
        await writeFile(path, mutated);
        await git(checkout.directory, ["add", "index.html"]);
        await git(checkout.directory, ["-c", "user.name=Manta fixture fault", "-c", "user.email=fixture-fault@manta.invalid", "commit", "-qm", "Fixture-only C1: documented descending-order fault before review"]);
      }
      await checkpoint?.("fault-committed");
      const snapshot = await delivery.snapshots.capture({ directory: checkout.directory, key: `fault:${faultOperationId}` });
      const faultEvidence = store.recordEvidence({ request: operation.request, requestRevision: operation.requestRevision, sourceKey: `fault:${faultOperationId}`, kind: "milestone", summary: "Fixture controller injected C1 descending-order fault before Reviewer; not authored by Dev", observedAt: at,
        payload: { type: "fault-injection", actor: "fixture-operator", revisionEvidenceId: revision.id, targetId: desc.targetId, treeSha: snapshot.treeSha } });
      const effective = store.recordEvidence({ request: operation.request, requestRevision: operation.requestRevision, attemptId: revision.attemptId, sourceKey: `fault-revision:${faultOperationId}`, kind: "revision", summary: "C1 immutable fixture snapshot; controller-injected descending-order fault", observedAt: at,
        payload: { repo: revision.payload.repo, revisionEvidenceId: revision.id, commitSha: snapshot.commitSha, treeSha: snapshot.treeSha, snapshotReceiptId: snapshot.snapshotReceiptId, dirty: false, faultEvidenceId: faultEvidence.id, actor: "fixture-operator" } });
      const result = journal.put("fault", operation.request.requestId, { operationId: faultOperationId, nominatedRevisionEvidenceId: revision.id, revision: effective, faultEvidenceId: faultEvidence.id });
      journal.put("fault-reservation", operation.request.requestId, { ...reservation, state: "completed" });
      return result;
    },
    async prepare() {
      if (typeof registerProject !== "function") throw new Error("Fixture project registration isn't wired; nothing was created");
      const targetId = mint("target");
      await mkdir(projectsRoot, { recursive: true });
      const directory = join(projectsRoot, `manta-request-pilot-${targetId.slice(7)}`);
      await mkdir(directory, { mode: 0o700 }); // no overwrite / reuse
      const runnerRoot = join(root, targetId); await mkdir(runnerRoot, { recursive: true, mode: 0o700 });
      await writeFile(join(directory, "index.html"), fixtureHtml({ seed: true }), { flag: "wx" });
      await writeFile(join(directory, "README.md"), "# Synthetic request pilot\nMake the table sort by total both ways. Preserve the REQUEST_PILOT_SORT_BEGIN/END pure sortRows(rows, direction) module and seeded data-row-id/data-total rows. Commit all output before review. No build scripts or dependencies. The trusted check plan is outside this checkout. Only the human operator may activate a reviewed build.\n", { flag: "wx" });
      await git(directory, ["init", "-q"]); await git(directory, ["add", "."]);
      await git(directory, ["-c", "user.name=Manta fixture", "-c", "user.email=fixture@manta.invalid", "commit", "-qm", "Seed isolated request pilot"]);
      const registered = await registerProject(directory);
      if (!SLUG_RE.test(registered?.slug ?? "")) throw new Error("The normal registry didn't register the fixture project");
      const descriptor = { targetId, projectSlug: registered.slug, environment: "test", baseUrl: `http://127.0.0.1:${await freePort()}`, runnerRoot, directory, harnessHash: HARNESS_HASH, planId: PLAN.planId, planHash: PLAN.hash, targetGeneration: 0 };
      await saveJson(join(runnerRoot, "descriptor.json"), descriptor);
      journal.put("target", targetId, descriptor);
      return descriptor;
    },
    async bind({ targetId, request }) {
      const desc = await target(targetId), r = store.detail(request).request;
      if (request.projectSlug !== desc.projectSlug) refuse("not_found", "Test target not found", 404);
      const old = journal.get("target-request", targetId);
      if (old && old.request.requestId !== request.requestId) refuse("REVISION_CONFLICT", "This fixture is already bound to another request", 409);
      const at = old?.at ?? now();
      const evidence = store.recordEvidence({ request, requestRevision: r.requestRevision, sourceKey: `plan:${targetId}:${request.requestId}:${r.requestRevision}`, kind: "check-plan", summary: "Pinned seeded-table checks", observedAt: at, payload: { ...PLAN, requestRevision: r.requestRevision, targetId } });
      journal.put("target-request", targetId, { request, requestRevision: r.requestRevision, checkPlanId: evidence.id, at });
      return evidence;
    },
    async build({ targetId, request, revisionEvidenceId }) {
      const desc = await target(targetId), bound = journal.get("target-request", targetId), r = store.detail(request).request;
      if (!bound || !same(bound.request, request) || bound.requestRevision !== r.requestRevision) refuse("NOT_BOUND", "Bind the pinned check plan before reviewing or building", 403);
      const rows = evidenceFor(store, request).filter((e) => e.requestRevision === r.requestRevision);
      const revision = rows.filter((e) => e.kind === "revision").at(-1);
      const review = rows.filter((e) => e.kind === "review" && e.payload.revisionEvidenceId === revisionEvidenceId).at(-1);
      if (!revision || revision.id !== revisionEvidenceId || review?.payload.verdict !== "approved" || rows.some((e) => e.kind === "finding" && e.status !== "resolved")) refuse("invalid_input", "Only the current independently approved clean tree with no open findings can build");
      const snapshot = journal.rows("snapshot").find((s) => s.snapshotReceiptId === revision.payload.snapshotReceiptId);
      if (!snapshot) refuse("unavailable", "The approved snapshot is unavailable", 503);
      const html = await delivery.snapshots.html(snapshot);
      const artifactSha256 = sha256(html), buildId = `build_${sha256(`${revision.id}:${artifactSha256}:${PLAN.hash}`)}`;
      const previous = journal.get("build", buildId);
      if (previous) return previous;
      const at = now();
      const evidence = store.recordEvidence({ request, requestRevision: r.requestRevision, sourceKey: `build:${buildId}`, kind: "build", summary: "Fixed fixture build from the exact approved snapshot", observedAt: at,
        payload: { revisionEvidenceId, reviewEvidenceId: review.id, buildId, inputTreeSha: snapshot.treeSha, artifactSha256, runnerRunId: mint("buildrun") } });
      return journal.put("build", buildId, { buildId, targetId, request, requestRevision: r.requestRevision, evidenceId: evidence.id, checkPlanId: bound.checkPlanId, revisionEvidenceId, reviewEvidenceId: review.id, html: html.toString("base64"), at,
        manifest: { targetId, buildId, artifactSha256, commitSha: snapshot.commitSha, treeSha: snapshot.treeSha } });
    },
    async run({ targetId, terminal, recovery = null }) {
      const recovering = recovery && journal.rows("activation").find((r) => r.operationId === recovery && r.approval === "confirmed" && r.manifest?.targetId === targetId);
      if (recovering && journal.get("target-runtime", targetId)?.stopped) refuse("unavailable", "The operator stopped this test target", 503);
      if (!recovering && (!terminal?.isTTY || typeof terminal.question !== "function")) refuse("permission", "Fixture activation requires the human operator's interactive terminal", 403);
      const desc = await target(targetId);
      return withLease(desc, async (lease) => {
        const bound = journal.get("target-request", targetId);
        if (!bound) refuse("NOT_BOUND", "No request is bound to this test target", 403);
        const latest = evidenceFor(store, bound.request).filter((e) => e.kind === "revision" && e.requestRevision === bound.requestRevision).at(-1);
        if (!latest) refuse("invalid_input", "No committed fixture revision is ready");
        const build = await api.build({ targetId, request: bound.request, revisionEvidenceId: latest.id });
        if (!build || store.detail(build.request).request.requestRevision !== build.requestRevision) refuse("REVISION_CONFLICT", "No current approved fixture build is ready", 409);
        const key = `${targetId}:${build.request.requestId}:${build.requestRevision}:${build.buildId}`;
        if (recovering && recovering.key !== key) refuse("REVISION_CONFLICT", "The approved recovery build is no longer current", 409);
        if (journal.rows("activation").some((r) => r.manifest?.targetId === targetId && r.key !== key && ["approved", "sending", "unknown"].includes(r.state))) refuse("OPERATION_PENDING", "The previous activation must be reconciled before another build can start", 409);
        let run = journal.get("activation", key);
        if (!run) {
          run = { key, operationId: mint("op"), runnerRunId: mint("runner"), approvalNonce: mint("approval"), attemptId: mint("att"), actor: "fixture-operator", state: "prepared", buildId: build.buildId, at: now() };
          journal.put("activation", key, run); // before asking; crash reuses the same confirmation
        }
        if (run.state === "prepared") {
          const current = store.detail(build.request).request;
          const reply = await terminal.question(`${current.title}\nAsk revision ${build.requestRevision}\nTree ${build.manifest.treeSha}\nBuild ${build.buildId}\nSHA256 ${build.manifest.artifactSha256}\nTest target ${targetId} (${desc.baseUrl})\nThis replaces only this synthetic target, then runs the pinned checks. Type the full build ID to confirm: `);
          if (reply !== build.buildId) refuse("permission", "The human operator did not confirm this exact fixture build", 403);
          if (store.detail(build.request).request.requestRevision !== build.requestRevision) refuse("REVISION_CONFLICT", "The request changed during confirmation", 409);
          const afterConfirm = evidenceFor(store, build.request).filter((e) => e.kind === "revision" && e.requestRevision === build.requestRevision).at(-1);
          if (afterConfirm?.id !== build.revisionEvidenceId) refuse("REVISION_CONFLICT", "The approved tree changed during confirmation", 409);
          await api.build({ targetId, request: build.request, revisionEvidenceId: afterConfirm.id });
          run = { ...run, state: "approved", approval: "confirmed", html: build.html, manifest: { ...build.manifest, operationId: run.operationId } };
          await saveJson(join(desc.runnerRoot, `${run.operationId}.json`), run);
          journal.put("activation", key, run);
        }
        let receipt;
        if (run.state === "approved") {
          checkLease(desc, lease);
          journal.put("activation", key, { ...run, state: "sending" });
          try {
            const { stdout } = await exec(process.execPath, [script("activate"), desc.runnerRoot, run.operationId], { timeout: 5000, maxBuffer: 64 * 1024 });
            receipt = JSON.parse(stdout);
          } catch (e) {
            journal.put("activation", key, { ...run, state: "unknown" });
            throw e;
          }
        } else {
          const worker = await readJson(join(desc.runnerRoot, `${run.operationId}.json`));
          if (worker.state === "approved" && !worker.worker) {
            // Both journals prove the external boundary was never crossed.
            checkLease(desc, lease);
            const { stdout } = await exec(process.execPath, [script("activate"), desc.runnerRoot, run.operationId], { timeout: 5000, maxBuffer: 64 * 1024 });
            receipt = JSON.parse(stdout);
          } else {
          if (worker.state !== "completed") refuse("START_UNKNOWN", "The prior fixture activation is uncertain; it will not be executed again", 503);
          receipt = worker.receipt;
          }
        }
        if (receipt.operationId !== run.operationId || receipt.runnerRunId !== run.runnerRunId || receipt.exitCode !== 0 || !Number.isInteger(receipt.deployed?.targetGeneration)) throw new Error("The fixed activation process receipt could not be confirmed");
        if (!recovering) journal.put("target-runtime", targetId, { stopped: false });
        await ensureServer(desc);
        if (!same(await manifest(desc), receipt.deployed)) throw new Error("The target isn't serving the activated build");
        const deployment = store.recordEvidence({ request: build.request, requestRevision: build.requestRevision, sourceKey: `activation:${run.operationId}`, kind: "deployment", summary: "Deployed to test target; not yet verified", observedAt: run.at,
          payload: { buildEvidenceId: build.evidenceId, targetId, environment: "test", runnerRunId: run.runnerRunId, operationId: run.operationId, operatorAttemptId: run.attemptId, exitCode: 0, deployed: receipt.deployed, receiptId: `runner_${run.runnerRunId}` } });
        journal.put("activation", key, { ...run, state: "completed", receipt, deploymentEvidenceId: deployment.id });
        const latestVerification = evidenceFor(store, build.request).filter((e) => e.kind === "verification" && e.payload.deploymentEvidenceId === deployment.id).at(-1);
        if (latestVerification?.payload.result === "passed" && !journal.rows("verifier").some((r) => r.deploymentEvidenceId === deployment.id && r.state === "running")) {
          await api.refresh(targetId);
          if (api.freshness(targetId).state === "current") return { deployment, verification: latestVerification };
        }
        const verified = await verify(desc, deployment, build, lease);
        return { deployment, verification: verified };
      });
    },
    async reconcile() {
      const results = [];
      for (const run of journal.rows("activation").filter((r) => r.approval === "confirmed").slice(0, 20)) {
        if (journal.get("target-runtime", run.manifest.targetId)?.stopped) continue;
        try { const result = await api.run({ targetId: run.manifest.targetId, recovery: run.operationId }); results.push({ operationId: run.operationId, state: "reconciled", evidenceId: result.verification.id }); }
        catch (e) { const result = { operationId: run.operationId, state: e.code === "OPERATION_PENDING" ? "leased" : "unknown", reason: "The prior fixture operation couldn't be confirmed; no second activation was started" }; journal.put("fixture-recovery", run.operationId, result); results.push(result); }
      }
      return results;
    },
    async stop(targetId) {
      const desc = await target(targetId);
      return withLease(desc, async () => {
        const registered = journal.get("server", targetId);
        if (!registered) return { stopped: false, reason: "No controller-owned fixture process was recorded" };
        await manifest(desc); // never kill a foreign/stale PID on faith
        const { stdout } = await exec("ps", ["-p", String(registered.pid), "-o", "args="], { timeout: 2000, maxBuffer: 8192 });
        if (stdout.trim() !== [process.execPath, script("serve"), desc.runnerRoot].join(" ")) throw new Error("The fixture process identity changed; it wasn't stopped");
        process.kill(registered.pid, "SIGTERM");
        journal.put("target-runtime", targetId, { stopped: true });
        freshnessCache.set(targetId, { state: "stale", at: now(), reason: "The operator stopped the test target" });
        return { stopped: true };
      });
    },
  };
  return api;
}
