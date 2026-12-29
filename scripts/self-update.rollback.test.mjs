// self-update.rollback.test.mjs — the REAL scripts/self-update.sh run end to end against throwaway
// boxes: previous-release.json is recorded BEFORE the payload swap, and `--to <sha>` installs that
// exact release (git box: fetch + reset; packaged box: the version-named manifest/tarball on the
// release host, which must still carry that commit — else a loud failure).
//
// SAFETY: this runs a script that restarts services. Every external command that could touch the
// live box is shadowed by a logging fake FIRST on PATH (systemctl, launchctl, npm), HOME and
// MANTA_STATE_HOME are throwaway dirs, and the "release host" is a file:// directory.

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { launcherPath, moveSecretFiles } from "../src/server/secretsMove.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REAL_SCRIPT = join(HERE, "self-update.sh");
const REAL_LIB = join(HERE, "lib", "release.sh");
const roots = [];
after(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

const ARCH_KEY = (() => {
  const m = process.arch === "arm64" ? "arm64" : "x64";
  return process.platform === "darwin" ? "darwin_arm64" : `linux_${m}`;
})();

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "manta-su-"));
  roots.push(root);
  const fakebin = join(root, "fakebin");
  mkdirSync(fakebin);
  const calls = join(root, "calls.log");
  for (const name of ["systemctl", "launchctl", "npm", "loginctl"]) {
    writeFileSync(join(fakebin, name), `#!/bin/sh\necho "${name} $*" >> '${calls}'\nexit 0\n`);
    chmodSync(join(fakebin, name), 0o755);
  }
  const home = join(root, "home");
  const state = join(root, "state");
  mkdirSync(home);
  mkdirSync(state);
  const health = join(root, "health");
  writeFileSync(health, "ok");
  return { root, fakebin, calls, home, state, health };
}

function installScripts(mantaHome, { runtime = false } = {}) {
  mkdirSync(join(mantaHome, "scripts", "lib"), { recursive: true });
  copyFileSync(REAL_SCRIPT, join(mantaHome, "scripts", "self-update.sh"));
  copyFileSync(REAL_LIB, join(mantaHome, "scripts", "lib", "release.sh"));
  if (!runtime) return;
  mkdirSync(join(mantaHome, "runtime", "node", "bin"), { recursive: true });
  symlinkSync(process.execPath, join(mantaHome, "runtime", "node", "bin", "node"));
}

function run(sb, mantaHome, args = [], extraEnv = {}) {
  const r = spawnSync("bash", [join(mantaHome, "scripts", "self-update.sh"), ...args], {
    env: {
      PATH: `${sb.fakebin}:/usr/local/bin:/usr/bin:/bin`,
      HOME: sb.home,
      MANTA_STATE_HOME: sb.state,
      MANTA_HEALTH_URL: `file://${sb.health}`,
      SELF_UPDATE_HEALTH_ATTEMPTS: "2",
      LANG: "C.UTF-8",
      ...extraEnv,
    },
    encoding: "utf8",
    timeout: 60_000,
  });
  const logFile = join(sb.state, ".manta", "self-update.log");
  const log = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
  return { code: r.status, log, stderr: r.stderr ?? "" };
}

const prevFile = (sb) => join(sb.state, ".manta", "previous-release.json");
const prev = (sb) => JSON.parse(readFileSync(prevFile(sb), "utf8"));
const git = (cwd, ...a) => execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...a], { encoding: "utf8" }).trim();

// ------------------------------------------------------------------ the background CLI update waits

test("a running server update is visible as self-update.pid, and the file goes when it ends", () => {
  const b = gitBox();
  const seen = join(b.sb.root, "seen-pid");
  writeFileSync(join(b.mantaHome, "scripts", "upgrade-clis.mjs"), `import { readFileSync, writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(seen)}, readFileSync(${JSON.stringify(join(b.sb.state, ".manta", "self-update.pid"))}, "utf8"));`);
  const r = run(b.sb, b.mantaHome);
  assert.match(readFileSync(seen, "utf8"), /^\d+\n$/, r.log);
  assert.equal(existsSync(join(b.sb.state, ".manta", "self-update.pid")), false);
});

// ------------------------------------------------------------------ health check

