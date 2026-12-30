// A machine started to fetch what its task left saves nothing while a container may still be writing. The command that stops things is
// run here by a real shell, with the machine's programs stood in for (`PATH` holds only those).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFakeFreestyle } from "./fakeFreestyle.mjs";
import { createFreestyleProvider } from "./freestyle.mjs";
import { createMachines } from "./machines.mjs";
import { openState } from "./state.mjs";

/** The machine's programs. `docker`: what its `ps` and `kill` do; null: no container service at all. */
function programs(docker) {
  const dir = mkdtempSync(join(tmpdir(), "d-bin-"));
  const script = (name, body) => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  for (const name of ["systemctl", "pkill", "rm", "install"]) script(name, "exit 0");
  symlinkSync("/usr/bin/xargs", join(dir, "xargs"));
  if (docker) {
    script("dockerd", "exit 0");
    script("docker", `case "$1" in ps) ${docker.ps} ;; kill) ${docker.kill} ;; esac`);
  }
  return dir;
}
const REFUSES = "echo MARKER-output >&2; exit 1";
const running = (dir) => `[ -f ${dir}/stopped ] || echo c0ffee`;

async function fetched(docker) {
  const t = Date.parse("2026-12-23T10:00:00Z");
  const file = join(mkdtempSync(join(tmpdir(), "d-m-")), "machines.json");
  const f = createFakeFreestyle({ now: () => t });
  const logs = [];
  const log = (level, msg) => logs.push(`${level} ${msg}`);
  const stamps = mkdtempSync(join(tmpdir(), "d-c-"));
  const bin = programs(docker?.(stamps));
  let saves = 0;
  let m;
  f.hooks.exec = (_id, command, o) => {
    if (/rescueSave\.mjs$/.test(command)) return (saves += 1), '{"looked":true,"nothing":true}';
    if (o?.stdin) return void setImmediate(() => m.onWorker("online", JSON.parse(o.stdin).workerId));
    if (/install -d/.test(command)) {
      try {
        execFileSync("/bin/sh", ["-c", command], { env: { PATH: bin }, stdio: "pipe" });
      } catch (e) {
        throw Object.assign(new Error(`freestyle exec failed with status ${e.status}: ${e.stderr}`), { exit: e.status });
      }
    }
    return "";
  };
  const provider = createFreestyleProvider({ client: f.client, box: "box-1", loginRetryMs: 1, log });
  const fetchLeft = (rec, { signal, limitMs, forMs, ageMs }) => provider.fetchWork(rec.vmId, { files: {}, input: {}, signal, limitMs, forMs, ageMs, receive: async () => ({ done: true, commitsElsewhere: false }) });
  const runs = {};
  m = createMachines({
    provider, fetchLeft, core: { addWorker: () => {}, worker: () => {} }, state: openState(file), settings: () => ({ maxMachines: 3, dailyUsd: 30 }),
    enrol: async () => ({ url: "https://box.example", code: "code" }), lookup: async (key) => runs[key] ?? null,
    images: { ready: () => ({ id: "sh-base", cpu: 8, memoryGiB: 16, storageGiB: 64 }), sweep: async () => {} }, now: () => t, acquireMs: 20_000, log,
  });
  const saved = () => JSON.parse(readFileSync(file, "utf8")).machines["job-1:1"];
  await m.acquire({ runKey: "job-1:1", projectId: "proj", login: { token: "token" }, limitMs: 3_600_000 });
  const left = { branch: "b", baseSha: "a", headSha: "c", delivered: true, commits: 1, uncommitted: { count: 1, paths: ["a"] } };
  await m.pause("job-1:1", { git: left });
  runs["job-1:1"] = { live: false, git: left };
  const { deleteAt } = saved();
  await m.sweep();
  for (let i = 0; i < 2000 && !(saved().rescue && !saved().fetching); i++) await new Promise((r) => setTimeout(r, 5));
  const rec = saved();
  return { saves, rec, kept: rec.deleteAt === deleteAt, vm: [...f.vms.values()][0], logs: logs.join("\n") };
}

test("with a container still running, or no way to tell, nothing is saved: the try failed, the 7 days stay, the machine is paused", async () => {
  for (const [what, docker] of [
    ["a container refuses to stop", (dir) => ({ ps: running(dir), kill: REFUSES })],
    ["the containers can't be listed", () => ({ ps: REFUSES, kill: "exit 0" })],
  ]) {
    const got = await fetched(docker);
    assert.deepEqual([got.saves, got.rec.rescue.tries, got.rec.rescue.done, got.rec.keep, got.kept, got.vm.state], [0, 1, undefined, true, true, "paused"], what);
    assert.doesNotMatch(got.logs, /MARKER/, what);
  }
  for (const [what, docker] of [
    ["no container service", null],
    ["its containers stop", (dir) => ({ ps: running(dir), kill: `: >${dir}/stopped` })],
  ]) {
    const got = await fetched(docker);
    assert.deepEqual([got.saves, got.rec.rescue.done, got.vm.state], [1, "saved", "paused"], what);
  }
});
