import { test } from "node:test";
import assert from "node:assert/strict";
import { createExaKeySync, EXA_SECRET_KEY, EXA_INTEGRATION_ID, wireExaKeySync } from "./exaKeySync.mjs";

const KEY = "exa-FAKE-key-do-not-log-0123456789";

const shared = (value, key = EXA_SECRET_KEY) => ({ id: "s1", key, value, scope: "shared" });

// A harness: a mutable secrets list, a fake OpenCode credential for `exa`, and every call recorded.
function harness({ secrets = [], stored = "", setResult = { ok: true }, removeResult = { ok: true }, loadThrows = null } = {}) {
  const h = {
    secrets,
    stored,
    calls: [],
    warns: [],
  };
  h.sync = createExaKeySync({
    loadSecrets: () => {
      if (loadThrows) throw loadThrows;
      return h.secrets;
    },
    readKey: async (id) => {
      h.calls.push(["read", id]);
      return h.stored;
    },
    setKey: async (id, key) => {
      h.calls.push(["set", id, key]);
      if (setResult.ok) h.stored = key;
      return setResult;
    },
    removeAuth: async (id) => {
      h.calls.push(["remove", id]);
      if (removeResult.ok) h.stored = "";
      return removeResult;
    },
    warn: (m) => h.warns.push(m),
  });
  return h;
}

const writes = (h) => h.calls.filter((c) => c[0] === "set" || c[0] === "remove");

test("a shared EXA_API_KEY secret is stored once as OpenCode's exa key", async () => {
  const h = harness({ secrets: [shared(KEY)] });
  await h.sync.sync();
  assert.deepEqual(writes(h), [["set", EXA_INTEGRATION_ID, KEY]]);
  assert.equal(EXA_INTEGRATION_ID, "exa");
});

test("no secret: OpenCode is not called at all (a box without a key behaves as before)", async () => {
  const h = harness({ secrets: [shared("x", "OTHER_KEY")] });
  await h.sync.sync();
  await h.sync.sync();
  assert.deepEqual(h.calls, []);
});

test("an empty value or a non-shared EXA_API_KEY is not a key for the box", async () => {
  const h = harness({
    secrets: [
      shared(""),
      { id: "a", key: EXA_SECRET_KEY, value: KEY, scope: "session", sessionID: "ses_1" },
      { id: "b", key: EXA_SECRET_KEY, value: KEY, scope: "project", project: "p" },
    ],
  });
  await h.sync.sync();
  assert.deepEqual(h.calls, []);
});

test("idempotent: OpenCode already holds this key (e.g. at the next boot) → no second write", async () => {
  const h = harness({ secrets: [shared(KEY)], stored: KEY });
  await h.sync.sync();
  await h.sync.sync();
  assert.deepEqual(writes(h), []);
});

test("a changed secret replaces the stored key", async () => {
  const h = harness({ secrets: [shared(KEY)] });
  await h.sync.sync();
  h.secrets = [shared("exa-NEW")];
  await h.sync.sync();
  assert.deepEqual(writes(h), [
    ["set", "exa", KEY],
    ["set", "exa", "exa-NEW"],
  ]);
});

test("a removed secret disconnects the exa credential, once", async () => {
  const h = harness({ secrets: [shared(KEY)] });
  await h.sync.sync();
  h.secrets = [];
  await h.sync.sync();
  await h.sync.sync();
  assert.deepEqual(writes(h), [
    ["set", "exa", KEY],
    ["remove", "exa"],
  ]);
});

test("after a boot that found the key already stored, removing the secret still disconnects it", async () => {
  const h = harness({ secrets: [shared(KEY)], stored: KEY });
  await h.sync.sync();
  h.secrets = [];
  await h.sync.sync();
  assert.deepEqual(writes(h), [["remove", "exa"]]);
});

test("OpenCode refusing the key: one warning naming the step, never the key; retried on the next sync", async () => {
  const h = harness({ secrets: [shared(KEY)], setResult: { ok: false, error: "unreachable", detail: `connect ECONNREFUSED ${KEY}` } });
  const r = await h.sync.sync();
  assert.equal(r.ok, false);
  assert.equal(h.warns.length, 1);
  assert.match(h.warns[0], /exa/i);
  assert.match(h.warns[0], /unreachable/);
  assert.ok(!h.warns.join("\n").includes(KEY), "the key must not reach a log line");
  await h.sync.sync();
  assert.equal(writes(h).length, 2, "a failed write is attempted again on the next sync");
});

test("a failed disconnect is reported and retried on the next sync", async () => {
  const h = harness({ secrets: [shared(KEY)], removeResult: { ok: false, error: "bad_response" } });
  await h.sync.sync();
  h.secrets = [];
  const r = await h.sync.sync();
  assert.equal(r.ok, false);
  assert.equal(h.warns.length, 1);
  await h.sync.sync();
  assert.equal(writes(h).filter((c) => c[0] === "remove").length, 2);
});

test("an unreadable secrets store is one warning, not a crash and not a disconnect", async () => {
  const h = harness();
  const bad = createExaKeySync({
    loadSecrets: () => {
      throw new Error(`EACCES ${KEY}`);
    },
    readKey: async () => "",
    setKey: async () => ({ ok: true }),
    removeAuth: async () => assert.fail("must not disconnect when the store can't be read"),
    warn: (m) => h.warns.push(m),
  });
  const r = await bad.sync();
  assert.equal(r.ok, false);
  assert.equal(h.warns.length, 1);
});

test("an unexpected throw from OpenCode's side is caught and warned about, never thrown", async () => {
  const warns = [];
  const s = createExaKeySync({
    loadSecrets: () => [shared(KEY)],
    readKey: async () => "",
    setKey: async () => {
      throw new Error(`boom ${KEY}`);
    },
    removeAuth: async () => ({ ok: true }),
    warn: (m) => warns.push(m),
  });
  assert.equal((await s.sync()).ok, false);
  assert.equal(warns.length, 1);
  assert.ok(!warns[0].includes(KEY));
});

test("concurrent syncs never overlap and the last secret wins", async () => {
  const h = harness({ secrets: [shared(KEY)] });
  let inFlight = 0;
  let maxInFlight = 0;
  const s = createExaKeySync({
    loadSecrets: () => h.secrets,
    readKey: async () => h.stored,
    setKey: async (id, key) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      h.stored = key;
      h.calls.push(["set", id, key]);
      inFlight--;
      return { ok: true };
    },
    removeAuth: async () => ({ ok: true }),
    warn: () => {},
  });
  const first = s.sync();
  h.secrets = [shared("exa-LAST")];
  const second = s.sync();
  await Promise.all([first, second]);
  assert.equal(maxInFlight, 1);
  assert.equal(h.stored, "exa-LAST");
});

test("wireExaKeySync: syncs on a secrets.updated event only, and once shortly after boot", async () => {
  const h = harness({ secrets: [shared(KEY)] });
  let listener;
  const timers = [];
  const stop = wireExaKeySync({
    sync: h.sync,
    subscribe: (fn) => {
      listener = fn;
      return () => {
        listener = null;
      };
    },
    setTimer: (fn, ms) => {
      timers.push(ms);
      fn();
      return { unref() {} };
    },
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(timers.length, 1);
  assert.equal(writes(h).length, 1, "the boot sync ran");

  h.secrets = [shared("exa-B")];
  listener({ kind: "status", payload: [] });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(writes(h).length, 1, "an unrelated event does nothing");

  listener({ kind: "secrets.updated", payload: { sessionID: null, project: null } });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(writes(h).at(-1), ["set", "exa", "exa-B"]);

  stop();
  assert.equal(listener, null);
});