// A stand-in box server in its OWN process (run() is synchronous, so an in-process one could never
// answer). Like the real one it refuses every request without a token with a 401.
async function signInProtectedServer() {
  const child = spawn(process.execPath, ["-e", `
    const s = require("node:http").createServer((q, r) => { r.statusCode = 401; r.end(); });
    s.listen(0, "127.0.0.1", () => console.log(s.address().port));
  `], { stdio: ["ignore", "pipe", "inherit"] });
  const port = await new Promise((resolve, reject) => {
    child.stdout.once("data", (d) => resolve(String(d).trim()));
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`stand-in server exited ${code}`)));
  });
  return { port, stop: () => child.kill() };
}

describe("health check after the restart", () => {
  // MANTA_HEALTH_URL="" makes the script build its own default URL from MANTA_PORT.
  const onPort = (port) => ({ MANTA_HEALTH_URL: "", MANTA_PORT: port });

  test("a server that answers 401 without a token is up: the update succeeds", async () => {
    const server = await signInProtectedServer();
    try {
      const b = gitBox();
      const r = run(b.sb, b.mantaHome, [], onPort(server.port));
      assert.equal(r.code, 0, r.log);
      assert.match(r.log, /server healthy at .*\/auth\/status \(attempt 1\)/);
      assert.match(r.log, /self-update: complete/);
    } finally {
      server.stop();
    }
  });

  test("a server that never answers fails the update loudly", async () => {
    const server = await signInProtectedServer();
    server.stop(); // frees the port: the connection is now refused
    const b = gitBox();
    const r = run(b.sb, b.mantaHome, [], onPort(server.port));
    assert.notEqual(r.code, 0, r.log);
    assert.match(r.log, /server did not become healthy/);
    assert.doesNotMatch(r.log, /self-update: complete/);
  });
});

// ------------------------------------------------------------------ git box

/** What a release with the command launcher carries, as far as the updater looks. */
function lockSources(dir) {
  for (const file of ["src/server/secretsMove.mjs", "src/shared/paths.mjs"]) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    copyFileSync(join(HERE, "..", file), join(dir, file));
  }
}

// `lock`: which of the two commits carry the launcher.
function gitBox({ lock = [] } = {}) {
  const sb = sandbox();
  const origin = join(sb.root, "origin.git");
  const seed = join(sb.root, "seed");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", seed]);
  const commit = (version, marker) => {
    writeFileSync(join(seed, "package.json"), JSON.stringify({ name: "manta-ui", version }));
    writeFileSync(join(seed, "marker.txt"), marker);
    installScripts(seed); // identical bytes in every commit: the running script is never rewritten
    rmSync(join(seed, "src"), { recursive: true, force: true });
    if (lock.includes(marker)) lockSources(seed);
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", marker);
    return git(seed, "rev-parse", "HEAD");
  };
  const old = commit("0.9.0", "OLD");
  git(seed, "remote", "add", "origin", origin);
  git(seed, "push", "-q", "origin", "main");
  const mantaHome = join(sb.root, "box");
  execFileSync("git", ["clone", "-q", origin, mantaHome]);
  // runtime/ is untracked on a real box too; node lives there
  mkdirSync(join(mantaHome, "runtime", "node", "bin"), { recursive: true });
  symlinkSync(process.execPath, join(mantaHome, "runtime", "node", "bin", "node"));
  const fresh = commit("1.0.0", "NEW");
  git(seed, "push", "-q", "origin", "main");
  return { sb, mantaHome, origin, old, fresh, head: () => git(mantaHome, "rev-parse", "HEAD"), marker: () => readFileSync(join(mantaHome, "marker.txt"), "utf8") };
}

