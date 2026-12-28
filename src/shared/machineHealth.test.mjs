import { test } from "node:test";
import assert from "node:assert/strict";
import { BOX_LINE, cleanHealth, NO_READINGS, resultLine, runningLine } from "./machineHealth.mjs";

const GB = 1024 ** 3;
const health = (over = {}) => ({
  v: 1,
  at: 1,
  size: { cpus: 2, memoryBytes: 4 * GB, diskBytes: 32 * GB },
  shared: false,
  now: { memoryBytes: GB, cpuPercent: 10, diskBytes: 8 * GB },
  peak: { memoryBytes: 2.1 * GB, cpuPercent: 88.4, diskBytes: 9 * GB },
  kills: { count: 0, calls: [] },
  ...over,
});

test("all well is the spec's one line", () => {
  assert.equal(resultLine(health()), "Machine: 2 CPU, 4 GB memory, 32 GB disk. Highest reading (one every 5 s, short peaks are missed): memory 2.1 GB, processor 88%, disk 9 GB. No memory kills.");
});

test("kills say the count and what ran", () => {
  const h = health({ kills: { count: 2, calls: [] } });
  assert.match(resultLine(h, { commands: ["npm test"] }), / 2 processes killed for lack of memory, while running: npm test$/);
  assert.match(resultLine(h, { commands: ["npm test", "make"] }), / while these ran: npm test; make$/);
  assert.match(resultLine(h), / 2 processes killed for lack of memory\.$/);
  assert.match(resultLine(h, { commands: ["sleep 30"], others: true }), / while running: sleep 30 \(background or helper commands may have been running too\)$/);
  assert.match(runningLine(h, { commands: ["sleep 30"], others: true, ageMs: 0 }), /sleep 30 \(background or helper/);
});

test("unknown is said as unknown, never as zero or none", () => {
  const line = resultLine(health({ peak: { memoryBytes: 0, cpuPercent: null, diskBytes: null }, kills: { count: null, calls: [] } }));
  assert.match(line, /memory 0 GB, processor unknown, disk unknown\. Memory kills unknown\.$/);
});

test("a silent machine's line has its age; no reading, the box and a running task have their own", () => {
  assert.match(resultLine(health(), { silentMs: 3 * 60_000 }), /^Machine \(last heard 3 min before the end\): 2 CPU/);
  assert.equal(resultLine(null), NO_READINGS);
  assert.equal(NO_READINGS, "Machine: no readings.");
  assert.equal(BOX_LINE, "Machine: the box. Use per task isn't measured there.");
  assert.match(runningLine(health(), { ageMs: 12_000 }), /^Machine \(read 12 s ago\): .* Now: memory 1 GB, processor 10%, disk 8 GB\. Highest reading \(one every 5 s, short peaks are missed\): /);
  assert.match(resultLine(health({ shared: true })), /disk \(the whole server's\)\./);
});

test("a machine's own words are held to the contract and stay under 1 KB", () => {
  assert.equal(cleanHealth({ v: 2 }), null);
  const id = "x".repeat(500);
  const c = cleanHealth({ ...health(), extra: "y".repeat(9999), now: { memoryBytes: "lots", cpuPercent: -1 }, kills: { count: 1, calls: Array(50).fill({ callIds: Array(12).fill(id), at: 1 }) } });
  assert.deepEqual(c.now, { memoryBytes: null, cpuPercent: null, diskBytes: null });
  assert.equal(c.kills.calls.length, 5);
  assert.equal(c.kills.calls[0].callIds.length, 10);
  assert.equal(c.extra, undefined);
  assert.ok(JSON.stringify({ ...c, kills: { count: c.kills.count, calls: [] } }).length < 1024);
});
