import "./testStateGuard.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { statePath } from "../shared/paths.mjs";
import {
  createInternalSessions,
  internalSessionsStore,
  migrateLegacyInternalSessions,
  INTERNAL_SESSIONS_PATH,
  LEGACY_INTERNAL_SESSIONS_PATH,
} from "./internalSessions.mjs";

test("durable production store excludes late internal events after restart despite a user tmux match", async () => {
  const first = createInternalSessions();
  await first.beginInternalSession()("restart-internal");
  const child = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { isInternalSession } from ${JSON.stringify(new URL("./internalSessions.mjs", import.meta.url).href)};
    console.log(await isInternalSession("restart-internal"));
  `], { encoding: "utf8" });
  assert.equal(child.trim(), "true", "a new process loads durable provenance without memory caches");
  const restarted = createInternalSessions();
  const projects = async () => [{ tmuxSession: "work", windows: [{ opencodeSessionId: "restart-internal", owner: "user" }] }];
  assert.equal((await restarted.resolvePipelineSession("restart-internal", projects)).owner, "cto");
});

test("concurrent durable writers preserve all IDs and persistence failure prevents successful creation", async () => {
  const a = createInternalSessions();
  const b = createInternalSessions();
  await Promise.all([a.beginInternalSession()("a"), b.beginInternalSession()("b")]);
  const restart = createInternalSessions();
  assert.equal(await restart.isInternalSession("a"), true);
  assert.equal(await restart.isInternalSession("b"), true);
  const broken = createInternalSessions({ store: { load: async () => ({ v: 1 }), save: async () => { throw new Error("disk-full"); } } });
  await assert.rejects(broken.beginInternalSession()("failed-write"), /disk-full/);
});

test("corrupt provenance after restart fails closed instead of returning human ownership", async () => {
  const prior = await internalSessionsStore.load();
  try {
    await writeFile(internalSessionsStore.path, "not-json", { mode: 0o600 });
    assert.throws(() => internalSessionsStore.loadSync());
    const restart = createInternalSessions();
    await assert.rejects(restart.resolvePipelineSession("late", async () => {
      assert.fail("must not consult tmux when provenance is unreadable");
    }));
  } finally { await internalSessionsStore.save(prior); }
});

// ---------------------------------------------------------------------------
// BET-1541 — the barrier bound is per-attempt, not total. Transient stalls
// (patchStore write-lock contention, a writer/read generation race) must
// recover on retry inside the fail-closed budget (readAttempts × barrierMs);
// only a genuinely stuck store fails consumers closed within that budget.
// ---------------------------------------------------------------------------

function fakeProvenanceStore({ gateFirstLoad = false, saveDelayMs = 0 } = {}) {
  let stored = { v: 1, ids: [] };
  let loads = 0;
  let releaseLoad;
  const loadGate = gateFirstLoad
    ? new Promise((resolve) => { releaseLoad = resolve; })
    : null;
  return {
    store: {
      load: async () => {
        loads += 1;
        if (loads === 1 && loadGate) await loadGate;
        return stored;
      },
      save: async (next) => {
        if (saveDelayMs > 0) await new Promise((r) => setTimeout(r, saveDelayMs));
        stored = next;
      },
    },
    releaseLoad: releaseLoad ?? (() => {}),
  };
}

test("BET-1541: a writer bumping the generation mid-read retries instead of failing the reader", async () => {
  const { store, releaseLoad } = fakeProvenanceStore({ gateFirstLoad: true });
  const reader = createInternalSessions({ store, barrierMs: 50, readAttempts: 3 });
  const writer = createInternalSessions({ store, barrierMs: 50, readAttempts: 3 });
  const read = reader.internalSessionIds();
  await new Promise((r) => setTimeout(r, 5)); // let the read's flight reach its (gated) load
  await writer.beginInternalSession()("sid-w"); // bumps the generation while the flight waits
  releaseLoad();
  const ids = await read; // attempt 1 throws provenance-updating; attempt 2 must succeed
  assert.ok(ids.has("sid-w"), "the retried read observes the writer's registration");
});

test("BET-1541: a registration slower than one barrier resolves on retry within the budget", async () => {
  const { store } = fakeProvenanceStore({ saveDelayMs: 120 });
  const inst = createInternalSessions({ store, barrierMs: 50, readAttempts: 3 });
  const registration = inst.beginInternalSession()("sid-slow");
  const read = inst.internalSessionIds(); // attempt 1 barrier times out at 50ms while save is in flight
  await registration;
  const ids = await read;
  assert.ok(ids.has("sid-slow"));
});

test("BET-1541: a genuinely stuck store fails closed within the retry budget", async () => {
  let releaseSave;
  const saveGate = new Promise((resolve) => { releaseSave = resolve; });
  let stored = { v: 1, ids: [] };
  const store = {
    load: async () => stored,
    save: async (next) => { await saveGate; stored = next; },
  };
  const inst = createInternalSessions({ store, barrierMs: 50, readAttempts: 3 });
  const registration = inst.beginInternalSession()("sid-stuck");
  try {
    const started = Date.now();
    await assert.rejects(inst.internalSessionIds(), /provenance-timeout/);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1500, `fail-closed budget exceeded: ${elapsed}ms`);
    await assert.rejects(inst.internalSessionIds(), /provenance-timeout/, "still fail-closed on the next read");
  } finally {
    releaseSave();
    await registration.catch(() => {});
  }
});

test("a viewer window (owner view) is the user's own for the pipeline; job / unstamped keep their meaning", async () => {
  const is = createInternalSessions();
  const projects = async () => [{ tmuxSession: "work", windows: [
    { opencodeSessionId: "viewed", owner: "view" },
    { opencodeSessionId: "jobbed", owner: "job" },
    { opencodeSessionId: "bare" },
  ] }];
  assert.equal((await is.resolvePipelineSession("viewed", projects)).owner, "user");
  assert.equal((await is.resolvePipelineSession("jobbed", projects)).owner, "job");
  assert.equal((await is.resolvePipelineSession("bare", projects)).owner, "user");
});

// ---------------------------------------------------------------------------
// The store moved out of the former CTO folder: ~/.manta/internal-sessions.json, filled once from the old file.
// ---------------------------------------------------------------------------

test("the store lives at ~/.manta/internal-sessions.json, not in the former CTO folder", () => {
  assert.equal(INTERNAL_SESSIONS_PATH, statePath("internal-sessions.json"));
  assert.equal(internalSessionsStore.path, INTERNAL_SESSIONS_PATH);
  assert.equal(LEGACY_INTERNAL_SESSIONS_PATH, statePath("cto", "internal-sessions.json"));
});

async function withLegacyDirs(fn) {
  const dir = await mkdtemp(join(tmpdir(), "internal-sessions-migrate-"));
  try {
    await mkdir(join(dir, "cto"), { recursive: true });
    return await fn({ from: join(dir, "cto", "internal-sessions.json"), to: join(dir, "internal-sessions.json"), dir });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("migration: an existing old file is copied byte for byte, and the old file stays", async () => {
  await withLegacyDirs(async ({ from, to }) => {
    const bytes = JSON.stringify({ v: 1, ids: ["ses_a", "ses_b"], gone: { ses_b: 5 } }, null, 2);
    await writeFile(from, bytes, { mode: 0o600 });
    assert.equal(await migrateLegacyInternalSessions({ from, to }), "copied");
    assert.equal(await readFile(to, "utf-8"), bytes);
    assert.equal((await stat(to)).mode & 0o777, 0o600);
    assert.equal(await readFile(from, "utf-8"), bytes, "nothing is removed from the old folder");
    const store = createInternalSessions({ store: { load: async () => JSON.parse(await readFile(to, "utf-8")), save: async () => {} } });
    assert.equal(await store.isInternalSession("ses_a"), true, "the copied ids classify as internal");
    assert.equal(await store.isInternalSession("ses_b"), true);
  });
});

test("migration: booting twice neither duplicates nor loses ids, and never overwrites the new file", async () => {
  await withLegacyDirs(async ({ from, to, dir }) => {
    await writeFile(from, JSON.stringify({ v: 1, ids: ["ses_a"] }), { mode: 0o600 });
    assert.equal(await migrateLegacyInternalSessions({ from, to }), "copied");
    // The new store takes a registration after the first boot…
    await writeFile(to, JSON.stringify({ v: 1, ids: ["ses_a", "ses_new"] }), { mode: 0o600 });
    // …so a second boot must leave it exactly as it is.
    assert.equal(await migrateLegacyInternalSessions({ from, to }), "exists");
    assert.deepEqual(JSON.parse(await readFile(to, "utf-8")).ids, ["ses_a", "ses_new"]);
    assert.deepEqual((await readdir(dir)).sort(), ["cto", "internal-sessions.json"], "no temp file is left behind");
  });
});

test("migration: no old file means nothing is created", async () => {
  await withLegacyDirs(async ({ from, to, dir }) => {
    assert.equal(await migrateLegacyInternalSessions({ from, to }), "absent");
    assert.deepEqual((await readdir(dir)).sort(), ["cto"]);
  });
});

test("migration: a corrupt old file is copied as it is, so the new store keeps failing closed", async () => {
  await withLegacyDirs(async ({ from, to }) => {
    await writeFile(from, "not-json", { mode: 0o600 });
    assert.equal(await migrateLegacyInternalSessions({ from, to }), "copied");
    assert.equal(await readFile(to, "utf-8"), "not-json");
  });
});
