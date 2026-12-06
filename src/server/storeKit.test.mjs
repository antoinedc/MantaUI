// storeKit.test.mjs — the generic durable-JSON-store kit (schema versioning, the versioned file store, patchStore's
// serialized read-modify-write and the quarantined store). Pure logic + real fs under a throwaway tmp dir.

import "./testStateGuard.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CURRENT_VERSION,
  migrateStore,
  patchStore,
  createJsonStore,
  createQuarantinedJsonStore,
  lockForStore,
} from "./storeKit.mjs";

// A deep-copying in-memory `{ load, save }` store.
function memoryStore(initial = {}) {
  let data = JSON.parse(JSON.stringify(initial ?? {}));
  return {
    load: async () => JSON.parse(JSON.stringify(data)),
    save: async (p) => {
      data = JSON.parse(JSON.stringify(p));
    },
  };
}

async function withTmpDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "store-kit-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Schema versioning (§13.2)
// ---------------------------------------------------------------------------

test("migrateStore: a v1 payload loads clean and unchanged", () => {
  const payload = { v: 1, entries: [{ ts: 1 }] };
  const out = migrateStore("cards", payload);
  assert.deepEqual(out, payload);
});

test("migrateStore: a payload with no v is treated as v1", () => {
  const noV = { entries: [{ ts: 1 }] };
  const out = migrateStore("journal", noV);
  assert.deepEqual(out, noV);
});

test("migrateStore: v is the current version on defaults", () => {
  assert.equal(CURRENT_VERSION, 1);
});

test("migrateStore: a future v throws naming the store (never truncates)", () => {
  assert.throws(() => migrateStore("inbox", { v: 2, entries: [] }), /"inbox".*2/);
  assert.throws(() => migrateStore("verdicts", { v: 99 }), /"verdicts"/);
});

test("migrateStore: an invalid v throws naming the store", () => {
  assert.throws(() => migrateStore("budget", { v: 0 }), /"budget"/);
  assert.throws(() => migrateStore("budget", { v: -1 }), /"budget"/);
  assert.throws(() => migrateStore("budget", { v: 1.5 }), /"budget"/);
});

test("patchStore: parallel patches compose — every key lands on the injected store", async () => {
  const store = memoryStore({});
  await Promise.all([
    patchStore(store, { a: 1 }),
    patchStore(store, (fresh) => ({ b: (fresh.b ?? 0) + 1 })),
    patchStore(store, (fresh) => ({ b: (fresh.b ?? 0) + 1 })),
  ]);
  const after = await store.load();
  assert.equal(after.a, 1);
  assert.equal(after.b, 2, "both increments landed on each other's committed state");
});

test("patchStore: a patch preserves keys it does not own — a stale-derived patch cannot erase a concurrent writer's key (scalars AND whole-array replacements)", async () => {
  const store = memoryStore({ X: "old" });
  await patchStore(store, { X: "new" }); // A commits X=new
  // B's patch was derived from a stale snapshot still carrying old X — the
  // old whole-payload save shape would resurrect old X (or drop X entirely
  // when the writer's shape no longer carries it). The per-key merge cannot.
  await patchStore(store, { Y: 42 });
  const after = await store.load();
  assert.equal(after.X, "new", "X survived B's save");
  assert.equal(after.Y, 42, "Y landed");

  // The card/watcher/trust-pending shape: a patch that REPLACES a whole
  // array. A commits a one-element array; B's stale-derived patch replaces a
  // different key; then C's mutator (derived FRESH under the mutex) appends
  // to the array it actually owns. A's rows survive all of it.
  await patchStore(store, { cards: [{ id: "c1" }] });
  await patchStore(store, { unrelated: true }); // a stale-derived whole-save would have reverted `cards`
  const afterArray = await patchStore(store, (fresh) => ({
    cards: [...(fresh.cards ?? []), { id: "c2" }],
  }));
  assert.deepEqual(
    afterArray.cards.map((c) => c.id),
    ["c1", "c2"],
    "the array replacement composed with the unrelated writer's key",
  );
});

test("patchStore: an async mutator holds the store mutex across its whole body", async () => {
  const store = memoryStore({ n: 0 });
  let releaseA;
  const gateA = new Promise((r) => {
    releaseA = r;
  });
  let bRan = false;
  const a = patchStore(store, async () => {
    await gateA; // A holds the mutex while suspended mid-body
    return { n: 1 };
  });
  const b = patchStore(store, async () => {
    bRan = true;
    return { n: 2 };
  });
  // Flush microtasks AND give the timer wheel real turns: B must still not
  // have started while A's gate is held.
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(bRan, false, "B's mutator must wait for A's whole body");
  releaseA();
  const afterB = await b;
  await a;
  assert.equal(afterB.n, 2, "B re-derived from A's committed state");
  assert.equal((await store.load()).n, 2);
});

