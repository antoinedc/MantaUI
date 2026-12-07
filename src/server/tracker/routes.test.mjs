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
  const { out, run } = make({ file: async () => { throw new RequestError("FILE_CAP", "already filed 3 items", 429); }, read: async () => { throw new Error("disk is full: /secret/path"); } }, async () => bound);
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
