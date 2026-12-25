// join.sh's refusals, with stand-ins for the programs it asks. What it installs is release.test.mjs's and vm.e2e.mjs's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
  if (systemd) mkdirSync(join(root, "run/systemd/system"), { recursive: true });
  writeFileSync(join(root, "meminfo"), `MemTotal:       ${memoryKB} kB\n`);
  const run = () => spawnSync("bash", ["-c", `sed "s/@BOX_ID@/box-1/" "$1" | bash -s -- https://box.example CODE`, "sh", SCRIPT], { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, MANTA_JOIN_ROOT: root, MANTA_JOIN_MEMINFO: join(root, "meminfo") } });
  return { root, run };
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
