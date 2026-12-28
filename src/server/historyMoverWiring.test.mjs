// The protection facts of the conversation archive's mover (#93), built the way index.mjs builds them: its own object literal is run against
// the REAL topics engine, so a fact read from the wrong place fails here instead of skipping every pass on the box.
import { test } from "node:test";
import { strict as assert } from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { protectionSources, readProtected } from "./historyProtection.mjs";
import { createTopicStore } from "./topics/store.mjs";
import { createTopicsEngine } from "./topics/wiring.mjs";

const index = readFileSync(new URL("./index.mjs", import.meta.url), "utf8");

test("index.mjs's protection facts are all readable, the project chats from the real topics engine", async () => {
  const dir = mkdtempSync(join(tmpdir(), "history-mover-wiring-"));
  const topicsEngine = createTopicsEngine({ projects: () => [], options: { store: createTopicStore({ path: join(dir, "state.sqlite") }), log: () => {} } });
  try {
    topicsEngine.live.live.createThread({ project: "shop", key: "ses_project", liveSessionId: "ses_project", createdBy: "user" });
    const literal = /const historyProtection = (protectionSources\(\{[\s\S]*?\n\}\));/.exec(index)[1];
    const box = {
      protectionSources,
      tmux: { listChatSessionIds: async () => ["ses_window"] },
      oc: { listActiveSessionIds: async () => ["ses_running"] },
      promptDelivery: { queuedSessions: () => ["ses_queued"] },
      handoffEngine: { busySessions: () => ["ses_switching"] },
      taskQuestions: { owedSessions: async () => ["ses_waiting"] },
      loadDelegateJobsStrictShared: async () => [{ status: "running", childSessionID: "ses_task", parentSessionID: "ses_parent" }],
      topicsEngine,
      internalSessionIds: async () => new Set(["ses_internal"]),
    };
    const sources = new Function(...Object.keys(box), `return ${literal};`)(...Object.values(box));
    assert.deepEqual(
      [...(await readProtected(sources))].sort(),
      ["ses_internal", "ses_parent", "ses_project", "ses_queued", "ses_running", "ses_switching", "ses_task", "ses_waiting", "ses_window"],
    );
  } finally {
    topicsEngine.stop();
    topicsEngine.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
