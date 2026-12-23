// inventory.check.mjs — no server needed. Run: node --import ./scripts/testSandbox.mjs --test tests/app-contract/*.check.mjs
//
// 1. inventory.json lists the surfaces inventory.mjs finds in the code RIGHT NOW (a channel, route or event added to an app without a case
//    or a stated reason fails here);
// 2. every surface has a case or a reason, every case claims real surfaces, the required areas have cases, and ≥ 90 % of the surfaces
//    the desktop or iOS app uses have a case.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildInventory } from "./inventory.mjs";
import { CASES } from "./cases/index.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const recorded = JSON.parse(readFileSync(join(HERE, "inventory.json"), "utf8"));
const { inventory, stale } = await buildInventory();

test("inventory.json lists the surfaces the code uses today", () => {
  // (which files use them is information, not contract: it may lag until the next --write)
  const core = (inv) => inv.surfaces.map((s) => `${s.id} → ${s.case ?? "no case"}`);
  assert.deepEqual(core(recorded), core(inventory), "run: node tests/app-contract/inventory.mjs --write");
});

test("every surface has a case or a stated reason; every case claims surfaces that exist", () => {
  assert.deepEqual(stale, [], "cases claim surfaces the inventory does not have");
  const unexplained = recorded.surfaces.filter((s) => !s.case && (!s.notCovered || s.notCovered === "UNEXPLAINED"));
  assert.deepEqual(unexplained.map((s) => s.id), [], "surfaces without a case and without a reason");
  for (const s of recorded.surfaces) assert.ok(s.refs.length > 0, `${s.id} has no reference into a consumer`);
});

test("at least 90% of the surfaces the apps use have a case", () => {
  const used = recorded.surfaces.filter((s) => s.consumers.includes("desktop") || s.consumers.includes("ios"));
  const covered = used.filter((s) => s.case);
  assert.ok(covered.length / used.length >= 0.9, `only ${covered.length}/${used.length} app-used surfaces have a case`);
});

test("the areas the brief requires all have cases", () => {
  const ids = new Set(CASES.map((c) => c.id));
  for (const need of ["pairing-flow", "chat-read", "chat-send-stream", "chat-question", "chat-abort", "jobs-lifecycle", "pty-shell", "pty-launchers", "tracker", "routines", "schedules", "chat-sessions", "files", "pages-widgets-outbox", "tools-session", "push-notify"]) {
    assert.ok(ids.has(need), `no case ${need}`);
  }
  assert.equal(new Set(CASES.map((c) => c.id)).size, CASES.length, "case ids are unique");
});

test("every /rpc channel the wire client sends and the box serves, every iOS channel, and every tool route is in the inventory", () => {
  const rpc = new Set(recorded.surfaces.filter((s) => s.surface === "rpc").map((s) => s.name));
  const httpApi = readFileSync(join(HERE, "../../src/renderer/api/httpApi.ts"), "utf8");
  const types = readFileSync(join(HERE, "../../src/shared/types.ts"), "utf8");
  const ipc = {};
  const block = types.slice(types.indexOf("export const IPC = {"));
  for (const m of block.slice(0, block.indexOf("} as const")).matchAll(/^\s+([A-Za-z0-9_]+):\s*"([^"]+)"/gm)) ipc[m[1]] = m[2];
  // channels the desktop's wire client sends
  const sent = new Set([...httpApi.matchAll(/\brpc[A-Za-z]*(?:<[^()]*?>)?\(\s*IPC\.([A-Za-z0-9_]+)/g)].map((m) => ipc[m[1]]));
  assert.ok(sent.size > 200, `expected 200+ rpc channels in httpApi.ts, found ${sent.size}`);
  const server = readFileSync(join(HERE, "../../src/server/rpc.mjs"), "utf8");
  const missing = [...sent].filter((c) => !rpc.has(c) && server.includes(`"${c}"`));
  assert.deepEqual(missing, [], "channels httpApi sends and the box serves, but the inventory lacks");
  const tools = recorded.surfaces.filter((s) => s.consumers.includes("tools")).map((s) => s.name);
  for (const need of ["POST /api/delegate", "POST /api/schedule", "POST /api/webhook", "POST /api/widgets", "POST /api/media", "POST /api/serve-page", "POST /api/routines", "POST /api/tracker/:op", "POST /api/notify", "GET /api/peers", "POST /api/progress", "POST /api/app-control", "POST /api/secrets/provide", "POST /api/outbox/push"]) {
    assert.ok(tools.includes(need), `the tools' route ${need} is missing from the inventory`);
  }
  const ios = recorded.surfaces.filter((s) => s.consumers.includes("ios"));
  assert.ok(ios.length > 150, `the iOS app should account for 150+ surfaces, found ${ios.length}`);
});
