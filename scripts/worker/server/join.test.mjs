// join.sh's refusals, with stand-ins for the programs it asks. What it installs is release.test.mjs's and vm.e2e.mjs's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./join.sh", import.meta.url));

function world(t, { uid = 0, arch = "x86_64", memoryKB = 4_000_000, free = 50e9, systemd = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "manta-join-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const stub = (name, body) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub("id", `echo ${uid}`);
  stub("uname", `case "$1" in -s) echo Linux;; -m) echo ${arch};; *) echo host;; esac`);
  stub("df", `echo header; echo "disk 1 1 ${free} 1 /"`);
  // the box says no, so that a server that passes the checks goes no further
  stub("curl", `cat >/dev/null; echo '{"error":"This command has expired. Copy a new one from Manta."}'`);
  for (const name of ["tar", "xz", "sha256sum", "flock", "git", "useradd", "userdel", "runuser", "pkill", "pgrep", "getent", "systemctl"]) stub(name, "exit 0");
  stub("ldconfig", `echo "	libatomic.so.1 (libc6,x86-64) => /lib/x86_64-linux-gnu/libatomic.so.1"`);
  if (systemd) mkdirSync(join(root, "run/systemd/system"), { recursive: true });
  writeFileSync(join(root, "meminfo"), `MemTotal:       ${memoryKB} kB\n`);
  const run = ({ umask = "022" } = {}) => spawnSync("bash", ["-c", `umask ${umask}; sed "s/@BOX_ID@/box-1/" "$1" | bash -s -- https://box.example CODE`, "sh", SCRIPT], { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, MANTA_JOIN_ROOT: root, MANTA_JOIN_MEMINFO: join(root, "meminfo") } });
  // as a user's terminal: its own process group, which Ctrl-C and a lost SSH session signal as a whole
  const start = () => {
    const child = spawn("bash", ["-s", "--", "https://box.example", "CODE"], { detached: true, stdio: "pipe", env: { PATH: `${bin}:/usr/bin:/bin`, MANTA_JOIN_ROOT: root, MANTA_JOIN_MEMINFO: join(root, "meminfo") } });
    child.stdin.end(readFileSync(SCRIPT, "utf8").replaceAll("@BOX_ID@", "box-1"));
    return child;
  };
  return { root, run, start, stub };
}

for (const [what, options, message] of [
  ["not root", { uid: 1000 }, /as root/],
  ["not x64", { arch: "aarch64" }, /x86_64/],
  ["no systemd", { systemd: false }, /systemd/],
  ["too little memory", { memoryKB: 2_000_000 }, /2\.5 GB of memory/],
  ["too little disk", { free: 15e9 }, /20 GB of free disk/],
]) {
  test(`refused before anything changes: ${what}`, (t) => {
    const w = world(t, options);
    const r = w.run();
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, message);
    assert.equal(existsSync(join(w.root, "opt")), false);
  });
}

test("the box itself and another box's server are refused; a fit server gets the box's own answer", (t) => {
  const box = world(t);
  mkdirSync(join(box.root, "home/me/.manta"), { recursive: true });
  writeFileSync(join(box.root, "home/me/.manta/auth.json"), '{"box_id":"box-1","box_token":"x"}');
  assert.match(box.run().stderr, /This is your Manta box/);

  const taken = world(t);
  mkdirSync(join(taken.root, "var/lib/manta-server"), { recursive: true });
  writeFileSync(join(taken.root, "var/lib/manta-server/link.json"), '{"boxId":"box-2","credential":"c"}');
  assert.match(taken.run().stderr, /another Manta box/);
  assert.deepEqual(readdirSync(join(taken.root, "var/lib/manta-server")), ["link.json"]);

  const fit = world(t);
  const r = fit.run();
  assert.equal(r.status, 1);
  assert.equal(r.stderr.trim(), "This command has expired. Copy a new one from Manta.");
  assert.equal(existsSync(join(fit.root, "opt")), false);
});

/** A box that takes the join; `node` is what happens to the download of Node, `starts` what the unpacked Node does. Every call of `tar` is noted. */
function joining(t, node, { starts = "exit 0", free } = {}) {
  const w = world(t, { free });
  w.stub(
    "curl",
    `out=; prev=; for a in "$@"; do [ "$prev" = -o ] && out=$a; prev=$a; done
case "$*" in
  */server/join*) cat >/dev/null; echo '{"serverId":"srv-1","credential":"cred","releaseId":"r1","releaseSha256":"aa","nodeVersion":"24.1.0","nodeSha256":"bb"}';;
  */server/leave*) echo left >>"${w.root}/left";;
  *nodejs.org*) stat -c %a "${w.root}/opt/manta-releases" >"${w.root}/mode"; ${node};;
  *) : >"$out";;
esac`,
  );
  w.stub("sha256sum", "cat >/dev/null");
  writeFileSync(join(w.root, "node-stub"), `#!/bin/sh\n${starts}\n`, { mode: 0o755 });
  w.stub("tar", `echo "$*" >>"${w.root}/tar"; [ "$1" != -xJf ] || { mkdir -p "$5/bin"; cp "${w.root}/node-stub" "$5/bin/node"; }`);
  return w;
}

test("a download that fails leaves nothing, and the box is told", (t) => {
  const w = joining(t, "exit 22");
  const r = w.run();
  assert.equal(r.status, 22, r.stderr);
  assert.doesNotMatch(r.stderr, /unbound variable/);
  assert.equal(readFileSync(join(w.root, "left"), "utf8"), "left\n");
  assert.equal(existsSync(join(w.root, "opt/manta-releases")), false);
});

