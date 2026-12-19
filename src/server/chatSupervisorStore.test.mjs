// The chat supervisor's durable file (chatSupervisorStore.mjs): a real file in a temp folder, written atomically and read back.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSupervisorStore, sanitizeSupervisorState, emptySupervisorState } from "./chatSupervisorStore.mjs";

const STATE = { stops: { ses_a: 100 }, chats: { ses_b: { wakes: [1, 2], budgetReportedAt: 3, incident: { endAt: 4, wakes: 2, escalated: true } } } };

test("what is saved is what the next load reads; a missing file is an empty state", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sup-store-"));
  try {
    const store = createSupervisorStore({ path: join(dir, "nested", "chat-supervisor.json") });
    assert.deepEqual(store.load(), emptySupervisorState());
    await store.save(STATE);
    assert.deepEqual(store.load(), STATE);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a corrupt file is an empty state, and bad entries are dropped one by one, never trusted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sup-store-"));
  try {
    const path = join(dir, "s.json");
    await writeFile(path, "{not json");
    assert.deepEqual(createSupervisorStore({ path }).load(), emptySupervisorState());
    assert.deepEqual(sanitizeSupervisorState({ stops: { ok: 5, bad: "x", worse: null }, chats: { good: { wakes: [1, "x", 2] }, junk: 7, noInc: { wakes: [], incident: { endAt: "x", wakes: 1 } } } }), { stops: { ok: 5 }, chats: { good: { wakes: [1, 2] }, noInc: { wakes: [] } } });
    assert.deepEqual(sanitizeSupervisorState(null), emptySupervisorState());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a failed write rejects (the supervisor says so) and leaves the previous file whole", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sup-store-"));
  try {
    const path = join(dir, "s.json");
    const store = createSupervisorStore({ path });
    await store.save(STATE);
    await assert.rejects(store.save({ stops: { x: 1n }, chats: {} }), /BigInt/); // unserializable: nothing is written
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), STATE);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
