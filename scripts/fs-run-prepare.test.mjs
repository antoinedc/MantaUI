// scripts/fs-run-prepare.sh is sourced by ~/.local/bin/fs-run.sh on a Freestyle VM so a VM check runs on CI's toolchain (#187).
// The hook runs here against fake node/npm/python3 binaries and a file:// "nodejs.org"; nothing touches the network or the box.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HOOK = join(ROOT, "scripts", "fs-run-prepare.sh");
const ARCH = process.arch === "arm64" ? "linux-arm64" : "linux-x64";

function fakeNode(major) {
  return `#!/bin/sh\ncase "$1" in -p) echo ${major};; --version) echo v${major}.9.9;; esac\n`;
}
function script(path, body) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

// The snapshot's prepared packages (scripts/fs-snapshot.sh): the manifests they were installed from, their Node major, node_modules.
function snapshotDeps(sb, { major = "24", lock = "lock-a\n", pkg = "pkg-a\n" } = {}) {
  const deps = join(sb.dir, "deps");
  mkdirSync(join(deps, "node_modules", "left-pad"), { recursive: true });
  writeFileSync(join(deps, "node-major"), `${major}\n`);
  writeFileSync(join(deps, "package-lock.json"), lock);
  writeFileSync(join(deps, "package.json"), pkg);
  writeFileSync(join(sb.work, "package-lock.json"), "lock-a\n");
  writeFileSync(join(sb.work, "package.json"), "pkg-a\n");
  return { FSPREP_DEPS_DIR: deps };
}

// A sandbox: a checkout dir (.nvmrc, optional node_modules), a fake-bin dir, a log of npm/pip calls, and a fake dist.
function sandbox({ imageMajor, nvmrc = "24\n", nodeModules = false, pillow = true }) {
  const dir = mkdtempSync(join(tmpdir(), "fsprep-"));
  const work = join(dir, "work");
  const bin = join(dir, "bin");
  const log = join(dir, "calls.log");
  mkdirSync(work);
  if (nvmrc !== null) writeFileSync(join(work, ".nvmrc"), nvmrc);
  if (nodeModules) mkdirSync(join(work, "node_modules"));
  writeFileSync(log, "");
  script(join(bin, "node"), fakeNode(imageMajor));
  script(join(bin, "npm"), `#!/bin/sh\ncase "$1" in --version) echo 11.0.0;; *) echo "npm $*" >> ${log};; esac\n`);
  script(join(bin, "python3"), `#!/bin/sh\ncase "$*" in *"import PIL"*) exit ${pillow ? 0 : 1};; *) echo "python3 $*" >> ${log};; esac\n`);
  return { dir, work, bin, log };
}

// Publish a fake release `v24.1.0` under <dist>/latest-v24.x whose node reports major 24.
function fakeDist(sb, { badSum = false } = {}) {
  const dist = join(sb.dir, "dist", "latest-v24.x");
  const rel = join(sb.dir, "rel", "node-v24.1.0-" + ARCH);
  script(join(rel, "bin", "node"), fakeNode(24));
  mkdirSync(dist, { recursive: true });
  const file = `node-v24.1.0-${ARCH}.tar.gz`;
  execFileSync("tar", ["-czf", join(dist, file), "-C", join(sb.dir, "rel"), `node-v24.1.0-${ARCH}`]);
  const sha = badSum ? "0".repeat(64) : createHash("sha256").update(readFileSync(join(dist, file))).digest("hex");
  writeFileSync(join(dist, "SHASUMS256.txt"), `${"1".repeat(64)}  node-v24.1.0-darwin-arm64.tar.gz\n${sha}  ${file}\n`);
  return `file://${join(sb.dir, "dist")}`;
}

function runHook(sb, extraEnv = {}) {
  // Sourced like the runner does: its last status is the hook's result.
  const r = spawnSync("bash", ["-c", `. ${HOOK}`], {
    cwd: sb.work,
    encoding: "utf8",
    env: {
      PATH: `${sb.bin}:/usr/bin:/bin`,
      FSPREP_NODE_DIR: join(sb.dir, "node-install"),
      FSPREP_DEPS_DIR: join(sb.dir, "no-deps"),
      FSPREP_NODE_DIST: `file://${join(sb.dir, "no-such-dist")}`,
      ...extraEnv,
    },
  });
  return { ...r, calls: readFileSync(sb.log, "utf8") };
}

test("the image already has the .nvmrc major: no download, npm ci runs, summary line printed", () => {
  const sb = sandbox({ imageMajor: 24 });
  try {
    const r = runHook(sb);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /\[fs-prepare\] node v24\.9\.9 npm v11\.0\.0/);
    assert.equal(r.calls.trim(), "npm ci");
    assert.equal(existsSync(join(sb.dir, "node-install")), false);
  } finally { rmSync(sb.dir, { recursive: true, force: true }); }
});

