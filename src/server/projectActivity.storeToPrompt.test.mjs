// Store → prompt: what the writer is TOLD about the owner's messages, from the real prompt-origin store through the activity reader and the box's own
// timeline / prompt builders (review of #1796, round two). The claim "you started a new chat" needs positive evidence the box saw the chat begin; the
// oldest row that survives 90-day pruning, or a chat that predates recording, is a message into an existing chat — never a new one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPromptOrigins } from "./promptOrigins.mjs";
import { createProjectActivity } from "./projectActivity.mjs";
import { activityInputsOf, buildPrompt } from "./projectSummaries.mjs";
import { newSinceOf } from "./projectTimeline.mjs";

let hasSqlite = true;
try {
  await import("node:sqlite");
} catch {
  hasSqlite = false;
}

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const NOW = 1_800_000_000_000;
const SLUG = "site-aaaaaaaaaa";

/** A real store, a clock we move, and the timeline lines of the prompt the writer would get for the project. */
async function world(fn) {
  const dir = mkdtempSync(join(tmpdir(), "manta-s2p-"));
  let t = NOW - 120 * DAY;
  const store = createPromptOrigins({ path: join(dir, "state.sqlite"), now: () => t, warn: () => {} });
  const clock = { set: (v) => (t = v), advance: (ms) => (t += ms), now: () => t };
  const sessions = { ses_a: { title: "Passkey login", directory: "/repo/site" }, ses_b: { title: "Pricing page", directory: "/repo/site" } };
  const lines = async () => {
    const read = createProjectActivity({
      promptRows: (since) => store.activitySince(since),
      jobEvents: async () => ({}),
      routineRuns: async () => [],
      sessionInfo: (sid) => sessions[sid] ?? null,
      projectOfDirectory: async () => SLUG,
      now: () => NOW,
    });
    const activity = (await read(NOW - 14 * DAY))[SLUG] ?? { events: [], stamps: [] };
    const { timeline, rhythm } = activityInputsOf(activity, [], { now: NOW, agentName: (s) => s });
    const text = buildPrompt({ name: "Site", running: [], paused: [], decisions: [], timeline, rhythm, seen: null, seenState: "never", newSince: newSinceOf(timeline, 0), routines: [], followups: [], now: NOW }).text;
    return text.split("\n").filter((l) => /^\s+E\d+ ·/.test(l)).map((l) => l.trim());
  };
  try {
    await fn({ store, clock, lines });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a chat resumed after its history was pruned (91+ days): the owner's message is a message into an existing chat, while the work was running — never 'a new chat'", async (t) => {
  if (!hasSqlite) return t.skip("node:sqlite unavailable");
  await world(async ({ store, clock, lines }) => {
    store.record({ messageID: "m_begin", sessionID: "ses_a", origin: "user", fresh: true }); // 120 days ago
    clock.set(NOW - 20 * MIN);
    store.record({ messageID: "m_resume", sessionID: "ses_a", origin: "user", busy: true }); // the prune inside record() drops the 120-day-old row
    const out = await lines();
    assert.equal(out.length, 1, out.join("\n"));
    assert.match(out[0], /you wrote to “Passkey login” while it was working/);
    assert.doesNotMatch(out[0], /new chat/);
  });
});

test("a chat that began before the box recorded anything: its first recorded message is a message into an existing chat, and says whether the work was running", async (t) => {
  if (!hasSqlite) return t.skip("node:sqlite unavailable");
  await world(async ({ store, clock, lines }) => {
    clock.set(NOW - 30 * MIN);
    store.record({ messageID: "m_pre", sessionID: "ses_a", origin: "user", busy: false }); // no `fresh`: nothing saw this chat begin
    const out = await lines();
    assert.equal(out.length, 1);
    assert.match(out[0], /you wrote to “Passkey login” after it had finished/);
    assert.doesNotMatch(out[0], /new chat/);
  });
});

test("a genuine first message (the box saw the chat created) is 'you started a new chat'; the next message in it is a message into it", async (t) => {
  if (!hasSqlite) return t.skip("node:sqlite unavailable");
  await world(async ({ store, clock, lines }) => {
    clock.set(NOW - 40 * MIN);
    store.record({ messageID: "m1", sessionID: "ses_b", origin: "user", fresh: true });
    clock.set(NOW - 5 * MIN);
    store.record({ messageID: "m2", sessionID: "ses_b", origin: "user", busy: true });
    const out = await lines();
    assert.equal(out.length, 2, out.join("\n"));
    assert.match(out[0], /you wrote to “Pricing page” while it was working/);
    assert.match(out[1], /you started a new chat “Pricing page”/);
  });
});

test("messages an automation sent are never the owner's words and never 'a new chat': a scheduled prompt is a scheduled run, a job's is only a time, and a fresh flag on them is ignored", async (t) => {
  if (!hasSqlite) return t.skip("node:sqlite unavailable");
  await world(async ({ store, clock, lines }) => {
    clock.set(NOW - 50 * MIN);
    store.record({ messageID: "ms", sessionID: "ses_a", origin: "schedule", fresh: true });
    clock.set(NOW - 40 * MIN);
    store.record({ messageID: "mj", sessionID: "ses_b", origin: "job", fresh: true });
    clock.set(NOW - 30 * MIN);
    store.record({ messageID: "mw", sessionID: "ses_b", origin: "webhook" });
    const out = await lines();
    assert.equal(out.length, 1, out.join("\n"));
    assert.match(out[0], /a scheduled task ran in the chat “Passkey login”/);
    assert.ok(out.every((l) => !/new chat|you wrote/.test(l)));
  });
});
