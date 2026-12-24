// The shared Needs-you read is what Home waits for, so it runs in the people's lane to opencode under its own limit, whoever starts
// it (#358). After a restart the notification sweep starts it first: without this it queues in the main pool behind every sweep, and Home
// joins that slow read. The wiring is taken from index.mjs's own source (booting the whole server in a test is not practical); the memo,
// the pools and the opencode client are the real ones, against a local server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import * as oc from "../opencode.mjs";
import { runAsOcSource, DEFAULT_POLLER_CAP } from "../ocSource.mjs";
import { createReadMemos, inPeopleLane } from "./needsMemo.mjs";

const index = readFileSync(new URL("../index.mjs", import.meta.url), "utf-8");
const wiring = /\n(const needsYouMemo = .*)\n/.exec(index);

/** index.mjs's shared Needs-you read, over `agentsEngine`. */
function sharedRead(agentsEngine) {
  assert.ok(wiring, "index.mjs no longer has the shared Needs-you read");
  return new Function("agentReads", "agentsEngine", "inPeopleLane", `${wiring[1]}\nreturn needsYouMemo;`)(createReadMemos(), agentsEngine, inPeopleLane);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const settles = (p, ms = 1000) => Promise.race([p.then(() => "answered", (e) => `failed: ${e.message}`), sleep(ms).then(() => "waiting")]);

/** A local opencode. `/hold/…` is never answered until `release()`; with `holdAll`, nothing is. */
async function fakeOpencode(t, { holdAll = false } = {}) {
  const held = [];
  const arrived = [];
  let open = false;
  const answer = (res) => { res.setHeader("content-type", "application/json"); res.end('{"data":[]}'); };
  const server = createServer((req, res) => {
    const filler = req.url.startsWith("/hold");
    if (!filler) arrived.push(req.url);
    if (!open && (filler || holdAll)) held.push(res);
    else answer(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  oc._setApiBase(base);
  const release = () => { open = true; held.splice(0).forEach(answer); };
  t.after(async () => {
    release();
    oc._setApiBase(null);
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });
  return { base, arrived, release };
}

test("Home joins the read the notification sweep started, and it answers while the main pool is full", async (t) => {
  const srv = await fakeOpencode(t);
  const fillers = Array.from({ length: oc._getOcAgent().maxSockets + 4 }, (_, i) => oc._pooledOcRequest(`${srv.base}/hold/${i}`).then((r) => r.text()));
  await sleep(100);
  assert.equal(oc.mainPoolQueued(), 4, "the main pool is full, with a queue");

  let reads = 0;
  const needs = sharedRead({ needsYou: async () => { reads += 1; await oc.listPermissions(); return { count: 0 }; } });
  const sweep = runAsOcSource("decision-pings", () => needs.get(), { cap: DEFAULT_POLLER_CAP });
  const home = runAsOcSource("rpc:work:home", () => needs.get());

  assert.equal(await settles(Promise.all([sweep, home])), "answered");
  assert.equal(reads, 1, "one shared read");
  srv.release();
  await Promise.all(fillers);
});

test("the read holds at most 4 requests, so a person's clicks keep the rest of the lane", async (t) => {
  const srv = await fakeOpencode(t, { holdAll: true });
  const needs = sharedRead({ needsYou: () => Promise.all(Array.from({ length: 12 }, () => oc.listPermissions())) });
  const read = needs.get();
  await sleep(150);

  assert.equal(srv.arrived.length, 4, "4 requests reached opencode, the others wait their turn");
  assert.deepEqual(oc.ocPoolStats().interactive, { queued: 0, busy: 4, max: 8 });
  assert.equal(oc.ocPoolStats().main.busy, 0);

  srv.release();
  assert.equal(await settles(read), "answered");
  assert.equal(srv.arrived.length, 12);
});
