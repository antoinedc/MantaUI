import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "./manta.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

// A fake release tree: package.json, RELEASE.json and whichever role files the test asks for.
function release(files = {}) {
  const root = mkdtempSync(join(tmpdir(), "manta-cli-"));
  const all = {
    "package.json": JSON.stringify({ version: "9.9.9" }),
    "RELEASE.json": JSON.stringify({ git_sha: "abcdef0123456789" }),
    ...files,
  };
  for (const [rel, body] of Object.entries(all)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}

async function run(argv, root) {
  const out = [];
  const err = [];
  const code = await main(argv, { root, stdout: (s) => out.push(s), stderr: (s) => err.push(s) });
  return { code, out: out.join(""), err: err.join("") };
}

const PROTOCOL_FILE = { "src/shared/workerProtocol/constants.mjs": "export const PROTOCOL = 1;\n" };

test("--version prints version, commit and the protocol major", async () => {
  const root = release(PROTOCOL_FILE);
  try {
    const r = await run(["--version"], root);
    assert.equal(r.code, 0);
    assert.equal(r.out, "manta 9.9.9 (abcdef0)\nprotocol: 1\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("--version says `protocol: none` when the release has no protocol module, and never fails for a missing RELEASE.json", async () => {
  const root = release();
  rmSync(join(root, "RELEASE.json"));
  try {
    const r = await run(["--version"], root);
    assert.equal(r.code, 0);
    assert.equal(r.out, "manta 9.9.9\nprotocol: none\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("<role> --version works for coordinator, worker and migrate, without loading the role", async () => {
  const root = release(PROTOCOL_FILE);
  try {
    for (const role of ["coordinator", "worker", "migrate"]) {
      const r = await run([role, "--version"], root);
      assert.equal(r.code, 0, role);
      assert.equal(r.out, `manta 9.9.9 (abcdef0)\nrole: ${role}\nprotocol: 1\n`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("worker and migrate exit 3 with a plain message when this release does not carry them", async () => {
  const root = release();
  try {
    const w = await run(["worker", "run"], root);
    assert.equal(w.code, 3);
    assert.match(w.err, /worker not built in this release/);
    const s = await run(["worker", "status"], root);
    assert.equal(s.code, 3);
    const m = await run(["migrate", "--check"], root);
    assert.equal(m.code, 3);
    assert.match(m.err, /migrate not built in this release/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("worker and migrate hand the rest of the command line to their module and return its exit code", async () => {
  const root = release({
    "src/worker/index.mjs": "export async function main(argv) { globalThis.__mantaCliWorker = argv; return 7; }\n",
    "src/migrate/index.mjs": "export async function main(argv) { globalThis.__mantaCliMigrate = argv; }\n",
  });
  try {
    assert.equal((await run(["worker", "run", "--profile", "x"], root)).code, 7);
    assert.deepEqual(globalThis.__mantaCliWorker, ["run", "--profile", "x"]);
    assert.equal((await run(["migrate", "plan"], root)).code, 0);
    assert.deepEqual(globalThis.__mantaCliMigrate, ["plan"]);
  } finally {
    delete globalThis.__mantaCliWorker;
    delete globalThis.__mantaCliMigrate;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a role module that exports no main() is an error, not a silent success", async () => {
  const root = release({ "src/worker/index.mjs": "export const x = 1;\n" });
  try {
    const r = await run(["worker", "run"], root);
    assert.equal(r.code, 1);
    assert.match(r.err, /does not export main/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("unknown commands and a bare `manta` print usage and exit 2; a bare `manta worker` too", async () => {
  const root = release();
  try {
    for (const argv of [[], ["nope"], ["worker"]]) {
      const r = await run(argv, root);
      assert.equal(r.code, 2, JSON.stringify(argv));
      assert.ok(r.err.length > 0);
    }
    assert.equal((await run(["--help"], root)).code, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("coordinator starts what src/server/index.mjs starts, and takes no arguments", async () => {
  const root = release({ "src/server/index.mjs": "globalThis.__mantaCliServerStarted = (globalThis.__mantaCliServerStarted ?? 0) + 1;\n" });
  try {
    const bad = await run(["coordinator", "--port", "1"], root);
    assert.equal(bad.code, 2);
    assert.equal(globalThis.__mantaCliServerStarted, undefined);
    const r = await run(["coordinator"], root);
    assert.equal(r.code, "running");
    assert.equal(globalThis.__mantaCliServerStarted, 1);
  } finally {
    delete globalThis.__mantaCliServerStarted;
    rmSync(root, { recursive: true, force: true });
  }
});

test("the coordinator module is the real server entry of this checkout", () => {
  assert.ok(existsSync(join(REPO, "src/server/index.mjs")));
});

test("bin/manta runs the CLI, also through a symlink, and passes the exit code through", () => {
  const shim = join(REPO, "bin", "manta");
  assert.match(execFileSync(shim, ["--version"], { encoding: "utf8" }), /^manta \S+/);
  const dir = mkdtempSync(join(tmpdir(), "manta-shim-"));
  try {
    symlinkSync(shim, join(dir, "manta"));
    assert.match(execFileSync(join(dir, "manta"), ["worker", "--version"], { encoding: "utf8" }), /role: worker/);
    const res = spawnSync(join(dir, "manta"), ["bogus"], { encoding: "utf8" });
    assert.equal(res.status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
