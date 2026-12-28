// release.test.mjs — node:test cases for scripts/lib/release.sh
//
// Exercises the REAL shell function `replace_release_payload` by sourcing
// scripts/lib/release.sh from a bash subprocess against temp directories.
// scripts/lib/release.sh is a functions-only library (it runs nothing at
// source time) and relies on the `log`/`ok`/`warn`/`die` helpers the CALLER
// owns, so each test defines trivial copies before sourcing it — the same
// contract install.sh / self-update.sh observe.
//
// This is the payload-swap used by packaged self-update: replace every path
// the INCOMING release owns, including the vendored Node `runtime/`, so a
// runtime version bump can actually reach an installed box.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  existsSync,
  readdirSync,
  rmSync,
  symlinkSync,
  lstatSync,
  statSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const RELEASE_LIB = join(__dirname, "release.sh");
const NODE_CMD = process.execPath; // the node running the test doubles as the box's node

function writeTree(root, tree) {
  for (const [rel, content] of Object.entries(tree)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  }
}

function readTree(root) {
  const out = {};
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const rel = p.slice(root.length + 1);
      const st = statSync(p);
      if (st.isDirectory()) {
        out[rel + "/"] = true; // marker so the tree entry exists
        walk(p);
      } else {
        out[rel] = readFileSync(p, "utf8");
      }
    }
  };
  if (existsSync(root)) walk(root);
  return out;
}

function allPaths(root) {
  const paths = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const rel = p.slice(root.length + 1);
      paths.push(rel);
      if (statSync(p).isDirectory()) walk(p);
    }
  };
  if (existsSync(root)) walk(root);
  return paths;
}

/**
 * Assert no `.new` staging directory survived under `root`. The swap stages
 * each path as `<dest>/<rel>.new` and `mv`s it into place, so a leftover means
 * the swap tore rather than completed — asserted by both the success path and
 * every refuse-before-mutating path.
 */
function assertNoStagingDirs(root) {
  for (const rel of allPaths(root)) {
    assert.ok(!rel.endsWith(".new"), `staging dir survived: ${rel}`);
    assert.ok(!rel.includes(".new/"), `staging dir survived: ${rel}`);
  }
}

/**
 * Source scripts/lib/release.sh (trivial log/ok/warn/die defined first), then
 * call `replace_release_payload <pkg> <dest> <node>`. Runs in a throwaway
 * bash subprocess. Returns { status, stdout }.
 */
function runReplace(pkg, dest) {
  return sourceAndRun(`replace_release_payload '${pkg}' '${dest}' '${NODE_CMD}'`);
}

/**
 * The one place a bash subprocess is built for these tests: define the
 * `log`/`ok`/`warn`/`die` helpers release.sh expects its CALLER to own, source
 * the library, then run `body`. `preamble` injects anything that must be set
 * before sourcing (PATH, seed variables). Returns { status, stdout } with
 * stderr folded in, so assertions can match on `die` output.
 */
