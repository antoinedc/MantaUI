// Take-the-fix-out proof, ONLY in a disposable copy. Run on a Freestyle VM;
// never changes the source checkout or mounts live stores/targets.
import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, cp, readFile, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const exec = promisify(execFile), source = fileURLToPath(new URL("../../", import.meta.url));
// A child launched with NODE_TEST_CONTEXT is treated as a recursive node:test
// runner and exits 0 without running files. These are independent proof runs.
const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
let root;
before(async () => {
  root = await mkdtemp(join(tmpdir(), "request-fix-proof-"));
  for (const file of ["src/server", "src/shared", "scripts", "docs/opencode-tools", "docs/opencode-plugins-v2", "package.json"]) {
    await mkdir(dirname(join(root, file)), { recursive: true }); await cp(join(source, file), join(root, file), { recursive: true });
  }
  await symlink(join(source, "node_modules"), join(root, "node_modules"));
});
after(async () => { if (root) await rm(root, { recursive: true, force: true }); });
const mutations = [
  ["binding entry", "src/server/requests/delivery.mjs", "const ctx = contextOrNull(input.sessionID);", "return launch(input); const ctx = contextOrNull(input.sessionID);", ["src/server/requests/delivery.test.mjs"]],
  ["reservation before git", "src/server/delegate.mjs", "jobs.push(reservation);\n      await save(jobs);", "jobs.push(reservation);", ["src/server/requests/liveBinding.test.mjs"]],
  ["pre-review C1 barrier", "src/server/requests/delivery.mjs", 'if (op.stage === "review" && beforeReview)', "if (false)", ["src/server/requests/liveBinding.test.mjs"]],
  ["clean snapshot inputs", "src/server/requests/snapshots.mjs", 'if (await git(directory, ["status", "--porcelain", "--untracked-files=all", "--ignored"]))', "if (false)", ["src/server/requests/snapshots.test.mjs"]],
  ["complete pinned criteria", "scripts/request-pilot/fixture.mjs", "if (!ids || ids.length !== pinned.criterionIds.length || new Set(ids).size !== ids.length || pinned.criterionIds.some((id) => !ids.includes(id)))", "if (false)", ["scripts/requestPilot.test.mjs"]],
  ["real sorting results", "scripts/request-pilot/fixture.mjs", "const passed = unchangedDataset && JSON.stringify(actual.map((r) => r.id)) === JSON.stringify(expected[criterionId]);", "const passed = true;", ["scripts/requestPilot.test.mjs"]],
  ["human terminal boundary", "scripts/request-pilot.mjs", "if (!io.stdin.isTTY || !io.stdout.isTTY)", "if (false)", ["scripts/requestPilot.test.mjs"]],
  ["no old-green fallback", "src/server/requests/projection.mjs", "[latestVerification].filter", "evidence.filter", ["src/server/requests/fixture.test.mjs"]],
  ["unknown push no resend", "src/server/requests/notifications.mjs", 'if (event.state !== "pending")', "if (false)", ["src/server/requests/notifications.test.mjs"]],
  ["scoped target consent", "src/server/requests/notifications.mjs", "p.targetId === f.targetId", "true", ["src/server/requests/notifications.test.mjs"]],
  ["tool tracking forwarding", "docs/opencode-plugins-v2/manta/tools/delegate.ts", "...requestArgs(args),", "", ["scripts/opencode-v2/request-tools.test.mjs"]],
];
for (const [name, file, from, to, targets] of mutations) test(`red without ${name}, green after restoration`, async () => {
  const path = join(root, file), original = await readFile(path, "utf8");
  assert.ok(original.includes(from), `Proof mutation still matches ${file}`);
  await writeFile(path, original.replace(from, to));
  let red, unexpectedGreen;
  try { unexpectedGreen = await exec(process.execPath, ["--import", "./scripts/testSandbox.mjs", "--test", ...targets], { cwd: root, env, timeout: 30_000, maxBuffer: 2 * 1024 * 1024 }); }
  catch (e) { red = `${e.stdout}\n${e.stderr}`; }
  finally { await writeFile(path, original); }
  assert.ok(red, `The ${name} removal must fail: ${JSON.stringify(unexpectedGreen)}`);
  assert.doesNotMatch(red, /ERR_MODULE_NOT_FOUND|SyntaxError/);
  assert.match(red, /ERR_ASSERTION|AssertionError/);
  await exec(process.execPath, ["--import", "./scripts/testSandbox.mjs", "--test", ...targets], { cwd: root, env, timeout: 30_000, maxBuffer: 2 * 1024 * 1024 });
});