describe("git box", () => {
  test("an update records the release it replaces BEFORE moving HEAD (sha, version, time; 0600)", () => {
    const b = gitBox();
    assert.equal(b.head(), b.old);
    const r = run(b.sb, b.mantaHome);
    assert.equal(r.code, 0, r.log);
    assert.equal(b.head(), b.fresh);
    const p = prev(b.sb);
    assert.equal(p.git_sha, b.old);
    assert.equal(p.version, "0.9.0");
    assert.match(p.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.equal(statSync(prevFile(b.sb)).mode & 0o777, 0o600);
  });

  test("an update that changes nothing leaves previous-release.json alone", () => {
    const b = gitBox();
    run(b.sb, b.mantaHome);
    const before = readFileSync(prevFile(b.sb), "utf8");
    const r = run(b.sb, b.mantaHome);
    assert.equal(r.code, 0, r.log);
    assert.equal(readFileSync(prevFile(b.sb), "utf8"), before);
  });

  test("--to <sha> puts the box back on exactly that commit (older than origin/main) and restarts the server", () => {
    const b = gitBox();
    run(b.sb, b.mantaHome); // now on `fresh`
    assert.equal(b.marker(), "NEW");
    writeFileSync(b.sb.calls, "");
    const r = run(b.sb, b.mantaHome, ["--to", b.old]);
    assert.equal(r.code, 0, r.log);
    assert.equal(b.head(), b.old);
    assert.equal(b.marker(), "OLD");
    assert.match(readFileSync(b.sb.calls, "utf8"), /systemctl --user restart manta-server/);
    assert.equal(prev(b.sb).git_sha, b.fresh, "the release just replaced is now the recorded one");
  });

  test("--to accepts an abbreviated sha", () => {
    const b = gitBox();
    run(b.sb, b.mantaHome);
    const r = run(b.sb, b.mantaHome, ["--to", b.old.slice(0, 10)]);
    assert.equal(r.code, 0, r.log);
    assert.equal(b.head(), b.old);
  });

  test("--to a commit origin does not have fails loudly and leaves the box where it was", () => {
    const b = gitBox();
    run(b.sb, b.mantaHome);
    const r = run(b.sb, b.mantaHome, ["--to", "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"]);
    assert.notEqual(r.code, 0);
    assert.match(r.log + r.stderr, /not available from origin/);
    assert.equal(b.head(), b.fresh);
  });

  test("--to rejects a non-hex argument and unknown flags", () => {
    const b = gitBox();
    assert.notEqual(run(b.sb, b.mantaHome, ["--to", "main"]).code, 0);
    assert.match(run(b.sb, b.mantaHome, ["--to", "main"]).log, /needs a commit sha/);
    assert.equal(run(b.sb, b.mantaHome, ["--bogus"]).code, 2);
  });
});

// -------------------------------------------------------------- packaged box

// `node`: the body of the release's vendored runtime/node/bin/node (a shell script); unset = the release ships no runtime.
function release(host, { version, sha, marker, manifestSha = sha, node, lock }) {
  const stage = join(host, "stage", `manta-${version}`);
  mkdirSync(join(stage, "src", "server"), { recursive: true });
  mkdirSync(join(stage, "node_modules"), { recursive: true });
  writeFileSync(join(stage, "src", "server", "index.mjs"), `// ${marker}`);
  if (lock) lockSources(stage);
  writeFileSync(join(stage, "node_modules", "x"), "");
  writeFileSync(join(stage, "marker.txt"), marker);
  const includes = ["src", "node_modules", "marker.txt"];
  if (node) {
    const bin = join(stage, "runtime", "node", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "node"), `#!/bin/sh\n${node}\n`, { mode: 0o755 });
    includes.push("runtime");
  }
  writeFileSync(join(stage, "RELEASE.json"), JSON.stringify({ name: "manta", version, git_sha: sha, includes }));
  const rel = join(host, "releases");
  mkdirSync(rel, { recursive: true });
  const tgz = `manta-${version}-${ARCH_KEY.replace("_", "-")}.tar.gz`;
  execFileSync("tar", ["-czf", join(rel, tgz), "-C", join(host, "stage"), `manta-${version}`]);
  const digest = createHash("sha256").update(readFileSync(join(rel, tgz))).digest("hex");
  const manifest = `version=${version}\n${manifestSha ? `git_sha=${manifestSha}\n` : ""}file_${ARCH_KEY}=${tgz}\nsha256_${ARCH_KEY}=${digest}\n`;
  writeFileSync(join(rel, `manta-${version}.txt`), manifest);
  return manifest;
}

const SHA_OLD = "a".repeat(40);
const SHA_NEW = "b".repeat(40);

function publishLatest(host, opts) {
  writeFileSync(join(host, "releases", "manta-latest.txt"), release(host, opts));
}

