// prebuilt-deps.test.mjs — the macOS install smoke builds node_modules from the checkout's lockfile
// with the release packer's own dependency step. npm and node are fakes in a throwaway "vendored
// runtime"; the real install is covered by the deploy workflow's pack job and the smoke itself.

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installCheckoutDeps } from "./prebuilt-deps.mjs";

async function fixture(t, { nodeScript = "echo build/Release" } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "manta-prebuilt-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  const dest = join(dir, "release");
  const bin = join(dest, "runtime", "node", "bin");
  await mkdir(repo, { recursive: true });
  await mkdir(bin, { recursive: true });
  await writeFile(join(repo, "package.json"), '{"from":"checkout"}');
  await writeFile(join(repo, "package-lock.json"), '{"lock":"checkout"}');
  await writeFile(join(dest, "package.json"), '{"from":"published"}');
  await writeFile(join(dest, "package-lock.json"), '{"lock":"published"}');
  // the fake npm records how it was called and leaves a non-executable spawn-helper, as npm does
  await writeFile(
    join(bin, "npm"),
    "#!/bin/sh\necho \"$@\" > npm-args\nmkdir -p node_modules/node-pty/prebuilds/p\n: > node_modules/node-pty/prebuilds/p/spawn-helper\n",
  );
  await writeFile(join(bin, "node"), `#!/bin/sh\n${nodeScript}\n`);
  await chmod(join(bin, "npm"), 0o755);
  await chmod(join(bin, "node"), 0o755);
  return { repo, dest };
}

const quiet = { log: () => {}, ok: () => {} };

test("installCheckoutDeps: installs production deps from the checkout's manifest and lockfile into the release tree", async (t) => {
  const { repo, dest } = await fixture(t);
  await installCheckoutDeps(repo, dest, quiet);
  assert.equal(await readFile(join(dest, "package.json"), "utf8"), '{"from":"checkout"}');
  assert.equal(await readFile(join(dest, "package-lock.json"), "utf8"), '{"lock":"checkout"}');
  assert.equal((await readFile(join(dest, "npm-args"), "utf8")).trim(), "ci --omit=dev --no-audit --no-fund");
  const helper = await stat(join(dest, "node_modules/node-pty/prebuilds/p/spawn-helper"));
  assert.equal(helper.mode & 0o777, 0o755);
});

test("installCheckoutDeps: fails when node-pty does not load under the vendored Node", async (t) => {
  const { repo, dest } = await fixture(t, { nodeScript: "echo 'bad ABI' >&2; exit 1" });
  await assert.rejects(() => installCheckoutDeps(repo, dest, quiet), /node-pty does not load[\s\S]*bad ABI/);
});