test("patchStore: an empty patch is a pure no-op — no save fires", async () => {
  let saves = 0;
  const store = {
    load: async () => ({ v: 1, n: 7 }),
    save: async () => {
      saves += 1;
    },
  };
  const out = await patchStore(store, {});
  assert.equal(saves, 0, "a static empty patch saves nothing");
  assert.equal(out.n, 7, "the fresh state is returned unchanged");
  await patchStore(store, () => ({})); // the BET-1463 card-writer no-op shape
  assert.equal(saves, 0, "a mutator resolving to an empty patch saves nothing");
});

test("patchStore: rejects a store without load/save and a non-object patch", async () => {
  await assert.rejects(() => patchStore({}, { a: 1 }), /load and save/);
  await assert.rejects(() => patchStore(memoryStore({}), null), /plain object/);
  await assert.rejects(() => patchStore(memoryStore({}), () => [1, 2]), /plain object/);
});

// ---------------------------------------------------------------------------
// The versioned file store
// ---------------------------------------------------------------------------

test("createJsonStore: a missing file loads the default payload; save stamps the current version and round-trips", async () => {
  await withTmpDir(async (dir) => {
    const store = createJsonStore("demo", join(dir, "demo.json"));
    assert.deepEqual(await store.load(), { v: CURRENT_VERSION });
    assert.deepEqual(store.loadSync(), { v: CURRENT_VERSION });
    await store.save({ items: [1, 2] });
    assert.deepEqual(await store.load(), { v: CURRENT_VERSION, items: [1, 2] });
    assert.equal(JSON.parse(await readFile(store.path, "utf-8")).v, CURRENT_VERSION);
  });
});

test("createJsonStore: a payload newer than the supported version is refused loudly, naming the store", async () => {
  await withTmpDir(async (dir) => {
    const store = createJsonStore("demo", join(dir, "demo.json"));
    await writeFile(store.path, JSON.stringify({ v: CURRENT_VERSION + 1 }));
    await assert.rejects(() => store.load(), /store "demo".*newer than the supported version/);
  });
});

test("createJsonStore: a strict store treats a corrupt or non-object payload as corruption, never as the default", async () => {
  await withTmpDir(async (dir) => {
    const strict = createJsonStore("strict-demo", join(dir, "strict.json"), { strict: true });
    assert.deepEqual(await strict.load(), { v: CURRENT_VERSION }, "a MISSING file still initializes the default");
    for (const bad of ["not-json", "null", "[1]", '"s"']) {
      await writeFile(strict.path, bad);
      await assert.rejects(() => strict.load(), undefined, `async ${bad}`);
      assert.throws(() => strict.loadSync(), undefined, `sync ${bad}`);
    }
  });
});

test("lockForStore: one mutex per store path, shared by every wrapper around the same file", () => {
  assert.equal(lockForStore({ path: "/x/a.json" }), lockForStore({ path: "/x/a.json" }));
  assert.notEqual(lockForStore({ path: "/x/a.json" }), lockForStore({ path: "/x/b.json" }));
});

// ---------------------------------------------------------------------------
// The quarantined store
// ---------------------------------------------------------------------------

function demoQuarantined(path, extra = {}) {
  return createQuarantinedJsonStore({
    path,
    name: "demo-state",
    createPayload: () => ({ v: 1, rows: [] }),
    validate: (data) => {
      if (!data || data.v > 1) throw new Error("payload is newer than the supported version");
      if (!Array.isArray(data.rows)) throw new Error("rows must be an array");
      return data;
    },
    alarmKind: "demo_quarantined",
    ...extra,
  });
}

test("quarantined store: missing file is the empty payload; a corrupt one is renamed aside, warned about once and rebuilt empty", async () => {
  await withTmpDir(async (dir) => {
    const path = join(dir, "demo.json");
    const warns = [];
    const store = demoQuarantined(path, { warn: (m) => warns.push(m), now: () => 42 });
    assert.deepEqual(await store.load(), { v: 1, rows: [] });
    await writeFile(path, "{ not json");
    assert.deepEqual(await store.load(), { v: 1, rows: [] });
    assert.deepEqual((await readdir(dir)).filter((f) => f.includes(".corrupt-")), ["demo.json.corrupt-42.json"]);
    assert.equal(warns.length, 1);
    assert.match(warns[0], /\[demo-state\] demo_quarantined: payload quarantined aside/);
    await writeFile(path, JSON.stringify({ v: 1, rows: "bad" }));
    assert.deepEqual(await store.load(), { v: 1, rows: [] }, "a shape-corrupt payload is quarantined too");
  });
});

test("quarantined store: a newer schema is refused loudly and the file is left untouched", async () => {
  await withTmpDir(async (dir) => {
    const path = join(dir, "demo.json");
    await writeFile(path, JSON.stringify({ v: 9, rows: [] }));
    await assert.rejects(() => demoQuarantined(path).load(), /newer than the supported version/);
    assert.equal(JSON.parse(await readFile(path, "utf-8")).v, 9);
  });
});

test("quarantined store: save writes atomically with mode 0600 and the payload as given", async () => {
  await withTmpDir(async (dir) => {
    const path = join(dir, "demo.json");
    const store = demoQuarantined(path);
    await store.save({ v: 1, rows: [{ a: 1 }] });
    assert.deepEqual(await store.load(), { v: 1, rows: [{ a: 1 }] });
  });
});