function packagedBox() {
  const sb = sandbox();
  const host = join(sb.root, "host");
  mkdirSync(host);
  release(host, { version: "0.9.0", sha: SHA_OLD, marker: "OLD" });
  const mantaHome = join(sb.root, "box");
  mkdirSync(mantaHome);
  installScripts(mantaHome, { runtime: true });
  // the box is currently on the OLD release
  mkdirSync(join(mantaHome, "src", "server"), { recursive: true });
  writeFileSync(join(mantaHome, "src", "server", "index.mjs"), "// OLD");
  writeFileSync(join(mantaHome, "marker.txt"), "OLD");
  writeFileSync(join(mantaHome, "RELEASE.json"), JSON.stringify({ name: "manta", version: "0.9.0", git_sha: SHA_OLD, includes: ["src", "node_modules", "marker.txt"] }));
  // …and the host has since published NEW as latest
  const latest = release(host, { version: "1.0.0", sha: SHA_NEW, marker: "NEW" });
  writeFileSync(join(host, "releases", "manta-latest.txt"), latest);
  const env = { MANTA_RELEASE_HOST: `file://${host}` };
  return {
    sb, host, mantaHome, env,
    marker: () => readFileSync(join(mantaHome, "marker.txt"), "utf8"),
    installed: () => JSON.parse(readFileSync(join(mantaHome, "RELEASE.json"), "utf8")),
    run: (args = []) => run(sb, mantaHome, args, env),
  };
}

describe("packaged box", () => {
  test("the self-update.pid file also goes after a download-and-swap update", () => {
    const b = packagedBox();
    const r = b.run();
    assert.equal(r.code, 0, r.log);
    assert.equal(b.marker(), "NEW");
    assert.equal(existsSync(join(b.sb.state, ".manta", "self-update.pid")), false);
  });

  test("an update records the release it replaces (read from the OLD RELEASE.json, i.e. before the swap)", () => {
    const b = packagedBox();
    const r = b.run();
    assert.equal(r.code, 0, r.log);
    assert.equal(b.marker(), "NEW");
    assert.equal(b.installed().git_sha, SHA_NEW);
    const p = prev(b.sb);
    assert.equal(p.git_sha, SHA_OLD);
    assert.equal(p.version, "0.9.0");
    assert.equal(statSync(prevFile(b.sb)).mode & 0o777, 0o600);
  });

  test("--to <sha> installs that exact release from the version-named manifest and restarts the server", () => {
    const b = packagedBox();
    assert.equal(b.run().code, 0);
    writeFileSync(b.sb.calls, "");
    const r = b.run(["--to", SHA_OLD]); // version comes from previous-release.json
    assert.equal(r.code, 0, r.log);
    assert.match(r.log, /manta-0\.9\.0\.txt/);
    assert.equal(b.marker(), "OLD");
    assert.equal(b.installed().git_sha, SHA_OLD);
    assert.match(readFileSync(b.sb.calls, "utf8"), /systemctl --user restart manta-server/);
    assert.equal(prev(b.sb).git_sha, SHA_NEW);
  });

  test("--to with an explicit --version works with no previous-release.json at all", () => {
    const b = packagedBox();
    assert.equal(b.run().code, 0);
    rmSync(prevFile(b.sb));
    const r = b.run(["--to", SHA_OLD.slice(0, 12), "--version", "0.9.0"]);
    assert.equal(r.code, 0, r.log);
    assert.equal(b.marker(), "OLD");
  });

  test("--to without a recorded version fails loudly and changes nothing", () => {
    const b = packagedBox();
    assert.equal(b.run().code, 0);
    rmSync(prevFile(b.sb));
    const r = b.run(["--to", SHA_OLD]);
    assert.notEqual(r.code, 0);
    assert.match(r.log + r.stderr, /no version is recorded for that commit/);
    assert.equal(b.marker(), "NEW");
  });

  test("--to when the host's manifest for that version now holds a DIFFERENT build fails loudly (no wrong rollback)", () => {
    const b = packagedBox();
    assert.equal(b.run().code, 0);
    // a later release reused version 0.9.0 and overwrote its manifest
    release(b.host, { version: "0.9.0", sha: "c".repeat(40), marker: "IMPOSTOR" });
    const r = b.run(["--to", SHA_OLD]);
    assert.notEqual(r.code, 0);
    assert.match(r.log + r.stderr, /release host no longer has commit/);
    assert.equal(b.marker(), "NEW");
  });

  test("--to a version the host no longer serves fails loudly", () => {
    const b = packagedBox();
    assert.equal(b.run().code, 0);
    rmSync(join(b.host, "releases", "manta-0.9.0.txt"));
    const r = b.run(["--to", SHA_OLD]);
    assert.notEqual(r.code, 0);
    assert.match(r.log + r.stderr, /manifest fetch failed/);
    assert.equal(b.marker(), "NEW");
  });

  test("--to the commit already installed is a no-op success", () => {
    const b = packagedBox();
    const r = b.run(["--to", SHA_OLD, "--version", "0.9.0"]);
    assert.equal(r.code, 0, r.log);
    assert.match(r.log, /already at 0\.9\.0/);
    assert.equal(existsSync(prevFile(b.sb)), false, "nothing replaced, nothing recorded");
  });
});