test("a task's user can reach the release, whatever root's umask is", (t) => {
  const w = joining(t, "exit 22");
  w.run({ umask: "027" });
  assert.equal(readFileSync(join(w.root, "mode"), "utf8"), "755\n");
});

test("what is unpacked belongs to root, not to whoever owns the files in the archive", (t) => {
  const w = joining(t, `: >"$out"`);
  w.run();
  const calls = readFileSync(join(w.root, "tar"), "utf8").trim().split("\n");
  assert.equal(calls.length, 2);
  for (const call of calls) assert.match(call, /--no-same-owner/);
});

test("an answer that is not the box's says so", (t) => {
  const w = world(t);
  w.stub("curl", `cat >/dev/null; echo '<html>Sign in to continue</html>'`);
  const r = w.run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /https:\/\/box\.example did not answer as a Manta box/);
});

test("a server without libatomic is told its package's name, before anything changes", (t) => {
  const w = world(t);
  // (another processor's copy does not count)
  w.stub("ldconfig", `echo "	libatomic.so.1 (libc6) => /lib/i386-linux-gnu/libatomic.so.1"`);
  const r = w.run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Install these first.*libatomic1 \(libatomic on Fedora and Rocky\)/);
  assert.equal(existsSync(join(w.root, "opt")), false);
});

test("a server on which Node does not start says why, keeps nothing, and the box is told", (t) => {
  const w = joining(t, `: >"$out"`, { starts: `echo "version GLIBC_2.28 not found" >&2; exit 127` });
  const r = w.run();
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /Node does not start on this server: version GLIBC_2\.28 not found/);
  assert.equal(readFileSync(join(w.root, "left"), "utf8"), "left\n");
  assert.equal(existsSync(join(w.root, "opt/manta-releases")), false);
});

test("a repair needs only a release's room, not a first join's", (t) => {
  const repair = (free) => {
    const w = joining(t, "exit 22", { free });
    mkdirSync(join(w.root, "var/lib/manta-server"), { recursive: true });
    writeFileSync(join(w.root, "var/lib/manta-server/link.json"), '{"boxId":"box-1","credential":"c"}');
    return w.run();
  };
  assert.equal(repair(3e9).status, 22); // as far as the download
  assert.match(repair(1e9).stderr, /at least 2 GB of free disk/);
});

/** A server already added to this box, as link.json has it. */
function added(w, serverId) {
  mkdirSync(join(w.root, "var/lib/manta-server"), { recursive: true });
  writeFileSync(join(w.root, "var/lib/manta-server/link.json"), JSON.stringify({ serverId, credential: "c", boxId: "box-1" }));
}
const noted = (w, name) => (existsSync(join(w.root, name)) ? readFileSync(join(w.root, name), "utf8") : "");

test("a failed re-add of a server the box had removed leaves no row, and the server keeps what it has", (t) => {
  const w = joining(t, "exit 22");
  added(w, "srv-old"); // the box answers with a new row, srv-1
  assert.equal(w.run().status, 22);
  assert.equal(noted(w, "left"), "left\n");
  assert.ok(existsSync(join(w.root, "var/lib/manta-server/link.json")));
});

test("a failed repair keeps the server's row", (t) => {
  const w = joining(t, "exit 22");
  added(w, "srv-1");
  assert.equal(w.run().status, 22);
  assert.equal(noted(w, "left"), "");
});

/** The setup gets as far as making the release current, then `stop` happens to the whole process group. */
async function interrupted(t, signal, { before } = {}) {
  const releases = (w) => join(w.root, "opt/manta-releases");
  const w = joining(t, `: >"$out"`);
  w.stub("tar", `[ "$1" != -xJf ] || { mkdir -p "$5/bin"; cp "${w.root}/node-stub" "$5/bin/node"; }`);
  writeFileSync(
    join(w.root, "node-stub"),
    `#!/bin/sh
case "$1" in
  --version) exit 0;;
  */release.mjs) cd "${releases(w)}" && mv r1.new r1 && ln -sfn r1 current; : >"${w.root}/installing"; sleep 30;;
  */manta-workspace) echo "$2" >>"${w.root}/uninstalled"; echo '{"ok":true}';;
esac
`,
    { mode: 0o755 },
  );
  before?.(w);
  const child = w.start();
  t.after(() => child.exitCode ?? child.signalCode ?? process.kill(-child.pid, "SIGKILL"));
  const closed = new Promise((resolve) => child.once("exit", resolve));
  for (let i = 0; i < 500 && !existsSync(join(w.root, "installing")); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(existsSync(join(w.root, "installing")), "the setup never started");
  // a lost session takes the terminal with it
  if (signal === "SIGHUP") for (const pipe of [child.stdout, child.stderr]) pipe.destroy();
  process.kill(-child.pid, signal);
  await closed;
  return w;
}

for (const [what, signal] of [["Ctrl-C", "SIGINT"], ["a lost SSH session", "SIGHUP"]]) {
  test(`${what} while installing leaves no row and nothing on the server`, async (t) => {
    const w = await interrupted(t, signal);
    assert.equal(noted(w, "left"), "left\n");
    assert.equal(noted(w, "uninstalled"), "uninstall\n");
    assert.equal(existsSync(join(w.root, "opt/manta-releases")), false);
  });
}

test("Ctrl-C while installing a repair keeps the row and the server", async (t) => {
  const w = await interrupted(t, "SIGINT", { before: (x) => added(x, "srv-1") });
  assert.equal(noted(w, "left"), "");
  assert.equal(noted(w, "uninstalled"), "");
  assert.ok(existsSync(join(w.root, "opt/manta-releases/current")));
});
