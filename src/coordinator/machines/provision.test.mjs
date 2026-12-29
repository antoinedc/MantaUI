// The recipe's steps in provision.sh. The script needs root and a fresh machine, so only its part from the root step to the
// install command runs here, its two system paths moved into a throwaway folder and `runuser` replaced by a recorder.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const script = (name) => readFileSync(new URL(`../../../scripts/worker/snapshot/${name}`, import.meta.url), "utf8");
const SH = script("provision.sh");

function build({ system, setup = "true" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "d-p-"));
  for (const d of ["in", "root", "home/project"]) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, "in/setup.sh"), `echo "setup $AS_WORKER" >>'${dir}/log'\nenv -0 >'${dir}/setup.env'\n${setup}`);
  writeFileSync(join(dir, "in/project.bundle"), "");
  if (system !== undefined) writeFileSync(join(dir, "in/system.sh"), system.replaceAll("$DIR", dir));
  const part = SH.slice(SH.indexOf("# the recipe's root step"), SH.indexOf("# so that a task doesn't install again"))
    .replaceAll("/etc/manta-worker.env", join(dir, "env"))
    .replace(/\/root\b/g, join(dir, "root"));
  const harness = `set -euo pipefail
runuser() { shift 3; echo "worker $*" >>'${dir}/log'; case "$*" in *commands.sh*) echo "commands: /root is $(stat -c %a '${join(dir, "root")}')" >>'${dir}/log' ;; esac; case "$*" in *"bash -eo pipefail"*) AS_WORKER=worker "$@" ;; esac; }
${part}`;
  const run = () => execFileSync("bash", ["-c", harness], { stdio: "pipe", env: { PATH: process.env.PATH, IN: join(dir, "in"), H: join(dir, "home"), U: "manta-worker", BASE_REF: "refs/heads/main", BRANCH: "main" } });
  const log = () => readFileSync(join(dir, "log"), "utf8").trim().split("\n");
  const setupEnv = () => Object.fromEntries(readFileSync(join(dir, "setup.env"), "utf8").split("\0").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  return { dir, run, log, setupEnv };
}

test("the root step runs after the worker user exists, as root from /root, before the project is cloned and installed", () => {
  const b = build({ system: `echo "system \${AS_WORKER:-root} $PWD" >>'$DIR/log'` });
  b.run();
  const log = b.log();
  assert.equal(log[0], `system root ${join(b.dir, "root")}`);
  assert.ok(log.findIndex((l) => / git init /.test(l)) > 0);
  assert.equal(log.at(-2), "setup worker");
  assert.match(log.at(-1), / git -C \S+\/home\/project reset -q --hard$/); // what the install rewrote is put back
  const part = SH.indexOf("# the recipe's root step");
  assert.ok(SH.indexOf('useradd -m -s /bin/bash "$U"') < part && part < SH.indexOf("as_user git init"));
});

test("setup gets the file's variables as written; blank lines and comments are ignored", () => {
  const b = build({
    system: `cat >>'$DIR/env' <<'END'
# a comment
  # an indented one

DATABASE_URL=postgres://app:p&ss$HOME=x@localhost/app?a=1&b=2
SECOND=two words
END`,
  });
  b.run();
  const env = b.setupEnv();
  assert.equal(env.DATABASE_URL, "postgres://app:p&ss$HOME=x@localhost/app?a=1&b=2");
  assert.equal(env.SECOND, "two words");
});

test("without a root step the environment file is there, empty and readable, and setup runs", () => {
  const b = build();
  b.run();
  const file = statSync(join(b.dir, "env"));
  assert.deepEqual([file.size, file.mode & 0o777], [0, 0o644]);
  assert.equal(b.log().at(-2), "setup worker");
});

test("a root step that fails, also inside a pipe, fails the build before the project is touched", () => {
  for (const system of ["exit 3", "false | true\necho went-on >>'$DIR/log'"]) {
    const b = build({ system });
    assert.throws(b.run);
    assert.equal(existsSync(join(b.dir, "log")), false);
  }
});

test("the worker service reads the environment file and starts without it", () => {
  assert.match(script("manta-worker.service"), /^EnvironmentFile=-\/etc\/manta-worker\.env$/m);
  // a task's secret files: in memory. The folder is kept over a stop too: an engine left running holds it, and a new one would be hidden from it
  for (const line of ["RuntimeDirectory=manta-secrets-%N", "RuntimeDirectoryMode=0700", "RuntimeDirectoryPreserve=yes", "BindPaths=/run/manta-secrets-%N:/home/manta-worker/.manta-secrets"]) {
    assert.ok(script("manta-worker.service").includes(`\n${line}\n`), line);
  }
});

test("the user's commands are installed once the worker user can reach the files that were sent (they lie under /root)", () => {
  const b = build();
  // as on a fresh machine: /root is closed to everyone else
  chmodSync(join(b.dir, "root"), 0o700);
  writeFileSync(join(b.dir, "in/commands.sh"), "");
  b.run();
  assert.equal(b.log().find((l) => l.startsWith("commands:")), "commands: /root is 711");
});
