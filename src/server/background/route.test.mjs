import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import { createBackgroundRoute } from "./route.mjs";
import { harness, delivery, settle } from "./fakes.mjs";

const here = dirname(fileURLToPath(import.meta.url));

function routeFor(h) {
  const sent = [];
  const handle = createBackgroundRoute({
    engine: h.engine,
    readJsonBody: async (req) => {
      if (req.bad) throw new SyntaxError("bad json");
      return req.body;
    },
    respondJson: (res, status, body) => sent.push({ status, body }),
    warn: () => {},
  });
  const call = async (method, pathname, body, over = {}) => {
    sent.length = 0;
    const handled = await handle({ method, body, ...over }, {}, { pathname });
    return { handled, ...(sent[0] ?? {}) };
  };
  return { call, sent };
}

test("the route ignores paths that are not its own", async () => {
  const h = harness();
  try {
    const r = routeFor(h);
    assert.equal((await r.call("POST", "/api/routines/report", {})).handled, false);
  } finally {
    h.cleanup();
  }
});

test("a tool call from a session that is not a running triage session is refused (a chat, a made-up id, none at all)", async () => {
  const h = harness();
  try {
    const r = routeFor(h);
    for (const sessionID of ["ses_chat", "ses_forged", "", undefined]) {
      const out = await r.call("POST", "/api/background/tell", { sessionID, text: "Hi founder" });
      assert.equal(out.status, 400, String(sessionID));
      assert.match(out.body.error, /only works inside a background check-in/);
    }
    assert.equal(h.calls.synthetic.length, 0);
  } finally {
    h.cleanup();
  }
});

test("a triage session can decide only for ITS queue item: another run's session id is a forged one", async () => {
  let other;
  const sessions = [];
  const h = harness({
    script: async ({ sessionId, engine, end }) => {
      sessions.push(sessionId);
      if (sessions.length === 1) {
        // while the first run is open, a call naming a session that isn't running is refused
        other = await engine.decide("quiet", "ses_not_running", {});
      }
      await engine.decide("quiet", sessionId, {});
      end(sessionId);
    },
  });
  try {
    await h.engine.route(delivery());
    await settle(h);
    assert.equal(other.ok, false);
    assert.equal(h.store.countItems(), 1);
  } finally {
    h.cleanup();
  }
});

test("after its run ended the session can't decide any more (the queue row is done)", async () => {
  let sid;
  const h = harness({
    script: async ({ sessionId, engine, end }) => {
      sid = sessionId;
      await engine.decide("quiet", sessionId, {});
      end(sessionId);
    },
  });
  try {
    await h.engine.route(delivery());
    await settle(h);
    const out = await h.engine.decide("tell", sid, { text: "late" });
    assert.equal(out.ok, false);
    assert.equal(h.calls.synthetic.length, 0);
  } finally {
    h.cleanup();
  }
});

test("HTTP shape: 200 with the tool's text on success, 400 with a plain sentence on a refusal, 404 unknown op, 405 non-POST, 400 bad JSON", async () => {
  let live;
  const h = harness({
    script: async ({ sessionId }) => {
      live = sessionId;
    },
  });
  try {
    const r = routeFor(h);
    await h.engine.route(delivery());
    for (let i = 0; i < 10; i++) await new Promise((res) => setImmediate(res));
    const ok = await r.call("POST", "/api/background/quiet", { sessionID: live, summary: "nothing", messageID: "m", callID: "c" });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.ok, true);
    const again = await r.call("POST", "/api/background/quiet", { sessionID: live, summary: "again" });
    assert.equal(again.status, 400);
    assert.match(again.body.error, /Already decided for this message|only works inside/);
    assert.equal((await r.call("POST", "/api/background/frobnicate", {})).status, 404);
    assert.equal((await r.call("GET", "/api/background/quiet")).status, 405);
    assert.equal((await r.call("POST", "/api/background/quiet", null, { bad: true })).status, 400);
    h.clock.advance(21_000); // the run, decided, gets its short grace to end by itself, then is stopped
    await settle(h);
  } finally {
    h.cleanup();
  }
});

test("quiet means invisible: no channel, hint or part exposes a background item (the rpc table and the engine's reads)", async () => {
  const rpc = readFileSync(join(here, "..", "rpc.mjs"), "utf8");
  const storeSrc = readFileSync(join(here, "store.mjs"), "utf8");
  // every store method that returns item rows
  const readers = ["readItemsForBox", "countItems", "hasItem"];
  for (const name of readers) assert.ok(storeSrc.includes(`${name}(`), `${name} exists in the store`);
  for (const name of readers) assert.equal(rpc.includes(name), false, `rpc.mjs must not call ${name}`);
  assert.equal(/background_item|backgroundStore|openAskHolds/.test(rpc), false, "rpc.mjs never touches the item table");
  // the only background channel of this phase
  const channels = [...rpc.matchAll(/"(background:[a-z-]+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(channels, ["background:live-cards", "background:status"]);
  // and nothing else in the background folder returns items to a caller outside it
  const files = readdirSync(here).filter((f) => f.endsWith(".mjs") && !f.endsWith(".test.mjs") && f !== "fakes.mjs");
  for (const f of files) {
    if (f === "store.mjs") continue;
    assert.equal(/readItemsForBox/.test(readFileSync(join(here, f), "utf8")), false, `${f} reads items`);
  }
  // a rendered engine read never carries a summary
  const h = harness({ script: async ({ sessionId, engine, end }) => (await engine.decide("quiet", sessionId, { summary: "secret finding" }), end(sessionId)) });
  try {
    await h.engine.route(delivery());
    await settle(h);
    const wire = JSON.stringify(await h.engine.liveCards({ sessionId: "ses_chat" }));
    assert.equal(wire.includes("secret finding"), false);
    assert.equal(h.calls.hints.some((e) => JSON.stringify(e).includes("secret finding")), false);
  } finally {
    h.cleanup();
  }
});
