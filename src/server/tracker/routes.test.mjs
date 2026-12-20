import { test } from "node:test";
import assert from "node:assert/strict";
import { RequestError } from "../requests/errors.mjs";
import { createTrackerRoute } from "./routes.mjs";

function make(engine, bind) {
  const out = { status: null, body: null };
  const route = createTrackerRoute({ engine, bind, readJsonBody: async () => out.input, respondJson: (_res, status, body) => { out.status = status; out.body = body; }, warn: () => {} });
  return { out, run: (path, input, method = "POST") => { out.input = input; return route({ method }, {}, new URL(`http://x${path}`)); } };
}

test("the route passes the bound caller and the tool's own arguments (not the call ids) to the engine", async () => {
  const seen = [];
  const { out, run } = make({ file: async (caller, args) => { seen.push([caller, args]); return { ok: true }; } }, async () => ({ caller: { kind: "filer" } }));
  assert.equal(await run("/api/tracker/file", { title: "t", sessionID: "s", messageID: "m", callID: "c" }), true);
  assert.deepEqual(seen, [[{ kind: "filer" }, { title: "t" }]]);
  assert.equal(out.status, 200);
});

test("a call that is not bound is refused with its sentence; an engine refusal keeps its code and status; anything else is a plain 503", async () => {
  let bound = { refused: "Couldn't verify this call; try again" };
  const { out, run } = make({ file: async () => { throw new RequestError("FILE_CAP", "already got 30 new items", 429); }, read: async () => { throw new Error("disk is full: /secret/path"); } }, async () => bound);
  await run("/api/tracker/file", {});
  assert.deepEqual([out.status, out.body.code], [403, "NOT_ALLOWED"]);
  bound = { caller: {} };
  await run("/api/tracker/file", {});
  assert.deepEqual([out.status, out.body.code], [429, "FILE_CAP"]);
  await run("/api/tracker/read", {});
  assert.equal(out.status, 503);
  assert.doesNotMatch(out.body.error, /secret/);
});

test("other paths are not its own, and an unknown operation is a 404", async () => {
  const { out, run } = make({}, async () => ({}));
  assert.equal(await run("/api/other", {}), false);
  await run("/api/tracker/nope", {});
  assert.equal(out.status, 404);
});

test("the notes ask: GET only, answered from the host with the session id; a failure is a plain 503 that leaks nothing", async () => {
  const asked = [];
  const out = { status: null, body: null };
  let fail = false;
  const route = createTrackerRoute({ engine: {}, bind: async () => ({}), notes: async (id) => { asked.push(id); if (fail) throw new Error("disk is full: /secret/path"); return { text: `for ${id}` }; }, readJsonBody: async () => ({}), respondJson: (_r, status, body) => { out.status = status; out.body = body; }, warn: () => {} });
  const ask = (method) => route({ method }, {}, new URL("http://x/api/tracker/notes?sessionID=ses_1"));
  assert.equal(await ask("GET"), true);
  assert.deepEqual([out.status, out.body, asked], [200, { text: "for ses_1" }, ["ses_1"]]);
  await ask("POST");
  assert.equal(out.status, 405);
  fail = true;
  await ask("GET");
  assert.equal(out.status, 503);
  assert.doesNotMatch(JSON.stringify(out.body), /secret/);
  // a host with no notes wired says there are none
  const bare = createTrackerRoute({ engine: {}, bind: async () => ({}), readJsonBody: async () => ({}), respondJson: (_r, status, body) => { out.status = status; out.body = body; }, warn: () => {} });
  await bare({ method: "GET" }, {}, new URL("http://x/api/tracker/notes?sessionID=s"));
  assert.deepEqual([out.status, out.body], [200, { text: "" }]);
});

test("tracker_duty is one of the operations", async () => {
  const seen = [];
  const { out, run } = make({ duty: async (caller, args) => { seen.push([caller, args]); return { ok: true }; } }, async () => ({ caller: { kind: "you" } }));
  await run("/api/tracker/duty", { duty: "chase", agent: "a", sessionID: "s" });
  assert.deepEqual([out.status, seen], [200, [[{ kind: "you" }, { duty: "chase", agent: "a" }]]]);
});