// ------------------------------------------------- the new release's Node must start before the swap

describe("packaged box: the new release's Node", () => {
  test("one that cannot start leaves the old release in place and ends on the loader's own error", () => {
    const b = packagedBox();
    publishLatest(b.host, {
      version: "1.1.0",
      sha: "d".repeat(40),
      marker: "BROKEN",
      node: "echo 'node: error while loading shared libraries: libatomic.so.1: cannot open shared object file' >&2\nexit 127",
    });
    const r = b.run();
    assert.notEqual(r.code, 0, r.log);
    // the caller shows the log's LAST line to the user, so the cause has to be on it
    const last = r.log.trim().split("\n").at(-1);
    assert.match(last, /Node .*does not start.*libatomic\.so\.1.*exit 127/);
    assert.equal(b.marker(), "OLD");
    assert.equal(b.installed().git_sha, SHA_OLD);
    assert.equal(spawnSync(join(b.mantaHome, "runtime", "node", "bin", "node"), ["-e", "0"]).status, 0, "old runtime still runs");
    assert.equal(existsSync(join(b.mantaHome, "runtime.new")), false, "the trial copy is removed");
    assert.equal(existsSync(prevFile(b.sb)), false, "nothing replaced, nothing recorded");
    assert.doesNotMatch(existsSync(b.sb.calls) ? readFileSync(b.sb.calls, "utf8") : "", /restart/);
  });

  test("a multi-line error from it is shown whole, on that last line", () => {
    const b = packagedBox();
    const errors = [
      "node: /lib/x86_64-linux-gnu/libm.so.6: version `GLIBC_2.38' not found (required by node)",
      "node: /lib/x86_64-linux-gnu/libc.so.6: version `GLIBC_2.38' not found (required by node)",
    ];
    publishLatest(b.host, {
      version: "1.1.0",
      sha: "d".repeat(40),
      marker: "BROKEN",
      node: `cat >&2 <<'EOF'\n${errors.join("\n")}\nEOF\nexit 1`,
    });
    const r = b.run();
    assert.notEqual(r.code, 0, r.log);
    const last = r.log.trim().split("\n").at(-1);
    assert.ok(last.includes(`does not start on this machine: ${errors.join(" ")} (exit 1). Nothing was replaced.`), r.log);
    assert.equal(b.marker(), "OLD");
  });

  test("one that starts is tried inside the install folder (not the maybe-noexec temp dir), then installed", () => {
    const b = packagedBox();
    const ran = join(b.sb.root, "node-ran.log");
    publishLatest(b.host, {
      version: "1.1.0",
      sha: "d".repeat(40),
      marker: "GOOD",
      node: `echo "$0" >> '${ran}'\nexec '${process.execPath}' "$@"`,
    });
    const r = b.run();
    assert.equal(r.code, 0, r.log);
    assert.equal(b.marker(), "GOOD");
    assert.equal(readFileSync(ran, "utf8").split("\n")[0], join(b.mantaHome, "runtime.new", "node", "bin", "node"));
    assert.equal(existsSync(join(b.mantaHome, "runtime.new")), false);
  });
});

// -------------------------------------------------- refused update, then retry