test("a v22 image with no reachable download: returns non-zero so the runner does not run the job", () => {
  const sb = sandbox({ imageMajor: 22 });
  try {
    const r = runHook(sb);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /could not download/);
    assert.equal(r.calls, "", "npm ci must not run on the wrong Node");
    assert.doesNotMatch(r.stdout, /\[fs-prepare\] node v/);
  } finally { rmSync(sb.dir, { recursive: true, force: true }); }
});

test("a v22 image: the .nvmrc major is downloaded, checked and put first on PATH", () => {
  const sb = sandbox({ imageMajor: 22 });
  try {
    const r = runHook(sb, { FSPREP_NODE_DIST: fakeDist(sb) });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /\[fs-prepare\] node v24\.9\.9 npm v11\.0\.0/);
    assert.equal(r.calls.trim(), "npm ci");
    assert.equal(existsSync(join(sb.dir, "node-install", "bin", "node")), true);
  } finally { rmSync(sb.dir, { recursive: true, force: true }); }
});

test("a tarball whose checksum does not match is refused", () => {
  const sb = sandbox({ imageMajor: 22 });
  try {
    const r = runHook(sb, { FSPREP_NODE_DIST: fakeDist(sb, { badSum: true }) });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /checksum mismatch/);
    assert.equal(existsSync(join(sb.dir, "node-install")), false);
  } finally { rmSync(sb.dir, { recursive: true, force: true }); }
});

test("Pillow is installed only when PIL is missing; an existing node_modules is left alone", () => {
  const sb = sandbox({ imageMajor: 24, pillow: false, nodeModules: true });
  try {
    const r = runHook(sb);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.calls, /python3 -m pip install .*pillow/);
    assert.doesNotMatch(r.calls, /npm ci/);
  } finally { rmSync(sb.dir, { recursive: true, force: true }); }
  const sb2 = sandbox({ imageMajor: 24, pillow: true });
  try {
    assert.doesNotMatch(runHook(sb2).calls, /pip install/);
  } finally { rmSync(sb2.dir, { recursive: true, force: true }); }
});

test("snapshot packages for the same manifests: moved into the checkout, nothing is installed", () => {
  const sb = sandbox({ imageMajor: 24 });
  try {
    const r = runHook(sb, snapshotDeps(sb));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.calls, "");
    assert.equal(existsSync(join(sb.work, "node_modules", "left-pad")), true);
  } finally { rmSync(sb.dir, { recursive: true, force: true }); }
});

for (const [what, stale] of [["package-lock.json", { lock: "lock-old\n" }], ["package.json", { pkg: "pkg-old\n" }]]) {
  test(`snapshot packages for another ${what}: checked against the lockfile, then only the difference is installed`, () => {
    const sb = sandbox({ imageMajor: 24 });
    try {
      const r = runHook(sb, snapshotDeps(sb, stale));
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.calls, "npm ci --dry-run --ignore-scripts\nnpm install --no-save --no-audit --no-fund\n");
      assert.equal(existsSync(join(sb.work, "node_modules", "left-pad")), true);
    } finally { rmSync(sb.dir, { recursive: true, force: true }); }
  });
}

for (const [what, failing] of [["a lockfile out of sync with package.json", "ci"], ["a failing install of the difference", "install"]]) {
  test(`${what} stops the run`, () => {
    const sb = sandbox({ imageMajor: 24 });
    script(join(sb.bin, "npm"), `#!/bin/sh\n[ "$1" = ${failing} ] && exit 1\nexit 0\n`);
    try {
      const r = runHook(sb, snapshotDeps(sb, { lock: "lock-old\n" }));
      assert.notEqual(r.status, 0);
      assert.doesNotMatch(r.stdout, /\[fs-prepare\] node v/);
    } finally { rmSync(sb.dir, { recursive: true, force: true }); }
  });
}

test("snapshot packages built for another Node major are not reused", () => {
  const sb = sandbox({ imageMajor: 24 });
  try {
    const r = runHook(sb, snapshotDeps(sb, { major: "22" }));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.calls.trim(), "npm ci");
    assert.equal(existsSync(join(sb.work, "node_modules")), false);
  } finally { rmSync(sb.dir, { recursive: true, force: true }); }
});

test("a missing .nvmrc fails loudly", () => {
  const sb = sandbox({ imageMajor: 24, nvmrc: null });
  try {
    const r = runHook(sb);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /\.nvmrc/);
  } finally { rmSync(sb.dir, { recursive: true, force: true }); }
});

test("every setup-node step in ci.yml reads the Node version from .nvmrc", () => {
  const ci = readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
  const steps = ci.split(/^\s*- uses: actions\/setup-node@/m).slice(1);
  assert.ok(steps.length >= 2, "expected the two setup-node steps of ci.yml");
  for (const s of steps) {
    const withBlock = s.split(/^\s*- /m)[0];
    assert.match(withBlock, /node-version-file: \.nvmrc/);
    assert.doesNotMatch(withBlock, /^\s*node-version:/m);
  }
  assert.match(readFileSync(join(ROOT, ".nvmrc"), "utf8"), /^26\s*$/);
});
