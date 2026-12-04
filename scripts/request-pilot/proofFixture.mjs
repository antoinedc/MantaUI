// Mutation proofs run against a disposable copy with the normal test sandbox.
import { before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, cp, readFile, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const source = fileURLToPath(new URL("../../", import.meta.url));

export function mutationProof(prefix) {
  // NODE_TEST_CONTEXT would make the child a recursive test runner and it
  // could exit successfully without running the target files.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  let root;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), prefix));
    for (const file of ["src/server", "src/shared", "scripts", "docs/opencode-tools", "docs/opencode-plugins-v2", "package.json"]) {
      const dest = join(root, file);
      await mkdir(dirname(dest), { recursive: true });
      await cp(join(source, file), dest, { recursive: true });
    }
    await symlink(join(source, "node_modules"), join(root, "node_modules"));
  });
  after(async () => { if (root) await rm(root, { recursive: true, force: true }); });

  return async ({ name, file, from, to, targets, pattern, replaceAll = false, timeout }) => {
    const path = join(root, file);
    const original = await readFile(path, "utf8");
    assert.ok(original.includes(from), `Proof mutation still matches ${file}`);
    const args = ["--import", "./scripts/testSandbox.mjs", "--test", ...(pattern ? [`--test-name-pattern=${pattern}`] : []), ...targets];
    const run = () => exec(process.execPath, args, { cwd: root, env, timeout, maxBuffer: 2 * 1024 * 1024 });
    await writeFile(path, replaceAll ? original.replaceAll(from, to) : original.replace(from, to));
    try {
      await assert.rejects(run, (e) => {
        const output = `${e.stdout}\n${e.stderr}`;
        assert.doesNotMatch(output, /ERR_MODULE_NOT_FOUND|SyntaxError/);
        assert.match(output, /ERR_ASSERTION|AssertionError/);
        return true;
      }, `Removing ${name} must fail`);
    } finally {
      await writeFile(path, original);
    }
    await run();
  };
}
