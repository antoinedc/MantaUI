// sessionFolder.test.mjs — item #215: the outside-query check's "which folder is this session in" step must not wait on opencode's HTTP queue.
// Order: in-memory cache → opencode's own read-only DB → (only then) the HTTP read, whose behaviour is unchanged. The DB is the synthetic
// V2 fixture, never the live one.

import test from "node:test";
import assert from "node:assert/strict";
import { createFolderOf } from "./sessionFolder.mjs";
import { createOutsideCheck, CHECK_UNAVAILABLE } from "./outsideQuery.mjs";
import { createResearchEngine } from "../research.mjs";
import { _resetDbHandle, _setSqliteModuleOverride, lookupSessionDirectory } from "../opencodeDb.mjs";
import { createFixtureDb, sqliteAvailable, withFixtureDb } from "../fixtures/opencodeV2DbFixture.mjs";

const hasSqlite = await sqliteAvailable();
const FOLDER = "/home/dev/projects/kestrel-private-rewrite";

async function withFixture(seed, fn) {
  const fixture = await createFixtureDb(seed);
  try {
    return await withFixtureDb(fixture, fn);
  } finally {
    fixture.close();
  }
}
const seed = { sessions: [{ id: "ses_a", directory: FOLDER }] };
// opencode's session read that never answers: the busy-pool wait the journal showed
const hung = () => new Promise(() => {});
const never = (name) => () => {
  throw new Error(`${name} must not be called`);
};

function folderOfWith(over = {}) {
  const cache = new Map();
  const folderOf = createFolderOf({
    cached: (id) => cache.get(id) ?? null,
    remember: (id, dir) => cache.set(id, dir),
    fromDb: lookupSessionDirectory,
    readSession: hung,
    ...over,
  });
  return { folderOf, cache };
}

test("lookupSessionDirectory: found / missing / unavailable", { skip: !hasSqlite }, async () => {
  await withFixture(seed, async () => {
    assert.deepEqual(await lookupSessionDirectory("ses_a"), { state: "found", directory: FOLDER });
    assert.deepEqual(await lookupSessionDirectory("ses_nope"), { state: "missing" });
  });
  _setSqliteModuleOverride({ __importError: new Error("no sqlite") });
  try {
    _resetDbHandle();
    assert.deepEqual(await lookupSessionDirectory("ses_a"), { state: "unavailable" });
  } finally {
    _setSqliteModuleOverride(null);
    _resetDbHandle();
  }
});

test("the check answers from opencode's DB in well under 200 ms while opencode's session read hangs, and still refuses the session's folder", { skip: !hasSqlite }, async () => {
  await withFixture(seed, async () => {
    const { folderOf } = folderOfWith();
    const check = createOutsideCheck({ loadSecrets: async () => [], folderOf });
    const t0 = Date.now();
    const clean = await check.check({ sessionID: "ses_a", tool: "websearch", input: { query: "node sqlite readonly busy timeout" } });
    assert.ok(Date.now() - t0 < 200, `took ${Date.now() - t0} ms`);
    assert.deepEqual(clean, { ok: true });
    const leaked = await check.check({ sessionID: "ses_a", tool: "websearch", input: { query: `error in ${FOLDER} build` } });
    assert.equal(leaked.ok, false);
  });
});

test("the folder is remembered: the second check reads neither the DB nor opencode", { skip: !hasSqlite }, async () => {
  await withFixture(seed, async () => {
    const { folderOf, cache } = folderOfWith();
    assert.equal(await folderOf("ses_a"), FOLDER);
    assert.equal(cache.get("ses_a"), FOLDER);
    const again = createFolderOf({ cached: (id) => cache.get(id) ?? null, remember: () => {}, fromDb: never("the DB"), readSession: never("opencode") });
    assert.equal(await again("ses_a"), FOLDER);
  });
});

test("research_fetch following a redirect: each hop is checked from the DB, the fetch completes, opencode is never asked", { skip: !hasSqlite }, async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const base = await mkdtemp(join(tmpdir(), "session-folder-test-"));
  const seen = [];
  const hop = async (req) => {
    seen.push(req.url);
    if (req.url === "https://example.com/go") {
      return { status: 302, headers: { location: "https://example.com/docs/pricing" }, body: Buffer.alloc(0), bytes: 0 };
    }
    const body = Buffer.from("<html><head><title>P</title></head><body>pricing page</body></html>");
    return { status: 200, headers: { "content-type": "text/html" }, body, bytes: body.length };
  };
  try {
    await withFixture({ sessions: [{ id: "ses_child", directory: FOLDER }] }, async () => {
      const { folderOf } = folderOfWith({ readSession: never("opencode") });
      const engine = createResearchEngine({
        bind: async (b) => ({ childSessionID: b.sessionID, architect: true }),
        root: join(base, "research"),
        agentHome: join(base, "home"),
        home: join(base, "h"),
        pathEnv: join(base, "bin"),
        toolsRoot: join(base, "tools", "skills"),
        sourceList: async () => [],
        loadSecretsStrict: async () => [],
        log: { warn: () => {} },
        hop,
        folderOf,
      });
      const r = await engine.fetch({ sessionID: "ses_child", messageID: "m1", callID: "c1", url: "https://example.com/go" });
      assert.equal(r.ok, true, r.error);
    });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a session row missing from the DB falls through to opencode, and what opencode finds is remembered", async () => {
  _setSqliteModuleOverride({ __importError: new Error("no sqlite") });
  try {
    _resetDbHandle();
    const { folderOf, cache } = folderOfWith({ readSession: async () => ({ state: "found", session: { directory: FOLDER } }) });
    assert.equal(await folderOf("ses_a"), FOLDER, "no DB on the box: the HTTP read answers, as before");
    assert.equal(cache.get("ses_a"), FOLDER);
  } finally {
    _setSqliteModuleOverride(null);
    _resetDbHandle();
  }
});

test("DB row absent: opencode answers → its folder; opencode 404 → no folder; opencode unknown → the check is unavailable", { skip: !hasSqlite }, async () => {
  await withFixture({ sessions: [] }, async () => {
    const found = folderOfWith({ readSession: async () => ({ state: "found", session: { directory: FOLDER } }) });
    assert.equal(await found.folderOf("ses_x"), FOLDER);
    const missing = folderOfWith({ readSession: async () => ({ state: "missing" }) });
    assert.equal(await missing.folderOf("ses_x"), null);
    const unknown = folderOfWith({ readSession: async () => ({ state: "unknown" }) });
    await assert.rejects(unknown.folderOf("ses_x"), /session unreadable/);
    const check = createOutsideCheck({ loadSecrets: async () => [], folderOf: unknown.folderOf });
    assert.deepEqual(await check.check({ sessionID: "ses_x", tool: "websearch", input: { query: "clean query" } }), { ok: false, error: CHECK_UNAVAILABLE });
  });
});

test("no session id → no folder, nothing read", async () => {
  const { folderOf } = folderOfWith({ fromDb: never("the DB"), readSession: never("opencode") });
  assert.equal(await folderOf(""), null);
  assert.equal(await folderOf(undefined), null);
});
