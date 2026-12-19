import { test } from "node:test";
import assert from "node:assert/strict";
import { feedFixture, P, T, HOUR } from "./feedFixture.mjs";
import { buildFeedHandlers } from "./feedRpc.mjs";
import { WorkError } from "./feed.mjs";
import { dispatch } from "../rpc.mjs";

test("the three channels read the feed; each answers what the spec names", async () => {
  const w = feedFixture();
  try {
    const it = w.item({ number: 1, title: "One", state: "active" });
    w.run({ job: "j", item: it.id, startedAt: T - HOUR });
    const h = buildFeedHandlers(w.feed());
    assert.deepEqual(Object.keys(h).sort(), ["work:activity", "work:item", "work:project"]);
    const project = await dispatch(h, "work:project", [{ project: P }]);
    assert.deepEqual([project.project, project.now.map((r) => r.number), project.next], [P, [1], []]);
    assert.equal((await dispatch(h, "work:activity", [{ project: P }])).rows[0].kind, "run-started");
    assert.equal((await dispatch(h, "work:item", [{ item: "#1", project: P }])).header.pill, "running");
  } finally { w.close(); }
});

test("errors are class 1: a safe sentence and a status, with the detail only in the log; not wired answers 503", async () => {
  const warnings = [];
  const broken = { project: () => { throw new Error("SQLITE_CORRUPT at /home/dev/.manta/requests/state.sqlite"); }, item: () => { throw new WorkError("not_found", "Task not found", 404); } };
  const h = buildFeedHandlers(broken, { warn: (...a) => warnings.push(a.join(" ")) });
  await assert.rejects(h["work:project"]({}), (e) => e.rpcStatus === 503 && e.message === "Couldn't load this project's work. Try again" && !/SQLITE|\/home/.test(e.message));
  assert.match(warnings.join("\n"), /SQLITE_CORRUPT/);
  await assert.rejects(h["work:item"]({}), (e) => e.rpcStatus === 404 && e.code === "not_found");
  const off = buildFeedHandlers(null);
  for (const name of Object.keys(off)) await assert.rejects(off[name]({}), (e) => e.rpcStatus === 503);
});