/** Publish 1.0.0 with the REAL OpenCode preparation and a pinned "2.6.7" binary, onto a box whose OpenCode says 2.0.30. */
function withNewerOpencode(b) {
  const fakeOpencode = (v) => `#!/bin/sh\necho "opencode v${v}"\n`;
  const stage = join(b.host, "stage", "manta-1.0.0");
  const put = (rel, text, mode) => {
    mkdirSync(dirname(join(stage, rel)), { recursive: true });
    writeFileSync(join(stage, rel), text, { mode });
  };
  for (const rel of ["src/server/upgradeV2Prepare.mjs", "src/server/upgradeV2Service.mjs", "src/shared/paths.mjs"]) {
    put(rel, readFileSync(join(HERE, "..", rel), "utf8"));
  }
  symlinkSync(join(HERE, "..", "node_modules", "jsonc-parser"), join(stage, "node_modules", "jsonc-parser"));
  const bin = fakeOpencode("2.6.7");
  put("vendor/opencode/opencode", bin, 0o755);
  put("vendor/opencode/opencode.sha256", `${createHash("sha256").update(bin).digest("hex")}  opencode\n`);
  const releaseJson = JSON.parse(readFileSync(join(stage, "RELEASE.json"), "utf8"));
  writeFileSync(join(stage, "RELEASE.json"), JSON.stringify({ ...releaseJson, includes: [...releaseJson.includes, "vendor"] }));
  const rel = join(b.host, "releases");
  const tgz = `manta-1.0.0-${ARCH_KEY.replace("_", "-")}.tar.gz`;
  execFileSync("tar", ["-czf", join(rel, tgz), "-C", join(b.host, "stage"), "manta-1.0.0"]);
  const digest = createHash("sha256").update(readFileSync(join(rel, tgz))).digest("hex");
  writeFileSync(join(rel, "manta-latest.txt"), `version=1.0.0\ngit_sha=${SHA_NEW}\nfile_${ARCH_KEY}=${tgz}\nsha256_${ARCH_KEY}=${digest}\n`);
  const installed = join(b.sb.home, ".opencode", "bin", "opencode");
  mkdirSync(dirname(installed), { recursive: true });
  writeFileSync(installed, fakeOpencode("2.0.30"), { mode: 0o755 });
  mkdirSync(join(b.sb.state, ".manta"), { recursive: true });
  writeFileSync(join(b.sb.state, ".manta", "v2-migration.json"), JSON.stringify({ version: 1, state: "completed", mode: "in-place" }));
  return { opencode: () => execFileSync(installed, { encoding: "utf8" }).trim(), installed };
}

// /proc has no free space at all, which is how the first run gets a full disk.
test("refused for lack of disk, then run again: the update is finished and both services restart", { skip: process.platform !== "linux" }, () => {
  const b = packagedBox();
  const oc = withNewerOpencode(b);
  const restarts = () => readFileSync(b.sb.calls, "utf8").split("\n").filter((l) => l.includes("restart")).join("\n");

  writeFileSync(b.sb.calls, "");
  const refused = run(b.sb, b.mantaHome, [], { ...b.env, MANTA_OPENCODE_DB: "/proc/version" });
  assert.notEqual(refused.code, 0, refused.log);
  assert.match(refused.log, /OpenCode was not upgraded/);
  assert.equal(oc.opencode(), "opencode v2.0.30");
  assert.equal(restarts(), "");

  const retry = run(b.sb, b.mantaHome, [], b.env);
  assert.equal(retry.code, 0, retry.log);
  assert.equal(oc.opencode(), "opencode v2.6.7");
  assert.match(restarts(), /restart opencode-serve[\s\S]*restart manta-server/);
  assert.doesNotMatch(readFileSync(b.sb.calls, "utf8"), /npm /, "the dependencies of the release already on disk are left alone");

  writeFileSync(b.sb.calls, "");
  const again = run(b.sb, b.mantaHome, [], b.env);
  assert.match(again.log, /already at 1\.0\.0/);
  assert.equal(restarts(), "", "finished once, not on every later run");
});

test("rolling back to a release without the fix still fills `recent` on compaction records before OpenCode restarts", () => {
  const b = packagedBox();
  for (const rel of ["src/server/compactionRecent.mjs", "src/server/upgradeV2Prepare.mjs", "src/server/upgradeV2Service.mjs", "src/shared/paths.mjs"]) {
    mkdirSync(dirname(join(b.mantaHome, rel)), { recursive: true });
    copyFileSync(join(HERE, "..", rel), join(b.mantaHome, rel));
  }
  mkdirSync(join(b.mantaHome, "node_modules"), { recursive: true });
  symlinkSync(join(HERE, "..", "node_modules", "jsonc-parser"), join(b.mantaHome, "node_modules", "jsonc-parser"));
  writeFileSync(join(b.mantaHome, "RELEASE.json"), JSON.stringify({ name: "manta", version: "1.0.0", git_sha: SHA_NEW, includes: ["src", "node_modules"] }));
  const history = join(b.sb.root, "history.db");
  const db = new DatabaseSync(history);
  db.exec("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, data TEXT)");
  db.exec(`INSERT INTO session_message VALUES ('msg_a', 'ses_a', 'compaction', '{"summary":"s"}')`);

  const r = run(b.sb, b.mantaHome, ["--to", SHA_OLD, "--version", "0.9.0"], { ...b.env, MANTA_OPENCODE_DB: history });

  assert.equal(r.code, 0, r.log);
  assert.equal(existsSync(join(b.mantaHome, "src", "server", "compactionRecent.mjs")), false, "the old release is installed");
  assert.deepEqual(JSON.parse(db.prepare("SELECT data FROM session_message").get().data), { summary: "s", recent: "" });
  db.close();
  assert.match(readFileSync(b.sb.calls, "utf8"), /restart opencode-serve/);
});

