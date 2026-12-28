import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { addReading, createHealthReader } from "./health.mjs";

const files = (map) => async (path) => {
  if (path in map) return map[path];
  throw Object.assign(new Error("no"), { code: "ENOENT" });
};
const statfs = async () => ({ blocks: 1000, bfree: 600, bsize: 4096 });

test("a sandbox reads the machine: memory less what is available, the processor's share, disk, the kernel's kill counter", async () => {
  let stat = "cpu  100 0 100 800 0 0 0 0 0 0\n";
  let at = 0;
  const readFile = async (path) =>
    files({ "/proc/meminfo": "MemTotal: 1000 kB\nMemAvailable: 400 kB\n", "/proc/stat": stat, "/proc/vmstat": "a 1\noom_kill 3\n" })(path);
  const read = createHealthReader({ shared: false, home: "/h", readFile, statfs, cores: () => 2, now: () => at });
  const first = await read();
  assert.deepEqual(first.size, { cpus: 2, memoryBytes: 1000 * 1024, diskBytes: 1000 * 4096 });
  assert.deepEqual(first.now, { memoryBytes: 600 * 1024, cpuPercent: null, diskBytes: 400 * 4096 });
  assert.equal(first.kills, 3);
  stat = "cpu  400 0 100 900 0 0 0 0 0 0\n"; // 400 ticks on, 100 of them idle
  at = 5000;
  assert.equal((await read()).now.cpuPercent, 75);
  at = 5100;
  stat = "cpu  500 0 100 900 0 0 0 0 0 0\n";
  assert.equal((await read()).now.cpuPercent, null, "two readings close together say nothing");
});

test("a user's own server reads the workspace's cgroup, never the server's memory or kills", async () => {
  const cg = "/sys/fs/cgroup/mantaworkspaces.slice/manta-ws@a.service";
  let usage = 1_000_000;
  let at = 0;
  const readFile = async (path) =>
    files({
      "/proc/self/cgroup": "0::/mantaworkspaces.slice/manta-ws@a.service\n",
      "/proc/meminfo": "MemTotal: 1000 kB\nMemAvailable: 400 kB\n",
      "/proc/vmstat": "oom_kill 9\n",
      [`${cg}/memory.current`]: "5000\n",
      [`${cg}/memory.stat`]: "anon 1\ninactive_file 1000\n",
      [`${cg}/cpu.stat`]: `usage_usec ${usage}\n`,
      [`${cg}/memory.events`]: "oom 1\noom_kill 1\n",
    })(path);
  const read = createHealthReader({ shared: true, home: "/h", readFile, statfs, cores: () => 4, now: () => at });
  const first = await read();
  assert.equal(first.shared, true);
  assert.equal(first.now.memoryBytes, 4000);
  assert.equal(first.kills, 1);
  at = 5000;
  usage += 10_000_000; // 10 processor-seconds in 5 s on 4 cores
  assert.equal((await read()).now.cpuPercent, 50);
});

test("files that can't be read are unknown", async () => {
  for (const shared of [false, true]) {
    const read = createHealthReader({ shared, home: "/h", readFile: files({}), statfs: async () => Promise.reject(new Error("no")), cores: () => 2 });
    const r = await read();
    assert.deepEqual(r.now, { memoryBytes: null, cpuPercent: null, diskBytes: null });
    assert.deepEqual(r.size, { cpus: 2, memoryBytes: null, diskBytes: null });
    assert.equal(r.kills, null);
  }
});

const reading = (kills, memoryBytes = 1) => ({ size: {}, shared: false, now: { memoryBytes, cpuPercent: null, diskBytes: 1 }, kills });
const feed = (list) => list.reduce((acc, [r, ids = []]) => addReading(acc?.kept ?? null, r, ids, 1), null);

test("kills are the rise since the round began, with what ran; peaks outlive a failed figure", () => {
  const out = feed([[reading(7, 5)], [reading(7, 9), ["c1"]], [reading(9, null), ["c2", "c3"]], [reading(9, 2), ["c4"]]]);
  assert.equal(out.health.kills.count, 2);
  assert.deepEqual(out.health.kills.calls, [{ callIds: ["c2", "c3"], at: 1 }]);
  assert.equal(out.health.peak.memoryBytes, 9);
  assert.equal(out.health.now.memoryBytes, 2);
  assert.equal(out.killed, false);
  assert.equal(feed([[reading(7)], [reading(8)]]).killed, true);
});

test("up to ten commands are named; a kill with none seen is recorded as such", () => {
  const ids = Array.from({ length: 12 }, (_, i) => `c${i}`);
  assert.deepEqual(feed([[reading(0)], [reading(1), ids]]).health.kills.calls[0].callIds, ids.slice(0, 10));
  assert.deepEqual(feed([[reading(0)], [reading(1), ["c1"]], [reading(2)]]).health.kills.calls.map((c) => c.callIds), [["c1"], []]);
});

test("an unreadable counter is unknown, never none; counted kills stay; a counter that started over adds up", () => {
  assert.equal(feed([[reading(null)]]).health.kills.count, null);
  assert.equal(feed([[reading(0)], [reading(null)]]).health.kills.count, null);
  assert.equal(feed([[reading(0)], [reading(2)], [reading(null)]]).health.kills.count, 2);
  assert.equal(feed([[reading(4)], [reading(6)], [reading(1)]]).health.kills.count, 3);
});

// The kernel files of this machine: what a sandbox really gives.
test("on Linux the real files are read", { skip: process.platform !== "linux" }, async () => {
  const r = await createHealthReader({ shared: false, home: homedir() })();
  assert.ok(r.size.memoryBytes > r.now.memoryBytes && r.now.memoryBytes > 0);
  assert.ok(r.now.diskBytes > 0 && r.size.diskBytes > r.now.diskBytes);
});
