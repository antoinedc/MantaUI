// install.sh --with-worker (v3 plan, U13): without the flag the install writes nothing of the
// worker; with it the worker unit (and the captured drop-ins) are written and enabled. Runs the
// real install_worker_unit function from scripts/install.sh in a throwaway HOME with a stub
// `systemctl` that records its calls.

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");
const INSTALL_SH = join(REPO, "scripts", "install.sh");
const FIXTURE = join(HERE, "fixtures", "captured-env", "systemd-dropins.json");

function walk(dir, base = dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name), base) : [join(dir, e.name).slice(base.length)],
  );
}

// Source install.sh in test mode, then run `body` with the globals main() would have set.
function run({ withWorker, captured, body = "install_worker_unit" }) {
  const home = mkdtempSync(join(tmpdir(), "worker-install-"));
  try {
    const stubs = join(home, "stubs");
    mkdirSync(stubs);
    writeFileSync(join(stubs, "systemctl"), `#!/bin/sh\necho "$@" >> "${home}/systemctl.log"\n`);
    chmodSync(join(stubs, "systemctl"), 0o755);
    const env = {
      ...process.env,
      HOME: home,
      PATH: `${stubs}:${process.env.PATH}`,
      MANTA_INSTALL_TEST_MODE: "1",
    };
    delete env.MANTA_WORKER_CAPTURED_ENV;
    if (captured) {
      const c = JSON.parse(readFileSync(FIXTURE, "utf8"));
      c.home = home; // the capture must come from the installing user's HOME
      Object.assign(c, captured(c) ?? {});
      writeFileSync(join(home, "captured.json"), JSON.stringify(c));
      env.MANTA_WORKER_CAPTURED_ENV = join(home, "captured.json");
    }
    const before = walk(home);
    const script = `set +e
source '${INSTALL_SH}'
MANTA_HOME='${REPO}'; NODE='${process.execPath}'; IS_MACOS=0; DRY_RUN=0
UNIT_DIR="$HOME/.config/systemd/user"; AUTH_DIR="$HOME/.manta"
${withWorker ? "WITH_WORKER=1" : ""}
( ${body} )
echo "RC=$?"
`;
    const res = spawnSync("bash", ["-c", script], { env, encoding: "utf8" });
    const out = `${res.stdout}${res.stderr}`;
    const after = walk(home).filter((f) => !before.includes(f));
    const calls = existsSync(join(home, "systemctl.log")) ? readFileSync(join(home, "systemctl.log"), "utf8").trim().split("\n") : [];
    const unit = join(home, ".config", "systemd", "user", "manta-worker.service");
    return { out, after: after.filter((f) => f !== "/systemctl.log"), calls, unit, home, rc: Number(out.match(/RC=(\d+)/)?.[1]) };
  } finally {
    // callers read files before cleanup through `inspect`
  }
}

function inspect(opts, fn) {
  const r = run(opts);
  try {
    return fn(r);
  } finally {
    rmSync(r.home, { recursive: true, force: true });
  }
}

test("without --with-worker the install writes nothing of the worker and never touches systemctl", () => {
  inspect({ withWorker: false, captured: () => ({}) }, (r) => {
    assert.equal(r.rc, 0);
    assert.deepEqual(r.after.filter((f) => f !== "/captured.json" && !f.startsWith("/stubs/")), []);
    assert.deepEqual(r.calls, []);
  });
});

test("with --with-worker the unit and the captured drop-ins are written (0600) and the unit is enabled", () => {
  inspect({ withWorker: true, captured: () => ({}) }, (r) => {
    assert.equal(r.rc, 0, r.out);
    const files = r.after.filter((f) => f !== "/captured.json" && !f.startsWith("/stubs/")).sort();
    assert.deepEqual(files, [
      "/.config/systemd/user/manta-worker.service",
      "/.config/systemd/user/manta-worker.service.d/10-env.conf",
      "/.config/systemd/user/manta-worker.service.d/20-limits.conf",
    ]);
    assert.equal(statSync(r.unit).mode & 0o777, 0o600);
    assert.match(readFileSync(r.unit, "utf8"), /^ExecStart=.*src\/cli\/manta\.mjs worker run$/m);
    assert.deepEqual(r.calls, ["--user daemon-reload", "--user enable --now manta-worker.service"]);
    assert.doesNotMatch(r.out, /fixture-secret/);
  });
});

test("with --with-worker and no captured environment (fresh install) the worker gets the installing user's PATH and nothing else", () => {
  inspect({ withWorker: true }, (r) => {
    assert.equal(r.rc, 0, r.out);
    const unit = readFileSync(r.unit, "utf8");
    assert.deepEqual(unit.match(/^Environment="([A-Za-z_]+)=/gm), ['Environment="PATH=']);
    assert.match(unit, /^Environment="PATH=[^"]*\.local\/bin/m);
    assert.equal(existsSync(`${r.unit}.d`), false);
  });
});

test("a capture that cannot be rendered fails the install loudly and enables nothing", () => {
  inspect({ withWorker: true, captured: () => ({ privateTmp: "yes" }) }, (r) => {
    assert.notEqual(r.rc, 0);
    assert.match(r.out, /could not render the worker unit/);
    assert.deepEqual(r.calls, []);
    assert.equal(existsSync(r.unit), false);
  });
});

test("the --with-worker flag is parsed by the real arg parser (and absent by default)", () => {
  // Source the real main() (minus its trailing `main "$@"`) and run it with --help, which returns at once.
  const dir = mkdtempSync(join(tmpdir(), "worker-args-"));
  try {
    const copy = join(dir, "install.sh");
    writeFileSync(copy, readFileSync(INSTALL_SH, "utf8").replace(/\nmain "\$@"\n?$/, "\n"));
    const flag = (args) =>
      spawnSync("bash", ["-c", `set +e\nsource '${copy}'\nmain ${args} >/dev/null 2>&1\necho "WITH_WORKER=$WITH_WORKER"`], {
        encoding: "utf8",
        env: { ...process.env, MANTA_INSTALL_TEST_MODE: "0" },
      }).stdout;
    assert.match(flag("--with-worker --help"), /WITH_WORKER=1/);
    assert.match(flag("--help"), /WITH_WORKER=0/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("install_worker_unit is the only worker step in main, and it is a no-op unless WITH_WORKER=1", () => {
  const src = readFileSync(INSTALL_SH, "utf8");
  assert.equal((src.match(/^\s*install_worker_unit$/gm) ?? []).length, 1);
  assert.match(src, /install_worker_unit\(\) \{\n  \[ "\$\{WITH_WORKER:-0\}" = "1" \] \|\| return 0/);
});