// ------------------------------------------------------- the installed command launcher

/** The box's secret files moved beside its state home, with the launcher installed, as a start of a release with the lock leaves them. */
async function locked(sb) {
  const hidden = join(sb.root, `.manta-${userInfo().username}`);
  const state = join(sb.state, ".manta");
  mkdirSync(hidden, { mode: 0o700 });
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "auth.json"), "token-1");
  writeFileSync(join(state, "devices.json"), "a b");
  await moveSecretFiles({ home: sb.state, hidden });
  mkdirSync(join(hidden, "bin"));
  writeFileSync(launcherPath(hidden), "launcher");
  writeFileSync(join(hidden, "bin", "other"), "kept");
  return {
    installed: () => existsSync(launcherPath(hidden)),
    // as a release writes them: a new file renamed over whatever is at the old path
    write: (name, text) => {
      writeFileSync(join(state, `${name}.tmp`), text);
      renameSync(join(state, `${name}.tmp`), join(state, name));
    },
    restart: () => moveSecretFiles({ home: sb.state, hidden }),
    read: (name) => readFileSync(join(state, name), "utf8"),
    hidden,
  };
}

describe("the installed command launcher", () => {
  test("git box: back on a release without it, then forward: what that release changed survives", async () => {
    const b = gitBox({ lock: ["NEW"] });
    run(b.sb, b.mantaHome);
    const box = await locked(b.sb);
    // the built file is not in git: it stays on disk on the older commit
    mkdirSync(join(b.mantaHome, "vendor", "opencode"), { recursive: true });
    writeFileSync(join(b.mantaHome, "vendor", "opencode", "manta-lock"), "launcher");

    const back = run(b.sb, b.mantaHome, ["--to", b.old]);
    assert.equal(back.code, 0, back.log);
    assert.equal(box.installed(), false);
    assert.equal(readFileSync(join(box.hidden, "bin", "other"), "utf8"), "kept");
    assert.equal(readFileSync(join(box.hidden, ".manta", "devices.json"), "utf8"), "a b");

    box.write("devices.json", "b c"); // one removed, one paired
    box.write("auth.json", "token-2"); // a full access reset
    const forward = run(b.sb, b.mantaHome);
    assert.equal(forward.code, 0, forward.log);
    await box.restart();
    assert.equal(box.read("devices.json"), "b c");
    assert.equal(box.read("auth.json"), "token-2");
  });

  test("git box: an update between releases that have it keeps it, built file or not, and the hidden copy still wins", async () => {
    const b = gitBox({ lock: ["OLD", "NEW"] });
    const box = await locked(b.sb);
    const r = run(b.sb, b.mantaHome);
    assert.equal(r.code, 0, r.log);
    assert.equal(b.head(), b.fresh);
    assert.equal(box.installed(), true);
    box.write("auth.json", "planted");
    box.write("devices.json", "planted");
    await box.restart();
    assert.equal(box.read("auth.json"), "token-1");
    assert.equal(box.read("devices.json"), "a b");
  });

  test("packaged box: installing a release without it removes it", async () => {
    const b = packagedBox(); // the release published as latest has no launcher, as a revert would
    lockSources(b.mantaHome);
    const box = await locked(b.sb);
    const r = b.run();
    assert.equal(r.code, 0, r.log);
    assert.equal(b.marker(), "NEW");
    assert.equal(box.installed(), false);
    assert.equal(readFileSync(join(box.hidden, ".manta", "auth.json"), "utf8"), "token-1");
  });

  test("packaged box: an update to a release that has it keeps it", async () => {
    const b = packagedBox();
    lockSources(b.mantaHome);
    publishLatest(b.host, { version: "1.1.0", sha: "c".repeat(40), marker: "LOCK", lock: true });
    const box = await locked(b.sb);
    const r = b.run();
    assert.equal(r.code, 0, r.log);
    assert.equal(b.marker(), "LOCK");
    assert.equal(box.installed(), true);
  });
});
