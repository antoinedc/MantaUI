import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTopicStore } from "../src/server/topics/store.mjs";
import { createTopicsLive } from "../src/server/topics/engine.mjs";
import { runGate, formatReport } from "./topic-waiting-gate.mjs";

const NOW = Date.UTC(2026, 11, 12, 12, 0, 0);
const HOUR = 3600_000;
const ended = (id, over) => ({ id, name: `s-${id}`, title: `Task ${id}`, status: "done", specialist: true, parentSessionID: "ses_chat", childSessionID: `c_${id}`, createdAt: NOW - 5 * HOUR, startedAt: NOW - 5 * HOUR, finishedAt: NOW - 2 * HOUR, endedBlocked: true, ...over });
const ASKS = { at: NOW, questions: [{ question: "Which one?" }] };

test("only the topic whose blocked task asked nothing stops waiting; one that asked stays, and stays unless marked Done", async () => {
  const dir = mkdtempSync(join(tmpdir(), "waiting-gate-"));
  const path = join(dir, "state.sqlite");
  const seed = createTopicStore({ path, now: () => NOW });
  try {
    const live = createTopicsLive({ store: seed, now: () => NOW, log: () => {}, handoff: { chainOf: (s) => [s], successorOf: () => null }, loadJobs: async () => [], publish: () => {} }).live;
    live.createThread({ project: "envie-e62e8dd2a3", key: "ses_chat", liveSessionId: "ses_chat", createdBy: "migration" });
    for (const [id, job] of [["t_quiet", "j_quiet"], ["t_asks", "j_asks"]]) {
      live.createTopic({ id, project: "envie-e62e8dd2a3", threadKey: "ses_chat", title: id, createdBy: "manta", at: NOW - 6 * HOUR });
      live.setRow({ sessionId: "ses_chat", messageId: `m_${id}`, topicId: id, reason: "manta", at: NOW - 6 * HOUR });
      live.linkJob(job, id, NOW - 5 * HOUR);
    }
    seed.close();
    const jobs = [ended("j_quiet", {}), ended("j_asks", { decision: ASKS })];
    const r = await runGate({ topicsDb: path, jobs, reviewed: [], now: NOW });
    assert.deepEqual(r.rows.map((x) => [x.id, x.before, x.after]).sort(), [["t_asks", "waiting", "waiting"], ["t_quiet", "waiting", "open"]]);
    assert.equal(r.rows.find((x) => x.id === "t_asks").lineAfter, '"Task j_asks" needs your decision: Which one?');
    assert.deepEqual(r.totals.changed, ["t_quiet"]);
    assert.match(formatReport(r, { when: "x" }), /t_quiet.*waiting \| open/);
    const done = await runGate({ topicsDb: path, jobs, reviewed: ["j_asks"], now: NOW });
    assert.deepEqual(done.totals.changed.sort(), ["t_asks", "t_quiet"], "marked Done in Needs you: it stops waiting too");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