function sourceAndRun(body, { preamble = "" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "manta-release-"));
  const script = join(dir, "run.sh");
  writeFileSync(
    script,
    `#!/usr/bin/env bash
set +e
log()  { printf 'log: %s\\n' "$*"; }
ok()   { printf 'ok: %s\\n' "$*"; }
warn() { printf 'warn: %s\\n' "$*" >&2; }
die()  { printf 'die: %s\\n' "$*" >&2; exit 1; }
${preamble}
source '${RELEASE_LIB}'
${body}
exit $?
`,
    { mode: 0o755 },
  );
  try {
    const stdout = execFileSync("bash", [script], { encoding: "utf8" });
    return { status: 0, stdout };
  } catch (e) {
    return { status: e.status ?? 1, stdout: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The canonical `includes` self-update.sh ships with today (pack.mjs INCLUDE
// + runtime). Not load-bearing on the function's behaviour — each test passes
// its own — just a realistic fixture.
const PKG_INCLUDES = ["src", "scripts", "docs/opencode-tools", "docs/opencode/skills", "package.json", "runtime"];

function makePkg(includes) {
  const pkg = mkdtempSync(join(tmpdir(), "manta-rel-pkg-"));
  writeFileSync(
    join(pkg, "RELEASE.json"),
    JSON.stringify(
      { name: "manta", version: "1.0.0", built_at: "2026-08-13T00:00:00.000Z", includes },
    ),
  );
  const tree = {
    "src/server/index.mjs": "new index",
    "scripts/self-update.sh": "new self-update",
    "docs/opencode-tools/peers.ts": "new peers",
    "docs/opencode/skills/manta-plan/prompt.md": "new prompt",
    "package.json": "new package",
    "runtime/node/bin/node": "new node binary",
  };
  writeTree(pkg, tree);
  return pkg;
}

// A dest that looks like an already-installed box: it has a pre-existing copy
// of every payload path with OLD contents, plus its OWN installed RELEASE.json
// whose `includes` reflects an older release (notably WITHOUT `runtime`).
function makeInstalledDest() {
  const dest = mkdtempSync(join(tmpdir(), "manta-rel-dest-"));
  writeFileSync(
    join(dest, "RELEASE.json"),
    JSON.stringify({
      name: "manta",
      version: "0.0.19",
      built_at: "2026-01-01T00:00:00.000Z",
      includes: ["src", "scripts", "docs/opencode-tools", "package.json"], // no runtime
    }),
  );
  writeTree(dest, {
    "src/server/index.mjs": "old index",
    "scripts/self-update.sh": "old self-update",
    "package.json": "old package",
  });
  return dest;
}

test("replace_release_payload replaces every included path, including runtime", () => {
  const pkg = makePkg(PKG_INCLUDES);
  const dest = makeInstalledDest();
  // dest has no runtime yet — install it as content the update must overwrite
  writeTree(dest, { "runtime/node/bin/node": "old node binary" });
  try {
    const { status } = runReplace(pkg, dest);
    assert.equal(status, 0);
    const tree = readTree(dest);
    assert.equal(tree["src/server/index.mjs"], "new index");
    assert.equal(tree["scripts/self-update.sh"], "new self-update");
    assert.equal(tree["package.json"], "new package");
    assert.equal(tree["runtime/node/bin/node"], "new node binary");
  } finally {
    rmSync(pkg, { recursive: true, force: true });
    rmSync(dest, { recursive: true, force: true });
  }
});

test("replace_release_payload replaces a stale top-level CHANGELOG.md with the release's", () => {
  const pkg = makePkg([...PKG_INCLUDES, "CHANGELOG.md"]);
  writeTree(pkg, { "CHANGELOG.md": "## 1.3.0 — new" });
  const dest = makeInstalledDest();
  writeTree(dest, { "CHANGELOG.md": "## 1.2.0 — stale" });
  try {
    const { status } = runReplace(pkg, dest);
    assert.equal(status, 0);
    assert.equal(readTree(dest)["CHANGELOG.md"], "## 1.3.0 — new");
    assertNoStagingDirs(dest);
  } finally {
    rmSync(pkg, { recursive: true, force: true });
    rmSync(dest, { recursive: true, force: true });
  }
});

test("the list is read from the INCOMING RELEASE.json, not the installed one", () => {
  const pkg = makePkg(PKG_INCLUDES);
  const dest = makeInstalledDest(); // installed includes omits `runtime`
  try {
    const { status } = runReplace(pkg, dest);
    assert.equal(status, 0);
    // dest's installed RELEASE.json didn't list runtime, but it must still be
    // replaced because the INCOMING release owns it.
    assert.equal(readTree(dest)["runtime/node/bin/node"], "new node binary");
  } finally {
    rmSync(pkg, { recursive: true, force: true });
    rmSync(dest, { recursive: true, force: true });
  }
});

test("dest/RELEASE.json is byte-identical to pkg/RELEASE.json (version stamp advanced)", () => {
  const pkg = makePkg(PKG_INCLUDES);
  const dest = makeInstalledDest();
  try {
    const { status } = runReplace(pkg, dest);
    assert.equal(status, 0);
    assert.equal(
      readTree(dest)["RELEASE.json"],
      readTree(pkg)["RELEASE.json"],
    );
    assert.equal(readTree(dest)["RELEASE.json"], readFileSync(join(pkg, "RELEASE.json"), "utf8"));
  } finally {
    rmSync(pkg, { recursive: true, force: true });
    rmSync(dest, { recursive: true, force: true });
  }
});

test("a path in includes but missing from pkg exits non-zero, leaving dest's copy untouched", () => {
  const pkg = mkdtempSync(join(tmpdir(), "manta-rel-pkg-"));
  // includes CLAIM runtime, but the tarball is missing it (torn/corrupt pkg)
  writeFileSync(
    join(pkg, "RELEASE.json"),
    JSON.stringify({ name: "manta", version: "2.0.0", includes: ["runtime"] }),
  );
  const dest = makeInstalledDest();
  writeTree(dest, { "runtime/node/bin/node": "old node binary" });
  try {
    const { status, stdout } = runReplace(pkg, dest);
    assert.notEqual(status, 0);
    assert.match(stdout, /tarball is missing/);
    // dest's existing copy of the missing path is untouched
    assert.equal(readTree(dest)["runtime/node/bin/node"], "old node binary");
  } finally {
    rmSync(pkg, { recursive: true, force: true });
    rmSync(dest, { recursive: true, force: true });
  }
});

test("no *.new staging directories survive a successful run", () => {
  const pkg = makePkg(PKG_INCLUDES);
  const dest = makeInstalledDest();
  try {
    const { status } = runReplace(pkg, dest);
    assert.equal(status, 0);
    assertNoStagingDirs(dest);
  } finally {
    rmSync(pkg, { recursive: true, force: true });
    rmSync(dest, { recursive: true, force: true });
  }
});

// --- install_prod_deps (BET-829) --------------------------------------------
//
// The old update step was a bare `npm ci --omit=dev`, which DELETES
// node_modules before installing. Every failure mode therefore left the box
// without a loadable node-pty — a manta-server that cannot start. These cases
// pin the two properties that make it survivable: prefer the prebuilt tree the
// release payload already carries, and never destroy a working tree on failure.

/**
 * Source release.sh and call `install_prod_deps <dest>` with a stubbed `npm`
 * on PATH whose exit status the test chooses, so no real install ever runs.
 * `replaced` seeds REPLACED_NODE_MODULES the way replace_release_payload would.
 */
function runInstallDeps(dest, { npmExit = 0, replaced = 0, npmOnPath = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "manta-deps-"));
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  // Hermetic PATH: the ONLY entry is binDir, so `npmOnPath:false` really means
  // npm is unreachable (this box has a system /usr/bin/npm that would
  // otherwise satisfy the lookup and void the test). The coreutils the
  // function genuinely needs are symlinked in explicitly.
  for (const cmd of ["rm", "mv", "mkdir"]) {
    const src = ["/bin/", "/usr/bin/"].map((p) => p + cmd).find((p) => existsSync(p));
    if (src) symlinkSync(src, join(binDir, cmd));
  }
  if (npmOnPath) {
    // A fake npm that mimics the destructive part of `npm ci`: it wipes the
    // target node_modules FIRST, then exits with the status under test. If the
    // function did not set the tree aside beforehand, a non-zero exit leaves
    // nothing behind — which is exactly the brick we are testing against.
    writeFileSync(
      join(binDir, "npm"),
      `#!/bin/sh\nrm -rf '${dest}/node_modules'\nmkdir -p '${dest}/node_modules'\necho fresh > '${dest}/node_modules/INSTALLED'\nexit ${npmExit}\n`,
      { mode: 0o755 },
    );
  }
  try {
    return sourceAndRun(`install_prod_deps '${dest}'`, {
      preamble: `export PATH='${binDir}'\nREPLACED_NODE_MODULES=${replaced}`,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("install_prod_deps: skips npm entirely when the payload already supplied node_modules", () => {
  const dest = mkdtempSync(join(tmpdir(), "manta-dest-"));
  writeTree(dest, { "node_modules/from-payload.txt": "prebuilt" });
  // npm is absent from PATH: if the function tried to run it, this would fail.
  const r = runInstallDeps(dest, { replaced: 1, npmOnPath: false });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /came from the release payload/);
  assert.equal(
    readFileSync(join(dest, "node_modules/from-payload.txt"), "utf8"),
    "prebuilt",
    "the payload tree must be left exactly as swapped in",
  );
  rmSync(dest, { recursive: true, force: true });
});

test("install_prod_deps: runs npm ci when there is no payload tree (git checkout)", () => {
  const dest = mkdtempSync(join(tmpdir(), "manta-dest-"));
  writeTree(dest, { "node_modules/old.txt": "stale" });
  const r = runInstallDeps(dest, { replaced: 0, npmExit: 0 });
  assert.equal(r.status, 0, r.stdout);
  assert.ok(existsSync(join(dest, "node_modules/INSTALLED")), "npm ci should have installed");
  assert.ok(
    !existsSync(join(dest, "node_modules.prev")),
    "the set-aside copy must be cleaned up on success",
  );
  rmSync(dest, { recursive: true, force: true });
});

test("install_prod_deps: RESTORES the previous node_modules when npm ci fails (the brick case)", () => {
  const dest = mkdtempSync(join(tmpdir(), "manta-dest-"));
  writeTree(dest, { "node_modules/node-pty/pty.node": "working-binding" });
  const r = runInstallDeps(dest, { replaced: 0, npmExit: 1 });
  assert.equal(r.status, 1, "a failed dependency install must still fail the update");
  assert.equal(
    readFileSync(join(dest, "node_modules/node-pty/pty.node"), "utf8"),
    "working-binding",
    "the working tree must be restored so the box still starts — this is the whole point",
  );
  assert.ok(!existsSync(join(dest, "node_modules.prev")), "no leftover set-aside directory");
  assert.match(r.stdout, /restoring the previous node_modules/);
  rmSync(dest, { recursive: true, force: true });
});

test("install_prod_deps: fails with actionable guidance when npm is not on PATH", () => {
  const dest = mkdtempSync(join(tmpdir(), "manta-dest-"));
  writeTree(dest, { "node_modules/keep.txt": "keep" });
  const r = runInstallDeps(dest, { replaced: 0, npmOnPath: false });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /npm not found on PATH/);
  assert.equal(
    readFileSync(join(dest, "node_modules/keep.txt"), "utf8"),
    "keep",
    "bailing early must not have touched the existing tree",
  );
  rmSync(dest, { recursive: true, force: true });
});

test("replace_release_payload: signals when it swapped node_modules from the payload", () => {
  const pkg = mkdtempSync(join(tmpdir(), "manta-pkg-"));
  const dest = mkdtempSync(join(tmpdir(), "manta-dest-"));
  writeTree(pkg, {
    "RELEASE.json": JSON.stringify({ version: "9.9.9", includes: ["src", "node_modules"] }),
    "src/server/index.mjs": "new",
    "node_modules/node-pty/pty.node": "prebuilt-verified",
  });
  writeTree(dest, {
    "RELEASE.json": JSON.stringify({ version: "0.0.1", includes: ["src"] }),
    "src/server/index.mjs": "old",
    "node_modules/node-pty/pty.node": "stale",
  });
  const r = runReplace(pkg, dest);
  assert.equal(r.status, 0, r.stdout);
  assert.equal(
    readFileSync(join(dest, "node_modules/node-pty/pty.node"), "utf8"),
    "prebuilt-verified",
    "node_modules must be swapped from the payload when the release owns it",
  );
  rmSync(pkg, { recursive: true, force: true });
  rmSync(dest, { recursive: true, force: true });
});

// A package whose payload owns exactly ONE path: `runtime`. Keeps the low-disk
// / copy-failure cases deterministic — the first (and only) staged copy is
// always `runtime`, so assertions on `/copy failed for runtime/` are stable.
function makeRuntimeOnlyPkg() {
  const pkg = mkdtempSync(join(tmpdir(), "manta-rel-pkg-"));
  writeFileSync(
    join(pkg, "RELEASE.json"),
    JSON.stringify({ name: "manta", version: "2.0.0", includes: ["runtime"] }),
  );
  writeTree(pkg, { "runtime/node/bin/node": "new node binary" });
  return pkg;
}

test("replace_release_payload: copy failure carries the underlying reason", () => {
  // The regression: the swap used to die with only "<rel> copy failed" — the
  // actionable half ("No space left on device") lived on the cp stderr line
  // BEFORE the die line, which the caller surfaces last and therefore threw
  // away. Folding cp_err into the die message fixes diagnosability.
  const pkg = makeRuntimeOnlyPkg();
  const dest = makeInstalledDest();
  writeTree(dest, { "runtime/node/bin/node": "old node binary" });
  try {
    const r = sourceAndRun(`
      cp() { echo "cp: cannot create regular file: No space left on device" >&2; return 1; }
      replace_release_payload '${pkg}' '${dest}' '${NODE_CMD}'
    `);
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /copy failed for runtime: /);
    assert.match(r.stdout, /No space left on device/);
  } finally {
    rmSync(pkg, { recursive: true, force: true });
    rmSync(dest, { recursive: true, force: true });
  }
});

test("replace_release_payload: preflight refuses when disk is short, mutating nothing", () => {
  // available (1000 KB) < needed (500000 KB) → refuse before ANY staged copy.
  // The "nothing was mutated" half is the point: not a .new dir, not a
  // touched original.
  const pkg = makeRuntimeOnlyPkg();
  const dest = makeInstalledDest();
  writeTree(dest, { "runtime/node/bin/node": "old node binary" });
  const before = JSON.stringify(readTree(dest));
  try {
    const r = sourceAndRun(`
      du() { echo "500000 $2"; }
      df() { printf 'Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/x 100 100 1000 99%% /\\n'; }
      replace_release_payload '${pkg}' '${dest}' '${NODE_CMD}'
    `);
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /not enough disk space/);
    const after = readTree(dest);
    assert.equal(JSON.stringify(after), before, "dest must be untouched when refused");
    assertNoStagingDirs(dest);
  } finally {
    rmSync(pkg, { recursive: true, force: true });
    rmSync(dest, { recursive: true, force: true });
  }
});

test("replace_release_payload: preflight stays out of the way when a probe fails", () => {
  // du returning 1 (no `du`, unusual mount) must NOT become a new way for a
  // healthy update to fail: require_free_space is non-fatal and the swap
  // proceeds exactly as it does today.
  const pkg = makeRuntimeOnlyPkg();
  const dest = makeInstalledDest();
  writeTree(dest, { "runtime/node/bin/node": "old node binary" });
  try {
    const r = sourceAndRun(`
      du() { return 1; }
      replace_release_payload '${pkg}' '${dest}' '${NODE_CMD}'
    `);
    assert.equal(r.status, 0, r.stdout);
    assert.equal(readTree(dest)["runtime/node/bin/node"], "new node binary");
  } finally {
    rmSync(pkg, { recursive: true, force: true });
    rmSync(dest, { recursive: true, force: true });
  }
});

// --- release_is_current: the updater's skip decision ------------------------
//
// The regression this pins: the check used to compare `version` only, so a
// release cut without bumping package.json looked identical to the installed
// build. Every box reported "already at <version>" and skipped a real update
// — silently, with no error to notice. Identity is now the build's commit.

function isCurrent(installedVersion, installedSha, releaseVersion, releaseSha) {
  const script = `
    log() { :; }; ok() { :; }; warn() { :; }; die() { echo "$*" >&2; exit 1; }
    . "${RELEASE_LIB}"
    if release_is_current "$1" "$2" "$3" "$4"; then echo current; else echo stale; fi
  `;
  const out = execFileSync(
    "bash",
    ["-c", script, "bash", installedVersion, installedSha, releaseVersion, releaseSha],
    { encoding: "utf-8" },
  );
  return out.trim() === "current";
}

test("release_is_current: same commit → skip, even when both sides share a version", () => {
  assert.equal(isCurrent("0.0.29", "abc123", "0.0.29", "abc123"), true);
});

test("release_is_current: different commit at the SAME version → update (the regression)", () => {
  // This is the exact case that shipped nothing: package.json was never
  // bumped, so a real code change published as 0.0.29 over an installed
  // 0.0.29 was skipped by every box.
  assert.equal(isCurrent("0.0.29", "abc123", "0.0.29", "def456"), false);
});

test("release_is_current: different commit at a different version → update", () => {
  assert.equal(isCurrent("0.0.29", "abc123", "0.0.30", "def456"), false);
});

test("release_is_current: no commit on either side falls back to comparing versions", () => {
  assert.equal(isCurrent("0.0.29", "", "0.0.29", ""), true);
  assert.equal(isCurrent("0.0.29", "", "0.0.30", ""), false);
});

test("release_is_current: a box predating commit stamps still updates normally", () => {
  // Installed RELEASE.json has no git_sha; the published release does. Falls
  // back to versions rather than treating "" as a mismatch, which would make
  // the box reinstall the same tarball on every check.
  assert.equal(isCurrent("0.0.29", "", "0.0.29", "def456"), true);
  assert.equal(isCurrent("0.0.29", "", "0.0.30", "def456"), false);
});

test("release_is_current: a release packed outside a checkout falls back to versions", () => {
  assert.equal(isCurrent("0.0.29", "abc123", "0.0.29", ""), true);
  assert.equal(isCurrent("0.0.29", "abc123", "0.0.30", ""), false);
});

test("release_is_current: an unreadable installed stamp is never 'current'", () => {
  // Skipping forever on a corrupt RELEASE.json would strand the box; letting
  // it reinstall repairs it.
  assert.equal(isCurrent("", "", "0.0.29", ""), false);
  assert.equal(isCurrent("", "", "0.0.29", "def456"), false);
});

// --- detect_install_kind: packaged-vs-git routing ------------------------------
//
// RELEASE.json (true for every install.sh box) MUST win over .git/, because
// install.sh git-inits the dir it creates — so .git alone does NOT mean "dev
// checkout". If .git were checked first (the pre-fix bug), every install.sh
// box would route to the on-box `npm ci` path and brick on a toolchain-less
// box. Only a checkout with no RELEASE.json is a real dev box.

function detectKind(hasReleaseJson, hasGit) {
  const script = `
    log() { :; }; ok() { :; }; warn() { :; }; die() { echo "$*" >&2; exit 1; }
    . "${RELEASE_LIB}"
    detect_install_kind "$1" "$2"
  `;
  const out = execFileSync(
    "bash",
    ["-c", script, "bash", String(hasReleaseJson), String(hasGit)],
    { encoding: "utf-8" },
  );
  return out.trim();
}

test("detect_install_kind: an install.sh box (RELEASE.json + .git) is packaged, not git", () => {
  // The regression: install.sh boxes carry BOTH a RELEASE.json stamp AND an
  // incidental .git/ (install.sh git-inits the dir). RELEASE.json must win.
  assert.equal(detectKind(1, 1), "packaged");
});

test("detect_install_kind: a dev clone (no RELEASE.json, has .git) stays git", () => {
  assert.equal(detectKind(0, 1), "git");
});

test("detect_install_kind: a bare extracted tarball (RELEASE.json only) is packaged", () => {
  assert.equal(detectKind(1, 0), "packaged");
});

test("detect_install_kind: neither → none", () => {
  assert.equal(detectKind(0, 0), "none");
});

// --- should_skip_self_update: the early-exit decision -------------------------
//
// The updater's early exit must skip the whole update ONLY when the box is
// current AND no CLI changed. If a CLI changed, the box must keep going so its
// restart step runs — otherwise a CLI-only upgrade is swallowed by the cheap
// exit and the new binary never gets restarted. `clis_changed` is a flag the
// caller derives from the upgrade-clis state file: 1 when ANY changed CLI is
// listed (opencode is now just one row of the catalog). This is the full 2x2
// (box-current x clis-changed) matrix.

function shouldSkip(installedVersion, installedSha, releaseVersion, releaseSha, clisChanged) {
  const script = `
    log() { :; }; ok() { :; }; warn() { :; }; die() { echo "$*" >&2; exit 1; }
    . "${RELEASE_LIB}"
    if should_skip_self_update "$1" "$2" "$3" "$4" "$5"; then echo skip; else echo prog; fi
  `;
  const out = execFileSync(
    "bash",
    ["-c", script, "bash", installedVersion, installedSha, releaseVersion, releaseSha, clisChanged],
    { encoding: "utf-8" },
  );
  return out.trim() === "skip";
}

test("should_skip_self_update: box current + no CLI changed → skip", () => {
  assert.equal(shouldSkip("0.0.29", "abc123", "0.0.29", "abc123", "0"), true);
});

test("should_skip_self_update: box current + a CLI CHANGED → do NOT skip", () => {
  // A CLI-only upgrade on an already-current box must fall through to the
  // restart — this is the whole reason the early exit is now conditional.
  assert.equal(shouldSkip("0.0.29", "abc123", "0.0.29", "abc123", "1"), false);
});

test("should_skip_self_update: box stale + no CLI changed → do NOT skip", () => {
  assert.equal(shouldSkip("0.0.29", "abc123", "0.0.30", "def456", "0"), false);
});

test("should_skip_self_update: box stale + a CLI changed → do NOT skip", () => {
  assert.equal(shouldSkip("0.0.29", "abc123", "0.0.30", "def456", "1"), false);
});

// --- KillMode policy (BET-1192): the systemd unit patch -----------------------
//
// The systemd default KillMode=control-group SIGTERMs every process in the
// service's cgroup on stop/restart, and manta-server's tmux + pane shells live
// in that cgroup — so every restart destroyed every session. The fix narrows
// the kill to the main process with KillMode=process. `ensure_kill_policy_text`
// is the pure text transform (unit-tested directly); `ensure_server_kill_policy`
// patches the INSTALLED unit in place and daemon-reloads. The patcher must be
// idempotent and NEVER override an operator's explicit KillMode= line.

// The shipped systemd template — used by the drift guard below. The test file
// lives in scripts/lib/, so the template is one dir up under scripts/systemd/.
const MANTA_SERVICE_TEMPLATE = join(__dirname, "../systemd/manta-server.service");

const SERVICE_TEXT = `[Unit]
Description=manta box server
[Service]
Type=simple
Restart=on-failure
[Install]
WantedBy=default.target
`;

/** Source release.sh and echo the result of ensure_kill_policy_text "$KILL_TEXT". */
function killPolicyText(text) {
  // Pass the text via an env var (not argv) so arbitrary content survives
  // shell quoting; the function echoes the (possibly transformed) text.
  return execFileSync(
    "bash",
    ["-c", `log(){ :;}; ok(){ :;}; warn(){ :;}; die(){ echo "$*" >&2; exit 1; }\n. '${RELEASE_LIB}'\nensure_kill_policy_text "$KILL_TEXT"`],
    { env: { ...process.env, KILL_TEXT: text }, encoding: "utf-8" },
  );
}

test("ensure_kill_policy_text: text with no KillMode gains ONE KillMode=process right after [Service]", () => {
  const out = killPolicyText(SERVICE_TEXT);
  assert.equal(out, `[Unit]\nDescription=manta box server\n[Service]\nKillMode=process\nType=simple\nRestart=on-failure\n[Install]\nWantedBy=default.target\n`);
  assert.equal((out.match(/^KillMode=process$/gm) ?? []).length, 1, "exactly one KillMode=process");
});

test("ensure_kill_policy_text: already containing KillMode=process comes back byte-identical", () => {
  const text = `[Service]\nKillMode=process\nRestart=on-failure\n`;
  assert.equal(killPolicyText(text), text);
});

test("ensure_kill_policy_text: containing KillMode=mixed is never overridden", () => {
  const text = `[Service]\nKillMode=mixed\nRestart=on-failure\n`;
  assert.equal(killPolicyText(text), text);
});

test("ensure_kill_policy_text: applying twice equals applying once (idempotent)", () => {
  const once = killPolicyText(SERVICE_TEXT);
  assert.equal(killPolicyText(once), once);
});

test("ensure_kill_policy_text: a unit with no [Service] section is left unchanged", () => {
  const text = `[Unit]\nDescription=no service section\n`;
  assert.equal(killPolicyText(text), text);
});

/**
 * Run a unit-patching helper with `systemctl` stubbed on PATH to a recorder,
 * so a test can assert whether daemon-reload actually ran — both patchers must
 * reload ONLY when they really wrote. `build(tmpDir)` returns the shell line to
 * run (it gets the temp dir so it can place extra fixture paths there).
 * Returns { status, stdout, reloaded }.
 */
function runUnitPatcher(build) {
  const dir = mkdtempSync(join(tmpdir(), "manta-unit-patch-"));
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const calls = join(dir, "systemctl.calls");
  writeFileSync(
    join(binDir, "systemctl"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\nexit 0\n`,
    { mode: 0o755 },
  );
  const r = sourceAndRun(build(dir), { preamble: `export PATH='${binDir}':"$PATH"` });
  const reloaded = existsSync(calls)
    && readFileSync(calls, "utf8").split("\n").some((l) => l.includes("daemon-reload"));
  rmSync(dir, { recursive: true, force: true });
  return { status: r.status, stdout: r.stdout, reloaded };
}

function runServerKillPolicy(unitPath) {
  return runUnitPatcher(() => `ensure_server_kill_policy '${unitPath}'`);
}

test("ensure_server_kill_policy: a missing unit path returns 0 and creates nothing", () => {
  const missing = join(mkdtempSync(join(tmpdir(), "manta-kill-missing-")), "nope.service");
  const r = runServerKillPolicy(missing);
  assert.equal(r.status, 0);
  assert.equal(existsSync(missing), false, "must not create the unit");
  assert.equal(r.reloaded, false, "must not daemon-reload for a missing unit");
});

test("ensure_server_kill_policy: patches a unit that lacks KillMode and daemon-reloads", () => {
  const dir = mkdtempSync(join(tmpdir(), "manta-kill-"));
  const unitPath = join(dir, "manta-server.service");
  writeFileSync(unitPath, SERVICE_TEXT);
  try {
    const r = runServerKillPolicy(unitPath);
    assert.equal(r.status, 0);
    assert.match(readFileSync(unitPath, "utf8"), /^KillMode=process$/m);
    assert.equal(r.reloaded, true, "a changed unit must trigger daemon-reload");
    assert.match(r.stdout, /patched with KillMode=process/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ensure_server_kill_policy: an already-patched unit is not rewritten and not daemon-reloaded", () => {
  const dir = mkdtempSync(join(tmpdir(), "manta-kill-"));
  const unitPath = join(dir, "manta-server.service");
  const text = `[Service]\nKillMode=process\nRestart=on-failure\n`;
  writeFileSync(unitPath, text);
  try {
    const r = runServerKillPolicy(unitPath);
    assert.equal(r.status, 0);
    assert.equal(readFileSync(unitPath, "utf8"), text, "file must be byte-identical");
    assert.equal(r.reloaded, false, "no-op patch must not daemon-reload");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("drift guard: the shipped systemd template is already unchanged by ensure_kill_policy_text", () => {
  const template = readFileSync(MANTA_SERVICE_TEMPLATE, "utf8");
  assert.equal(killPolicyText(template), template);
});

// --- Claimed Claude Code version (BET-1503) ----------------------------------
//
// opencode reaches Anthropic through a plugin that authenticates AS Claude Code
// and sends a hardcoded, badly-lagging version. Anthropic refuses a request
// whose claim is below the floor for the model asked for, so a stale claim
// makes a model the user is entitled to unusable. The box therefore sets
// ANTHROPIC_CLI_VERSION on the opencode service, DERIVED from the real `claude`
// CLI (which self-update already keeps current) so the claim tracks the CLI
// rather than a constant needing a release each time Anthropic moves the floor.

// Ask release.sh for the floor rather than restating it, so raising it there
// does not turn these tests red for no reason.
const FLOOR = sourceAndRun("manta_claude_cli_version_floor").stdout.trim();

/** Source release.sh and echo `version_gte a b` as "yes"/"no". */
function versionGte(a, b) {
  const r = sourceAndRun(`if version_gte '${a}' '${b}'; then echo yes; else echo no; fi`);
  return r.stdout.trim();
}

test("version_gte: equal versions compare as >=", () => {
  assert.equal(versionGte("2.1.257", "2.1.257"), "yes");
});

test("version_gte: a higher patch component wins", () => {
  assert.equal(versionGte("2.1.258", "2.1.257"), "yes");
  assert.equal(versionGte("2.1.185", "2.1.257"), "no");
});

test("version_gte: components compare numerically, not as strings", () => {
  // The whole point: "2.1.9" > "2.1.10" is true as strings and false as numbers.
  assert.equal(versionGte("2.1.10", "2.1.9"), "yes");
  assert.equal(versionGte("2.1.9", "2.1.10"), "no");
});

test("version_gte: a missing component reads as zero, so 2.2 >= 2.1.9", () => {
  assert.equal(versionGte("2.2", "2.1.9"), "yes");
  assert.equal(versionGte("2.1", "2.1.0"), "yes");
});

test("version_gte: unparseable junk reads as zero and never compares HIGH", () => {
  assert.equal(versionGte("banana", "2.1.257"), "no");
  assert.equal(versionGte("", "0.0.1"), "no");
});

/**
 * Source release.sh with a stubbed `claude` on PATH and echo
 * resolve_anthropic_cli_version. `output` null = no claude CLI at all.
 */
function resolveClaimedVersion(output) {
  const dir = mkdtempSync(join(tmpdir(), "manta-ccver-"));
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  if (output !== null) {
    writeFileSync(join(binDir, "claude"), `#!/bin/sh\nprintf '%s\\n' '${output}'\n`, { mode: 0o755 });
  }
  // PATH is REPLACED, not prepended: a real `claude` on the runner's PATH would
  // otherwise answer for the "no CLI installed" case and make it flaky.
  const r = sourceAndRun(`resolve_anthropic_cli_version`, {
    preamble: `export PATH='${binDir}':/usr/bin:/bin`,
  });
  rmSync(dir, { recursive: true, force: true });
  return r.stdout.trim();
}

test("resolve_anthropic_cli_version: uses the box's own claude CLI when it meets the floor", () => {
  assert.equal(resolveClaimedVersion("2.1.300 (Claude Code)"), "2.1.300");
});

test("resolve_anthropic_cli_version: falls back to the floor when the CLI is older", () => {
  // The exact case that broke fable 5.1: a claim below Anthropic's gate.
  assert.equal(resolveClaimedVersion("2.1.185 (Claude Code)"), FLOOR);
});

test("resolve_anthropic_cli_version: falls back to the floor when no claude CLI exists", () => {
  // install.sh no longer installs the CLI (the app does, lazily), so this is
  // the normal state of a freshly-installed box — it must still claim a
  // supported version.
  assert.equal(resolveClaimedVersion(null), FLOOR);
});

test("resolve_anthropic_cli_version: unrecognised CLI output falls back to the floor", () => {
  assert.equal(resolveClaimedVersion("who knows"), FLOOR);
});

test("floor: at least the highest current model gate (Haiku 5.5 needs 2.1.293)", () => {
  assert.equal(versionGte(FLOOR, "2.1.293"), "yes");
});

// --- Live claim file (issue #1684) -------------------------------------------
// A CLI-only update restarts nothing, so the plugin re-reads this file per
// request instead of relying on the service env.

/** Run write_claude_cli_version_file in a scratch dir; returns { dir, file, result }. */
function runWriteClaimFile({ existing, version, claudeOutput, passFile = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "manta-claimfile-"));
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  if (claudeOutput != null) {
    writeFileSync(join(binDir, "claude"), `#!/bin/sh\nprintf '%s\\n' '${claudeOutput}'\n`, { mode: 0o755 });
  }
  const file = join(dir, "state", ".manta", "claude-cli-version");
  if (existing != null) {
    mkdirSync(join(dir, "state", ".manta"), { recursive: true });
    writeFileSync(file, existing);
  }
  const args = [passFile ? `'${file}'` : "", version != null ? `'${version}'` : ""].join(" ").trim();
  const result = sourceAndRun(`write_claude_cli_version_file ${args}`, {
    preamble: `export PATH='${binDir}':/usr/bin:/bin; export MANTA_STATE_HOME='${join(dir, "state")}'`,
  });
  return { dir, file, result };
}

test("write_claude_cli_version_file: writes the version atomically when the file is absent", () => {
  const { dir, file, result } = runWriteClaimFile({ version: "2.1.301" });
  try {
    assert.equal(result.status, 0);
    assert.equal(readFileSync(file, "utf8"), "2.1.301\n");
    assert.deepEqual(readdirSync(join(dir, "state", ".manta")), ["claude-cli-version"], "no temp file left behind");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("write_claude_cli_version_file: replaces a stale value", () => {
  const { dir, file } = runWriteClaimFile({ existing: "2.1.207\n", version: "2.1.301" });
  try {
    assert.equal(readFileSync(file, "utf8"), "2.1.301\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("write_claude_cli_version_file: an unchanged value is not rewritten", () => {
  const { dir, file, result } = runWriteClaimFile({ existing: "2.1.301\n", version: "2.1.301" });
  try {
    assert.equal(result.status, 0);
    assert.doesNotMatch(result.stdout, /now 2\.1\.301/, "no write, so no log line");
    assert.equal(readFileSync(file, "utf8"), "2.1.301\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("write_claude_cli_version_file: junk or empty versions leave the file alone", () => {
  for (const version of ["banana", "", "v2"]) {
    const { dir, file, result } = runWriteClaimFile({ existing: "2.1.301\n", version });
    try {
      assert.equal(result.status, 0);
      assert.equal(readFileSync(file, "utf8"), "2.1.301\n", `version ${JSON.stringify(version)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("write_claude_cli_version_file: defaults to the real CLI's version", () => {
  const { dir, file } = runWriteClaimFile({ claudeOutput: "2.1.305 (Claude Code)" });
  try {
    assert.equal(readFileSync(file, "utf8"), "2.1.305\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("write_claude_cli_version_file: no claude CLI and no file leaves nothing written", () => {
  const { dir, file, result } = runWriteClaimFile({});
  try {
    assert.equal(result.status, 0);
    assert.equal(existsSync(file), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("self-update refreshes the claim file after the CLI step", () => {
  const script = readFileSync(join(dirname(RELEASE_LIB), "..", "self-update.sh"), "utf8");
  assert.match(script, /write_claude_cli_version_file "\$STATE_HOME\/\.manta\/claude-cli-version"/);
});

/** Source release.sh and echo ensure_cli_version_text "$UNIT_TEXT" <version>. */
function cliVersionText(text, version) {
  return execFileSync(
    "bash",
    ["-c", `log(){ :;}; ok(){ :;}; warn(){ :;}; die(){ echo "$*" >&2; exit 1; }\n. '${RELEASE_LIB}'\nensure_cli_version_text "$UNIT_TEXT" '${version}'`],
    { env: { ...process.env, UNIT_TEXT: text }, encoding: "utf-8" },
  );
}

const OC_SERVICE_TEXT = `[Unit]
Description=opencode server
[Service]
Type=simple
Restart=on-failure
[Install]
WantedBy=default.target
`;

test("ensure_cli_version_text: a unit with no claim gains ONE right after [Service]", () => {
  const out = cliVersionText(OC_SERVICE_TEXT, "2.1.257");
  assert.match(out, /^\[Service\]\nEnvironment=ANTHROPIC_CLI_VERSION=2\.1\.257$/m);
  assert.equal((out.match(/^Environment=ANTHROPIC_CLI_VERSION=/gm) ?? []).length, 1);
});

test("ensure_cli_version_text: applying twice equals applying once (idempotent)", () => {
  const once = cliVersionText(OC_SERVICE_TEXT, "2.1.257");
  assert.equal(cliVersionText(once, "2.1.257"), once);
});

test("ensure_cli_version_text: a STALE claim is replaced in place, not duplicated", () => {
  const text = `[Service]\nEnvironment=ANTHROPIC_CLI_VERSION=2.1.185\nRestart=on-failure\n`;
  const out = cliVersionText(text, "2.1.257");
  assert.match(out, /^Environment=ANTHROPIC_CLI_VERSION=2\.1\.257$/m);
  assert.equal((out.match(/^Environment=ANTHROPIC_CLI_VERSION=/gm) ?? []).length, 1);
});

test("ensure_cli_version_text: a HIGHER existing claim is never downgraded", () => {
  // Monotonic on purpose: an operator (or a newer box) who set a higher value
  // must not have it walked back by an older floor.
  const text = `[Service]\nEnvironment=ANTHROPIC_CLI_VERSION=2.9.0\nRestart=on-failure\n`;
  assert.equal(cliVersionText(text, "2.1.257"), text);
});

test("ensure_cli_version_text: a unit with no [Service] section is left unchanged", () => {
  const text = `[Unit]\nDescription=no service section\n`;
  assert.equal(cliVersionText(text, "2.1.257"), text);
});

function runEnsureOpencodeCliVersion(unitPath, version) {
  // The plist argument points at a path that does not exist, so the macOS
  // branch is inert on a Linux runner and this stays a pure systemd test.
  return runUnitPatcher(
    (dir) => `ensure_opencode_cli_version '${version}' '${unitPath}' '${join(dir, "absent.plist")}'`,
  );
}

test("ensure_opencode_cli_version: a missing unit returns 0 and creates nothing", () => {
  const missing = join(mkdtempSync(join(tmpdir(), "manta-ccver-missing-")), "nope.service");
  const r = runEnsureOpencodeCliVersion(missing, "2.1.257");
  assert.equal(r.status, 0);
  assert.equal(existsSync(missing), false, "must not create the unit");
  assert.equal(r.reloaded, false);
});

test("ensure_opencode_cli_version: patches an unclaimed unit and daemon-reloads", () => {
  const dir = mkdtempSync(join(tmpdir(), "manta-ccver-"));
  const unitPath = join(dir, "opencode-serve.service");
  writeFileSync(unitPath, OC_SERVICE_TEXT);
  try {
    const r = runEnsureOpencodeCliVersion(unitPath, "2.1.257");
    assert.equal(r.status, 0);
    assert.match(readFileSync(unitPath, "utf8"), /^Environment=ANTHROPIC_CLI_VERSION=2\.1\.257$/m);
    assert.equal(r.reloaded, true, "a changed unit must be daemon-reloaded before the restart");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ensure_opencode_cli_version: upgrades the stale claim a hand-patched box already carries", () => {
  // The dev box was hand-patched before this shipped; an update must move it
  // forward rather than leave the manual edit frozen.
  const dir = mkdtempSync(join(tmpdir(), "manta-ccver-"));
  const unitPath = join(dir, "opencode-serve.service");
  writeFileSync(unitPath, `[Service]\nEnvironment=ANTHROPIC_CLI_VERSION=2.1.185\nRestart=on-failure\n`);
  try {
    const r = runEnsureOpencodeCliVersion(unitPath, "2.1.300");
    assert.equal(r.status, 0);
    assert.match(readFileSync(unitPath, "utf8"), /^Environment=ANTHROPIC_CLI_VERSION=2\.1\.300$/m);
    assert.equal(r.reloaded, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ensure_opencode_cli_version: an already-current unit is not rewritten and not reloaded", () => {
  const dir = mkdtempSync(join(tmpdir(), "manta-ccver-"));
  const unitPath = join(dir, "opencode-serve.service");
  const text = `[Service]\nEnvironment=ANTHROPIC_CLI_VERSION=2.1.257\nRestart=on-failure\n`;
  writeFileSync(unitPath, text);
  try {
    const r = runEnsureOpencodeCliVersion(unitPath, "2.1.257");
    assert.equal(r.status, 0);
    assert.equal(readFileSync(unitPath, "utf8"), text, "file must be byte-identical");
    assert.equal(r.reloaded, false, "no-op patch must not daemon-reload");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A launchd whose bootout is asynchronous: the agent stays listed for `teardown` more prints, and a bootstrap before it
// is gone fails the way macOS does.
function runMacCliVersionPatch(teardown) {
  const dir = mkdtempSync(join(tmpdir(), "manta-ccver-mac-"));
  const plist = join(dir, "com.mantaui.opencode.plist");
  writeFileSync(plist, "<plist/>");
  writeFileSync(join(dir, "PlistBuddy"), `#!/bin/sh\ncase "$2" in Print*) exit 1 ;; esac\n`, { mode: 0o755 });
  writeFileSync(join(dir, "listed"), "");
  writeFileSync(
    join(dir, "launchctl"),
    `#!/bin/sh
cd '${dir}'
case "$1" in
  bootout) echo ${teardown} > leaving ;;
  print)
    if [ -f leaving ]; then
      left=$(($(cat leaving) - 1)); echo $left > leaving
      [ $left -ge 0 ] && exit 0
      rm -f leaving listed
    fi
    [ -f listed ] ;;
  bootstrap)
    if [ -f listed ]; then echo "Bootstrap failed: 5: Input/output error" >&2; exit 5; fi
    : > listed ;;
esac
`,
    { mode: 0o755 },
  );
  try {
    const r = sourceAndRun(
      `ensure_opencode_cli_version '2.1.257' '${join(dir, "absent.service")}' '${plist}' '${join(dir, "PlistBuddy")}'`,
      { preamble: `export PATH='${dir}':"$PATH"\nsleep() { :; }` },
    );
    // Loaded = listed, with no teardown still pending.
    return { ...r, loaded: existsSync(join(dir, "listed")) && !existsSync(join(dir, "leaving")) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("ensure_opencode_cli_version: macOS waits for bootout to finish, so the opencode agent stays loaded (#251)", () => {
  // 100 polls of 0.2 s = 20 s, launchd's default grace before it kills a job that is slow to stop.
  const r = runMacCliVersionPatch(100);
  assert.equal(r.status, 0);
  assert.equal(r.loaded, true, r.stdout);
});

// --- NoNewPrivileges on the opencode unit (#84) --------------------------------
//
// Agents run shell commands as children of opencode-serve. A user unit with
// NoNewPrivileges=yes makes direct `sudo` (setuid) fail; agents may still gain
// root through other services. Fresh installs get it from
// the template; installed boxes get it from ensure_opencode_no_new_privileges
// before the update's opencode restart. An operator's explicit line wins.

/** Source release.sh and echo ensure_no_new_privs_text "$UNIT_TEXT". */
function noNewPrivsText(text) {
  return execFileSync(
    "bash",
    ["-c", `log(){ :;}; ok(){ :;}; warn(){ :;}; die(){ echo "$*" >&2; exit 1; }\n. '${RELEASE_LIB}'\nensure_no_new_privs_text "$UNIT_TEXT"`],
    { env: { ...process.env, UNIT_TEXT: text }, encoding: "utf-8" },
  );
}

test("ensure_no_new_privs_text: a unit without it gains ONE NoNewPrivileges=yes right after [Service]", () => {
  const out = noNewPrivsText(OC_SERVICE_TEXT);
  assert.equal(out, `[Unit]\nDescription=opencode server\n[Service]\nNoNewPrivileges=yes\nType=simple\nRestart=on-failure\n[Install]\nWantedBy=default.target\n`);
});

test("ensure_no_new_privs_text: applying twice equals applying once (idempotent)", () => {
  const once = noNewPrivsText(OC_SERVICE_TEXT);
  assert.equal(noNewPrivsText(once), once);
});

test("ensure_no_new_privs_text: an operator's explicit NoNewPrivileges=no is never overridden", () => {
  const text = `[Service]\nNoNewPrivileges=no\nRestart=on-failure\n`;
  assert.equal(noNewPrivsText(text), text);
});

test("ensure_no_new_privs_text: a commented-out line does not count as set", () => {
  const out = noNewPrivsText(`[Service]\n#NoNewPrivileges=yes\nRestart=on-failure\n`);
  assert.match(out, /^NoNewPrivileges=yes$/m);
});

test("ensure_no_new_privs_text: a unit with no [Service] section is left unchanged", () => {
  const text = `[Unit]\nDescription=no service section\n`;
  assert.equal(noNewPrivsText(text), text);
});

function runEnsureOpencodeNoNewPrivileges(unitPath) {
  return runUnitPatcher(() => `ensure_opencode_no_new_privileges '${unitPath}'`);
}

test("ensure_opencode_no_new_privileges: a missing unit returns 0 and creates nothing", () => {
  const missing = join(mkdtempSync(join(tmpdir(), "manta-nnp-missing-")), "nope.service");
  const r = runEnsureOpencodeNoNewPrivileges(missing);
  assert.equal(r.status, 0);
  assert.equal(existsSync(missing), false, "must not create the unit");
  assert.equal(r.reloaded, false);
});

test("ensure_opencode_no_new_privileges: patches an installed unit and daemon-reloads", () => {
  const dir = mkdtempSync(join(tmpdir(), "manta-nnp-"));
  const unitPath = join(dir, "opencode-serve.service");
  writeFileSync(unitPath, OC_SERVICE_TEXT);
  try {
    const r = runEnsureOpencodeNoNewPrivileges(unitPath);
    assert.equal(r.status, 0);
    assert.match(readFileSync(unitPath, "utf8"), /^NoNewPrivileges=yes$/m);
    assert.equal(r.reloaded, true, "a changed unit must be daemon-reloaded before the restart");
    assert.match(r.stdout, /NoNewPrivileges=yes/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ensure_opencode_no_new_privileges: an already-patched unit is not rewritten and not reloaded", () => {
  const dir = mkdtempSync(join(tmpdir(), "manta-nnp-"));
  const unitPath = join(dir, "opencode-serve.service");
  const text = `[Service]\nNoNewPrivileges=yes\nOOMPolicy=continue\nRestart=on-failure\n`;
  writeFileSync(unitPath, text);
  try {
    const r = runEnsureOpencodeNoNewPrivileges(unitPath);
    assert.equal(r.status, 0);
    assert.equal(readFileSync(unitPath, "utf8"), text, "file must be byte-identical");
    assert.equal(r.reloaded, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("NoNewPrivileges wiring: the shipped opencode template has it, and self-update patches it before the restart", () => {
  const tpl = readFileSync(join(__dirname, "../systemd/opencode-serve.service"), "utf8");
  assert.match(tpl, /^NoNewPrivileges=yes$/m);
  assert.equal(noNewPrivsText(tpl), tpl, "the template must already be what the patcher would produce");
  const script = readFileSync(join(__dirname, "../self-update.sh"), "utf8");
  const call = script.indexOf("ensure_opencode_no_new_privileges\n");
  assert.ok(call > 0, "self-update.sh must call ensure_opencode_no_new_privileges");
  assert.ok(call < script.indexOf("systemctl --user restart opencode-serve"), "the patch must land before the restart");
});

// --- OOMPolicy=continue on the opencode unit -----------------------------------
//
// systemd's usual default (stop) takes the whole opencode-serve unit down when
// the kernel kills ONE process in it for lack of memory, cutting off every task.

/** Source release.sh and echo ensure_oom_policy_text "$UNIT_TEXT". */
function oomPolicyText(text) {
  return execFileSync(
    "bash",
    ["-c", `log(){ :;}; ok(){ :;}; warn(){ :;}; die(){ echo "$*" >&2; exit 1; }\n. '${RELEASE_LIB}'\nensure_oom_policy_text "$UNIT_TEXT"`],
    { env: { ...process.env, UNIT_TEXT: text }, encoding: "utf-8" },
  );
}

test("ensure_oom_policy_text: a unit without it gains ONE OOMPolicy=continue right after [Service]", () => {
  assert.equal(
    oomPolicyText(OC_SERVICE_TEXT),
    `[Unit]\nDescription=opencode server\n[Service]\nOOMPolicy=continue\nType=simple\nRestart=on-failure\n[Install]\nWantedBy=default.target\n`,
  );
});

test("ensure_oom_policy_text: applying twice equals applying once (idempotent)", () => {
  const once = oomPolicyText(OC_SERVICE_TEXT);
  assert.equal(oomPolicyText(once), once);
});

test("ensure_oom_policy_text: an OOMPolicy= line already there stays as it is", () => {
  const text = `[Service]\nOOMPolicy=stop\nRestart=on-failure\n`;
  assert.equal(oomPolicyText(text), text);
});

test("ensure_oom_policy_text: a unit with no [Service] section is left unchanged", () => {
  const text = `[Unit]\nDescription=no service section\n`;
  assert.equal(oomPolicyText(text), text);
});

test("ensure_opencode_no_new_privileges: a unit that already has NoNewPrivileges still gains OOMPolicy=continue, and a second run is a no-op", () => {
  const dir = mkdtempSync(join(tmpdir(), "manta-oom-"));
  const unitPath = join(dir, "opencode-serve.service");
  writeFileSync(unitPath, `[Service]\nNoNewPrivileges=no\nRestart=on-failure\n`);
  try {
    const r = runEnsureOpencodeNoNewPrivileges(unitPath);
    assert.equal(r.status, 0);
    const text = readFileSync(unitPath, "utf8");
    assert.match(text, /^OOMPolicy=continue$/m);
    assert.match(text, /^NoNewPrivileges=no$/m);
    assert.equal(r.reloaded, true);
    const again = runEnsureOpencodeNoNewPrivileges(unitPath);
    assert.equal(again.status, 0);
    assert.equal(again.reloaded, false);
    assert.equal(readFileSync(unitPath, "utf8"), text);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OOMPolicy wiring: the shipped opencode template has it, as the patcher would produce", () => {
  const tpl = readFileSync(join(__dirname, "../systemd/opencode-serve.service"), "utf8");
  assert.match(tpl, /^OOMPolicy=continue$/m);
  assert.equal(oomPolicyText(tpl), tpl);
});

test("drift guard: the shipped opencode template carries the placeholder, and install.sh substitutes it", () => {
  // The two halves of the fix must stay wired together: a template that lost
  // its placeholder, or an installer that stopped substituting one, would ship
  // a literal @@ANTHROPIC_CLI_VERSION@@ into a live unit.
  const tpl = readFileSync(join(__dirname, "../systemd/opencode-serve.service"), "utf8");
  assert.match(tpl, /^Environment=ANTHROPIC_CLI_VERSION=@@ANTHROPIC_CLI_VERSION@@$/m);
  const plist = readFileSync(join(__dirname, "../launchd/com.mantaui.opencode.plist"), "utf8");
  assert.match(plist, /<string>@@ANTHROPIC_CLI_VERSION@@<\/string>/);
  const installer = readFileSync(join(__dirname, "../install.sh"), "utf8");
  assert.match(installer, /--placeholder ANTHROPIC_CLI_VERSION="\$\(resolve_anthropic_cli_version\)"/);
  assert.match(installer, /s\|@@ANTHROPIC_CLI_VERSION@@\|\$\(resolve_anthropic_cli_version\)\|g/);
});

// --- opencode_restart_plan -----------------------------------------------------

test("opencode_restart_plan: payload → both; opencode OR a plugin change alone → opencode only; else none", () => {
  const plan = (p, o, g, m = 0) => sourceAndRun(`opencode_restart_plan ${p} ${o} ${g} ${m}`).stdout.trim();
  assert.equal(plan(1, 0, 0), "both");
  assert.equal(plan(1, 1, 1), "both");
  assert.equal(plan(0, 1, 0), "opencode");
  assert.equal(plan(0, 0, 1), "opencode", "a plugin-only change restarts opencode (it loads plugins at startup)");
  assert.equal(plan(0, 0, 0), "none");
});

test("opencode_restart_plan: a pending V1 → V2 migration never lets the updater bounce opencode — server only, and only when the payload was replaced", () => {
  const plan = (p, o, g) => sourceAndRun(`opencode_restart_plan ${p} ${o} ${g} 1`).stdout.trim();
  assert.equal(plan(1, 1, 1), "server");
  assert.equal(plan(1, 0, 0), "server");
  assert.equal(plan(0, 1, 1), "none");
  assert.equal(plan(0, 0, 0), "none");
});

test("self-update.sh prepares OpenCode V2 once and feeds it into the restart decision; the V1 tool/plugin refresh and `opencode upgrade` are gone", () => {
  const src = readFileSync(join(__dirname, "..", "self-update.sh"), "utf8");
  assert.match(src, /upgradeV2Prepare\.mjs" prepare --home "\$MANTA_HOME"/);
  assert.match(src, /opencode_restart_plan "\$PAYLOAD_REPLACED" "\$OPENCODE_CHANGED" "\$PLUGINS_CHANGED" "\$MIGRATION_NEEDED"/);
  assert.doesNotMatch(src, /^refresh_opencode_tools\b/m);
  assert.doesNotMatch(src, /sync_opencode_plugins/);
  assert.doesNotMatch(src, /opencode upgrade"?\s*$/m);
  const install = readFileSync(join(__dirname, "..", "install.sh"), "utf8");
  assert.doesNotMatch(install, /sync_opencode_plugins|opencode\.ai\/install/);
  assert.match(install, /upgradeV2Prepare\.mjs" prepare --home "\$MANTA_HOME"/);
});

// --- previous-release.json (rollback target) -----------------------------------------------

test("write_previous_release: JSON {git_sha, version, at}, 0600, atomic; refuses an empty/non-hex sha and sanitises the version", () => {
  const dir = mkdtempSync(join(tmpdir(), "manta-prev-"));
  try {
    const f = join(dir, "state", ".manta", "previous-release.json");
    const r = sourceAndRun(`write_previous_release '${f}' abc1234def '1.2.3-beta.1'; echo rc=$?`);
    assert.match(r.stdout, /rc=0/);
    const j = JSON.parse(readFileSync(f, "utf8"));
    assert.equal(j.git_sha, "abc1234def");
    assert.equal(j.version, "1.2.3-beta.1");
    assert.match(j.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.equal(statSync(f).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(dirname(f)), ["previous-release.json"], "no temp file left");

    const before = readFileSync(f, "utf8");
    assert.match(sourceAndRun(`write_previous_release '${f}' '' '1.0.0'; echo rc=$?`).stdout, /rc=1/);
    assert.match(sourceAndRun(`write_previous_release '${f}' 'zzzz' '1.0.0'; echo rc=$?`).stdout, /rc=1/);
    assert.equal(readFileSync(f, "utf8"), before, "a refused write never clobbers the record");

    sourceAndRun(`write_previous_release '${f}' abc1234 '1.0";rm -rf /'`);
    assert.equal(JSON.parse(readFileSync(f, "utf8")).version, "", "an unsafe version is dropped, not injected");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("release_sha_matches: prefix either way, >=7 hex chars, nothing else", () => {
  const m = (a, b) => sourceAndRun(`release_sha_matches '${a}' '${b}'; echo $?`).stdout.trim();
  const full = "0123456789abcdef0123456789abcdef01234567";
  assert.equal(m(full, full), "0");
  assert.equal(m(full.slice(0, 7), full), "0");
  assert.equal(m(full, full.slice(0, 12)), "0");
  assert.equal(m(full.slice(0, 6), full), "1", "too short");
  assert.equal(m("fedcba9876", full), "1");
  assert.equal(m("", full), "1");
  assert.equal(m("main", full), "1");
});

// ---------------------------------------------------------------------------
// Heap snapshot on out-of-memory (2026-11-30): manta-server runs under
// `node --diagnostic-dir=<state>/.manta/heap-snapshots` (the server itself turns the snapshot on at start,
// only when the disk has room: src/server/heapSnapshots.mjs)
// in ALL THREE supervisors (systemd unit, LaunchAgent, install.sh's nohup
// fallback), and existing boxes get it by an in-place patch from self-update.
// ---------------------------------------------------------------------------

const STATIC_FLAG = "--heapsnapshot-near-heap-limit";

test("heap_snapshot_dir: <state home>/.manta/heap-snapshots, honouring MANTA_STATE_HOME like self-update does", () => {
  const home = sourceAndRun(`heap_snapshot_dir`, { preamble: `unset MANTA_STATE_HOME; HOME=/h/me` });
  assert.equal(home.stdout.trim(), "/h/me/.manta/heap-snapshots");
  const sandboxed = sourceAndRun(`heap_snapshot_dir`, { preamble: `MANTA_STATE_HOME=/sandbox; HOME=/h/me` });
  assert.equal(sandboxed.stdout.trim(), "/sandbox/.manta/heap-snapshots");
});

/** Source release.sh and echo ensure_heap_snapshot_exec_text "$UNIT_TEXT" <dir>. */
function heapExecText(text, dir = "/h/.manta/heap-snapshots") {
  return execFileSync(
    "bash",
    ["-c", `log(){ :;}; ok(){ :;}; warn(){ :;}; die(){ echo "$*" >&2; exit 1; }\n. '${RELEASE_LIB}'\nensure_heap_snapshot_exec_text "$UNIT_TEXT" '${dir}'`],
    { env: { ...process.env, UNIT_TEXT: text }, encoding: "utf-8" },
  );
}

const SERVER_UNIT_TEXT = `[Unit]
Description=manta box server
[Service]
Type=simple
WorkingDirectory=/h/manta
ExecStart=/h/manta/runtime/node/bin/node /h/manta/src/server/index.mjs
Environment=MANTA_MOBILE_PORT=8787
Restart=on-failure
[Install]
WantedBy=default.target
`;

test("ensure_heap_snapshot_exec_text: the server's ExecStart gains --diagnostic-dir (only) between node and the script", () => {
  const out = heapExecText(SERVER_UNIT_TEXT);
  assert.match(
    out,
    /^ExecStart=\/h\/manta\/runtime\/node\/bin\/node --diagnostic-dir=\/h\/\.manta\/heap-snapshots \/h\/manta\/src\/server\/index\.mjs$/m,
  );
  assert.equal((out.match(/^ExecStart=/gm) ?? []).length, 1);
  assert.equal(out.replace(/^ExecStart=.*\n/m, ""), SERVER_UNIT_TEXT.replace(/^ExecStart=.*\n/m, ""), "nothing else changes");
});

test("ensure_heap_snapshot_exec_text: applying twice equals applying once (idempotent)", () => {
  const once = heapExecText(SERVER_UNIT_TEXT);
  assert.equal(heapExecText(once), once);
});

test("ensure_heap_snapshot_exec_text: a unit that already carries a --diagnostic-dir (any dir) comes back byte-identical", () => {
  const text = SERVER_UNIT_TEXT.replace("node /h/manta", "node --diagnostic-dir=/elsewhere /h/manta");
  assert.equal(heapExecText(text), text);
});

test("ensure_heap_snapshot_exec_text: other node arguments an operator added are kept", () => {
  const text = SERVER_UNIT_TEXT.replace("bin/node /h/manta", "bin/node --max-old-space-size=6144 /h/manta");
  const out = heapExecText(text);
  assert.match(out, /^ExecStart=\S+ --max-old-space-size=6144 --diagnostic-dir=\S+ \/h\/manta\/src\/server\/index\.mjs$/m);
});

test("ensure_heap_snapshot_exec_text: a unit whose ExecStart is not the manta server (opencode-serve) is left alone", () => {
  const text = `[Service]\nExecStart=/usr/local/bin/opencode serve --port 4096\n`;
  assert.equal(heapExecText(text), text);
  const none = `[Unit]\nDescription=x\n`;
  assert.equal(heapExecText(none), none);
});

function runEnsureServerHeap(unitPath, dir, extra = "") {
  return runUnitPatcher(
    (tmp) => `${extra}\nensure_server_heap_snapshots '${dir}' '${unitPath}' '${join(tmp, "absent.plist")}'`,
  );
}

test("ensure_server_heap_snapshots: a missing unit returns 0 and creates nothing", () => {
  const base = mkdtempSync(join(tmpdir(), "manta-heap-missing-"));
  const dir = join(base, "heap-snapshots");
  const missing = join(base, "nope.service");
  try {
    const r = runEnsureServerHeap(missing, dir);
    assert.equal(r.status, 0);
    assert.equal(existsSync(missing), false);
    assert.equal(r.reloaded, false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("ensure_server_heap_snapshots: patches the unit, creates the 0700 directory, and daemon-reloads", () => {
  const base = mkdtempSync(join(tmpdir(), "manta-heap-"));
  const unitPath = join(base, "manta-server.service");
  const dir = join(base, "state", ".manta", "heap-snapshots");
  writeFileSync(unitPath, SERVER_UNIT_TEXT);
  try {
    const r = runEnsureServerHeap(unitPath, dir);
    assert.equal(r.status, 0);
    const patched = readFileSync(unitPath, "utf8");
    assert.ok(patched.includes(` --diagnostic-dir=${dir} `), patched);
    assert.ok(!patched.includes(STATIC_FLAG), "the server decides at start whether to snapshot, not the unit");
    assert.equal(r.reloaded, true, "systemd must be told about the changed unit before the restart");
    assert.equal(statSync(dir).mode & 0o777, 0o700);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("ensure_server_heap_snapshots: never restarts anything itself on systemd", () => {
  const base = mkdtempSync(join(tmpdir(), "manta-heap-"));
  const unitPath = join(base, "manta-server.service");
  writeFileSync(unitPath, SERVER_UNIT_TEXT);
  const binDir = join(base, "bin");
  mkdirSync(binDir);
  const calls = join(base, "calls");
  for (const tool of ["systemctl", "launchctl"]) {
    writeFileSync(join(binDir, tool), `#!/bin/sh\nprintf '${tool} %s\\n' "$*" >> '${calls}'\nexit 0\n`, { mode: 0o755 });
  }
  try {
    const r = sourceAndRun(`ensure_server_heap_snapshots '${join(base, "h")}' '${unitPath}' '${join(base, "absent.plist")}'`, {
      preamble: `export PATH='${binDir}':"$PATH"`,
    });
    assert.equal(r.status, 0);
    const recorded = readFileSync(calls, "utf8");
    assert.match(recorded, /daemon-reload/);
    assert.doesNotMatch(recorded, /restart|stop|start|kickstart|bootout/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("ensure_server_heap_snapshots: an already-patched unit is not rewritten and not reloaded", () => {
  const base = mkdtempSync(join(tmpdir(), "manta-heap-"));
  const unitPath = join(base, "manta-server.service");
  const dir = join(base, "h");
  writeFileSync(unitPath, heapExecText(SERVER_UNIT_TEXT, dir));
  const before = readFileSync(unitPath, "utf8");
  try {
    const r = runEnsureServerHeap(unitPath, dir);
    assert.equal(r.status, 0);
    assert.equal(readFileSync(unitPath, "utf8"), before);
    assert.equal(r.reloaded, false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("ensure_server_heap_snapshots: a daemon-reload failure warns and still returns 0 (never fails an update)", () => {
  const base = mkdtempSync(join(tmpdir(), "manta-heap-"));
  const unitPath = join(base, "manta-server.service");
  writeFileSync(unitPath, SERVER_UNIT_TEXT);
  const binDir = join(base, "bin");
  mkdirSync(binDir);
  writeFileSync(join(binDir, "systemctl"), `#!/bin/sh\nexit 1\n`, { mode: 0o755 });
  try {
    const r = sourceAndRun(`ensure_server_heap_snapshots '${join(base, "h")}' '${unitPath}' '${join(base, "absent.plist")}'`, {
      preamble: `export PATH='${binDir}':"$PATH"`,
    });
    assert.equal(r.status, 0);
    assert.doesNotMatch(r.stdout, /now has --diagnostic-dir/, "must not claim success when systemd refused the reload");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("ensure_server_heap_snapshots (macOS): inserts the flag after the node binary and never calls launchctl", () => {
  const base = mkdtempSync(join(tmpdir(), "manta-heap-mac-"));
  const plist = join(base, "com.mantaui.server.plist");
  writeFileSync(plist, "stub\n");
  const binDir = join(base, "bin");
  mkdirSync(binDir);
  const calls = join(base, "calls");
  const argsFile = join(base, "args"); // the fake PlistBuddy's ProgramArguments
  writeFileSync(argsFile, "/h/manta/runtime/node/bin/node\n/h/manta/src/server/index.mjs\n");
  // Fake PlistBuddy: `Print :ProgramArguments` lists the array; `Add :ProgramArguments:<i> string <v>` inserts at <i>.
  const fakeBuddy = join(binDir, "PlistBuddy");
  writeFileSync(
    fakeBuddy,
    `#!/bin/bash
cmd="$2"
printf 'buddy %s\\n' "$cmd" >> '${calls}'
case "$cmd" in
  "Print :ProgramArguments") printf 'Array {\\n'; sed 's/^/    /' '${argsFile}'; printf '}\\n';;
  "Add :ProgramArguments:"*) idx="\${cmd#Add :ProgramArguments:}"; idx="\${idx%% *}"; val="\${cmd#*string }";
     awk -v i="$idx" -v v="$val" 'BEGIN{n=0} { if (n==i) print v; print; n++ } END { if (n<=i) print v }' '${argsFile}' > '${argsFile}.new' && mv '${argsFile}.new' '${argsFile}';;
esac
exit 0
`,
    { mode: 0o755 },
  );
  writeFileSync(join(binDir, "launchctl"), `#!/bin/sh\nprintf 'launchctl %s\\n' "$*" >> '${calls}'\n[ "$1" = print ] && exit 1\nexit 0\n`, { mode: 0o755 });
  const run = () =>
    sourceAndRun(
      `ensure_server_heap_snapshots '/h/.manta/heap-snapshots' '${join(base, "absent.service")}' '${plist}' '${fakeBuddy}'`,
      { preamble: `export PATH='${binDir}':"$PATH"` },
    );
  try {
    const r = run();
    assert.equal(r.status, 0, r.stdout);
    assert.deepEqual(readFileSync(argsFile, "utf8").trim().split("\n"), [
      "/h/manta/runtime/node/bin/node",
      "--diagnostic-dir=/h/.manta/heap-snapshots",
      "/h/manta/src/server/index.mjs",
    ]);
    // Unloading the service from inside an update kills the updater before it can load it again (#335).
    assert.doesNotMatch(readFileSync(calls, "utf8"), /launchctl/);
    assert.match(r.stdout, /next time launchd loads/);
    // second run: already there -> no further edits
    writeFileSync(calls, "");
    const r2 = run();
    assert.equal(r2.status, 0);
    assert.doesNotMatch(readFileSync(calls, "utf8"), /Add|launchctl/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("drift guard: all THREE supervisors start the server with the heap-snapshot flags, install.sh renders them, self-update patches before restarting", () => {
  const tpl = readFileSync(join(__dirname, "../systemd/manta-server.service"), "utf8");
  assert.match(
    tpl,
    /^ExecStart=@@NODE_BIN@@ --diagnostic-dir=@@HEAP_SNAPSHOT_DIR@@ @@MANTA_HOME@@\/src\/server\/index\.mjs$/m,
  );
  assert.doesNotMatch(tpl, /max-old-space-size/, "the heap limit is deliberately left alone");
  assert.doesNotMatch(tpl, /heapsnapshot-near-heap-limit/, "no static flag: the server enables the snapshot only when there is room");
  const plist = readFileSync(join(__dirname, "../launchd/com.mantaui.server.plist"), "utf8");
  assert.match(
    plist,
    /<string>@@NODE_BIN@@<\/string>\s*<string>--diagnostic-dir=@@HEAP_SNAPSHOT_DIR@@<\/string>\s*<string>@@MANTA_HOME@@\/src\/server\/index\.mjs<\/string>/,
  );
  assert.doesNotMatch(plist, /max-old-space-size/);
  assert.doesNotMatch(plist, /heapsnapshot-near-heap-limit/);
  const installer = readFileSync(join(__dirname, "../install.sh"), "utf8");
  // systemd sed + the shared launchd renderer both substitute the placeholder
  const subs = installer.match(/s\|@@HEAP_SNAPSHOT_DIR@@\|\$\(heap_snapshot_dir\)\|g/g) ?? [];
  assert.equal(subs.length, 2, "systemd render and install_launchd_agent must both substitute @@HEAP_SNAPSHOT_DIR@@");
  // nohup fallback
  assert.match(
    installer,
    /nohup "\$NODE" --diagnostic-dir="\$\(heap_snapshot_dir\)" "\$MANTA_HOME\/src\/server\/index\.mjs"/,
  );
  assert.doesNotMatch(installer, /heapsnapshot-near-heap-limit/, "install.sh never passes the static flag");
  // piped installs need the helper too
  const syncSrc = readFileSync(join(__dirname, "../sync-release-fallback.mjs"), "utf8");
  assert.match(syncSrc, /"heap_snapshot_dir"/);
  // self-update patches right before the restart, and does not add a restart of its own
  const su = readFileSync(join(__dirname, "../self-update.sh"), "utf8");
  const restartFn = su.slice(su.indexOf("restart_server() {"), su.indexOf("wait_server_healthy() {"));
  assert.match(restartFn, /ensure_server_heap_snapshots/);
  assert.ok(
    restartFn.indexOf("ensure_server_heap_snapshots") < restartFn.indexOf("systemctl --user restart manta-server.service"),
    "patch + daemon-reload must come before the restart",
  );
  assert.doesNotMatch(restartFn, /MANTA_SERVER_RESTARTED_BY_PATCH|bootout/, "macOS: always kickstart, never unload");
  assert.match(restartFn, /launchctl kickstart -k "gui\/\$\(id -u\)\/com\.mantaui\.server"/);
  assert.equal((su.match(/systemctl --user restart manta-server/g) ?? []).length, 1, "no extra restart");
});

// ---------------------------------------------------------------------------
// Graceful restarts (send-responsiveness spec, step 7): the unit settings that go with the server's SIGTERM drain
// (src/server/drain.mjs): a stop timeout longer than the drain, and a tunnel that is not restarted with the server.
// ---------------------------------------------------------------------------

function shellText(fn, text, ...args) {
  return execFileSync(
    "bash",
    ["-c", `log(){ :;}; ok(){ :;}; warn(){ :;}; die(){ echo "$*" >&2; exit 1; }\n. '${RELEASE_LIB}'\n${fn} "$UNIT_TEXT" ${args.join(" ")}`],
    { env: { ...process.env, UNIT_TEXT: text }, encoding: "utf-8" },
  );
}

test("ensure_stop_timeout_text: the shipped 10 s becomes 20 s; the line is replaced, not duplicated", () => {
  const out = shellText("ensure_stop_timeout_text", "[Service]\nKillMode=process\nTimeoutStopSec=10\nRestart=on-failure\n", "20");
  assert.match(out, /^TimeoutStopSec=20$/m);
  assert.equal((out.match(/TimeoutStopSec=/g) ?? []).length, 1);
  assert.match(out, /^Restart=on-failure$/m);
});

test("ensure_stop_timeout_text: `10s` is raised too; a unit with none gains one right after [Service]", () => {
  assert.match(shellText("ensure_stop_timeout_text", "[Service]\nTimeoutStopSec=10s\n", "20"), /^TimeoutStopSec=20$/m);
  const out = shellText("ensure_stop_timeout_text", "[Service]\nExecStart=/x\n", "20");
  assert.equal(out, "[Service]\nTimeoutStopSec=20\nExecStart=/x\n");
});

test("ensure_stop_timeout_text: an operator's longer or non-numeric value is never lowered; no [Service] is left alone; idempotent", () => {
  for (const unit of ["[Service]\nTimeoutStopSec=45\n", "[Service]\nTimeoutStopSec=infinity\n", "[Service]\nTimeoutStopSec=2min\n", "[Unit]\nDescription=x\n"]) {
    assert.equal(shellText("ensure_stop_timeout_text", unit, "20"), unit, unit);
  }
  const once = shellText("ensure_stop_timeout_text", "[Service]\nTimeoutStopSec=10\n", "20");
  assert.equal(shellText("ensure_stop_timeout_text", once, "20"), once);
});

test("ensure_tunnel_decoupled_text: Requires= on the server becomes Wants=; After= and everything else stay", () => {
  const unit = "[Unit]\nDescription=tunnel\nAfter=manta-server.service network-online.target\nWants=network-online.target\nRequires=manta-server.service\n[Service]\nRestart=always\n";
  const out = shellText("ensure_tunnel_decoupled_text", unit);
  assert.doesNotMatch(out, /^Requires=/m);
  assert.match(out, /^Wants=manta-server\.service$/m);
  assert.match(out, /^After=manta-server\.service network-online\.target$/m);
  assert.match(out, /^Wants=network-online\.target$/m);
  assert.match(out, /^Restart=always$/m);
  assert.equal(shellText("ensure_tunnel_decoupled_text", out), out, "idempotent");
});

test("ensure_tunnel_decoupled_text: BindsTo= and PartOf= (which also propagate a restart) are decoupled; a line naming other units is left alone", () => {
  assert.match(shellText("ensure_tunnel_decoupled_text", "[Unit]\nBindsTo=manta-server\n"), /^Wants=manta-server\.service$/m);
  assert.match(shellText("ensure_tunnel_decoupled_text", "[Unit]\nPartOf=manta-server.service\n"), /^Wants=manta-server\.service$/m);
  const other = "[Unit]\nRequires=manta-server.service other.service\n";
  assert.equal(shellText("ensure_tunnel_decoupled_text", other), other);
});

test("ensure_server_stop_timeout / ensure_tunnel_decoupled: patch the installed unit and daemon-reload; a second run changes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "manta-graceful-"));
  const server = join(dir, "manta-server.service");
  const tunnel = join(dir, "manta-tunnel.service");
  writeFileSync(server, "[Service]\nKillMode=process\nRestart=on-failure\nRestartSec=2\nTimeoutStopSec=10\n");
  writeFileSync(tunnel, "[Unit]\nAfter=manta-server.service\nRequires=manta-server.service\n[Service]\nRestart=always\n");
  try {
    const first = runUnitPatcher(() => `ensure_server_stop_timeout '${server}'\nensure_tunnel_decoupled '${tunnel}'`);
    assert.equal(first.status, 0);
    assert.equal(first.reloaded, true);
    assert.match(readFileSync(server, "utf8"), /^TimeoutStopSec=20$/m);
    assert.match(readFileSync(tunnel, "utf8"), /^Wants=manta-server\.service$/m);
    assert.doesNotMatch(readFileSync(tunnel, "utf8"), /^Requires=/m);
    const second = runUnitPatcher(() => `ensure_server_stop_timeout '${server}'\nensure_tunnel_decoupled '${tunnel}'`);
    assert.equal(second.reloaded, false, "an already-patched unit is not rewritten or reloaded");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ensure_server_stop_timeout / ensure_tunnel_decoupled: a box without those units (Caddy front, macOS) is left alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "manta-graceful-missing-"));
  try {
    const r = runUnitPatcher(() => `ensure_server_stop_timeout '${join(dir, "a.service")}'\nensure_tunnel_decoupled '${join(dir, "b.service")}'`);
    assert.equal(r.status, 0);
    assert.equal(r.reloaded, false);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shipped units: the server waits longer than the drain on a stop but a crash still restarts after 2 s; the tunnel only Wants the server", () => {
  const server = readFileSync(MANTA_SERVICE_TEMPLATE, "utf8");
  const stop = server.match(/^TimeoutStopSec=(\d+)$/m);
  assert.ok(stop && Number(stop[1]) >= 20, "15 s drain + 3 s flush must fit before systemd's SIGKILL");
  assert.match(server, /^Restart=on-failure$/m, "a crash is restarted as before");
  assert.match(server, /^RestartSec=2$/m, "and as fast as before");
  const tunnel = readFileSync(join(__dirname, "../systemd/manta-tunnel.service"), "utf8");
  assert.match(tunnel, /^Wants=manta-server\.service$/m);
  assert.match(tunnel, /^After=manta-server\.service/m);
  assert.doesNotMatch(tunnel, /^(Requires|BindsTo|PartOf)=.*manta-server/m);
});

test("self-update patches the stop timeout and the tunnel before the restart, and adds no restart", () => {
  const su = readFileSync(join(__dirname, "../self-update.sh"), "utf8");
  const restartFn = su.slice(su.indexOf("restart_server() {"), su.indexOf("wait_server_healthy() {"));
  const restart = restartFn.indexOf("systemctl --user restart manta-server.service");
  assert.ok(restartFn.indexOf("ensure_server_stop_timeout") > 0 && restartFn.indexOf("ensure_server_stop_timeout") < restart);
  assert.ok(restartFn.indexOf("ensure_tunnel_decoupled") > 0 && restartFn.indexOf("ensure_tunnel_decoupled") < restart);
  assert.equal((su.match(/systemctl --user restart manta-/g) ?? []).length, 1, "no extra restart (the tunnel is never restarted by an update)");
});

// The unit-text editors run under `set -o pipefail` (self-update.sh). A `printf … | grep -q` there can read a match
// as missing: grep exits at the first match, the still-writing printf gets SIGPIPE, and the pipeline reports failure.
// A unit larger than the pipe buffer, with the match at the top, makes that happen every time.
// The call shape is the patchers' own: `patched="$(fn …)" || …` (errexit off inside, pipefail on).
const LONG_TAIL = "# operator comment line\n".repeat(20000).trimEnd();

// (The text goes in on stdin: one environment variable is capped at 128 KiB.)
function strictShellText(fn, text, ...args) {
  return execFileSync(
    "bash",
    ["-c", `set -euo pipefail\nlog(){ :;}; ok(){ :;}; warn(){ :;}; die(){ echo "$*" >&2; exit 1; }\n. '${RELEASE_LIB}'\nunit="$(cat)"\nout="$(${fn} "$unit" ${args.join(" ")})" || exit 1\nprintf '%s' "$out"`],
    { input: text, encoding: "utf-8" },
  );
}

test("ensure_kill_policy_text under pipefail: an operator's KillMode= in a long unit is seen, not duplicated", () => {
  const unit = `KillMode=mixed\n${LONG_TAIL}\n[Service]`;
  assert.equal(strictShellText("ensure_kill_policy_text", unit), unit);
});

test("ensure_kill_policy_text under pipefail: a long unit without KillMode still gains it", () => {
  assert.equal(
    strictShellText("ensure_kill_policy_text", `[Service]\n${LONG_TAIL}`),
    `[Service]\nKillMode=process\n${LONG_TAIL}`,
  );
});

test("ensure_stop_timeout_text under pipefail: a long unit without TimeoutStopSec still gains it", () => {
  assert.equal(
    strictShellText("ensure_stop_timeout_text", `[Service]\n${LONG_TAIL}`, "20"),
    `[Service]\nTimeoutStopSec=20\n${LONG_TAIL}`,
  );
});

test("ensure_no_new_privs_text under pipefail: an operator's NoNewPrivileges= in a long unit is seen, not duplicated", () => {
  const unit = `[Service]\nNoNewPrivileges=no\n${LONG_TAIL}`;
  assert.equal(strictShellText("ensure_no_new_privs_text", unit), unit);
});

test("ensure_no_new_privs_text under pipefail: a long unit without it still gains it", () => {
  assert.equal(
    strictShellText("ensure_no_new_privs_text", `[Service]\n${LONG_TAIL}`),
    `[Service]\nNoNewPrivileges=yes\n${LONG_TAIL}`,
  );
});

test("ensure_cli_version_text under pipefail: a long unit still gains the claude CLI version", () => {
  assert.equal(
    strictShellText("ensure_cli_version_text", `[Service]\n${LONG_TAIL}`, "2.1.257"),
    `[Service]\nEnvironment=ANTHROPIC_CLI_VERSION=2.1.257\n${LONG_TAIL}`,
  );
});

// --- the worker unit and the update (v3 plan, U13) -------------------------------------------

test("worker_restart_plan: only a replaced payload with an installed unit matters; restart only when idle", () => {
  const plan = (p, i, idle) => sourceAndRun(`worker_restart_plan ${p} ${i} ${idle}`).stdout.trim();
  assert.equal(plan(1, 1, "yes"), "restart");
  assert.equal(plan(1, 1, "no"), "defer");
  assert.equal(plan(1, 1, "unknown"), "defer");
  assert.equal(plan(0, 1, "yes"), "none");
  assert.equal(plan(1, 0, "yes"), "none");
});

// Run update_worker_after_swap in a throwaway HOME with a stub systemctl that records its calls. `unit`
// puts a worker unit file in place; `idleYes` overrides the idle probe (what U6 will answer).
function runWorkerUpdate({ payloadReplaced = 1, unit = true, idleYes = false }) {
  const home = mkdtempSync(join(tmpdir(), "manta-worker-update-"));
  try {
    mkdirSync(join(home, "bin"));
    writeFileSync(join(home, "bin", "systemctl"), `#!/bin/sh\necho "$@" >> "${home}/systemctl.log"\n`, { mode: 0o755 });
    if (unit) {
      mkdirSync(join(home, ".config", "systemd", "user"), { recursive: true });
      writeFileSync(join(home, ".config", "systemd", "user", "manta-worker.service"), "[Service]\n");
    }
    const res = sourceAndRun(`${idleYes ? "worker_idle_state() { echo yes; }" : ""}\nupdate_worker_after_swap ${payloadReplaced}`, {
      preamble: `export HOME='${home}' PATH='${home}/bin':"$PATH"`,
    });
    const log = join(home, "systemctl.log");
    return { out: res.stdout, calls: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [] };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("update with the worker unit installed does not restart it and says the restart is deferred", () => {
  const r = runWorkerUpdate({});
  assert.match(r.out, /worker restart deferred/);
  assert.deepEqual(r.calls, []);
});

test("update restarts the worker unit only when it reports idle", () => {
  const r = runWorkerUpdate({ idleYes: true });
  assert.deepEqual(r.calls, ["--user restart manta-worker.service"]);
});

test("update without a worker unit, or without a replaced payload, says nothing and touches nothing", () => {
  for (const opts of [{ unit: false, idleYes: true }, { payloadReplaced: 0, idleYes: true }]) {
    const r = runWorkerUpdate(opts);
    assert.equal(r.out.trim(), "");
    assert.deepEqual(r.calls, []);
  }
});

test("self-update.sh runs the worker step after the server restart, and the server restart path does not mention the worker", () => {
  const su = readFileSync(join(__dirname, "..", "self-update.sh"), "utf8");
  assert.match(su, /update_worker_after_swap "\$PAYLOAD_REPLACED"/);
  assert.ok(su.indexOf("update_worker_after_swap") > su.indexOf("wait_server_healthy\n    ;;"), "worker step comes after the restart block");
  const restartServer = su.slice(su.indexOf("restart_server() {"), su.indexOf("wait_server_healthy() {"));
  assert.doesNotMatch(restartServer, /worker/);
});
