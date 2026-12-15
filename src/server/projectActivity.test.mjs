// What happened in each project, from the box's own records (docs/superpowers/specs/2026-11-30-project-summary-relevance.md §5.1, §5.2).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createProjectActivity } from "./projectActivity.mjs";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const row = (over = {}) => ({ messageID: "m", sessionID: "ses_a", origin: "user", at: NOW - MIN, busy: null, first: false, ...over });

function make(over = {}) {
  const calls = { rows: [], jobs: [], runs: [], dirs: [] };
  const sessions = { ses_a: { title: "Passkey login", directory: "/repo/site" }, ses_b: { title: "Pricing page", directory: "/repo/site" }, ses_c: { title: "Capo audio", directory: "/repo/other" }, ses_x: { title: "Unmapped", directory: "/nowhere" } };
  const read = createProjectActivity({
    promptRows: (since) => (calls.rows.push(since), { rows: over.rows ?? [], stamps: over.stamps ?? [] }),
    jobEvents: async (since) => (calls.jobs.push(since), over.jobs ?? {}),
    routineRuns: async (since) => (calls.runs.push(since), over.runs ?? []),
    sessionInfo: (sid) => (over.sessions ?? sessions)[sid] ?? null,
    projectOfDirectory: async (dir) => (calls.dirs.push(dir), { "/repo/site": "site-aaaaaaaaaa", "/repo/other": "other-bbbbbbbbbb" }[dir] ?? null),
    now: () => NOW,
  });
  return { read, calls };
}

test("the owner's first message in a session is 'session started', a later one a steer with whether the session was running; titles and ids, never text", async () => {
  const { read } = make({
    rows: [
      row({ messageID: "m3", at: NOW - 5 * MIN, busy: true }),
      row({ messageID: "m2", at: NOW - 30 * MIN, busy: false }),
      row({ messageID: "m1", at: NOW - 40 * MIN, first: true, sessionID: "ses_a" }),
      row({ messageID: "mb", sessionID: "ses_b", at: NOW - 20 * MIN, first: true }),
    ],
  });
  const out = await read(NOW - 14 * DAY);
  const events = out["site-aaaaaaaaaa"].events;
  const by = (id) => events.find((e) => e.messageId === id);
  assert.deepEqual(by("m1"), { kind: "session-started", at: NOW - 40 * MIN, by: "you", title: "Passkey login", sessionId: "ses_a", messageId: "m1" });
  assert.deepEqual(by("m2"), { kind: "steer", at: NOW - 30 * MIN, by: "you", title: "Passkey login", sessionId: "ses_a", messageId: "m2", whileWorking: false });
  assert.equal(by("m3").whileWorking, true);
  assert.equal(by("mb").kind, "session-started");
});

test("a message into a session whose first prompt was an agent's is a steer, not a new chat; an unknown running state is null", async () => {
  const { read } = make({ rows: [row({ messageID: "mu", busy: null }), row({ messageID: "mj", origin: "job", at: NOW - 60 * MIN, first: true })] });
  const events = (await read(0))["site-aaaaaaaaaa"].events;
  assert.deepEqual(events.map((e) => [e.messageId, e.kind, e.whileWorking]), [["mu", "steer", null]]);
});

test("a scheduled prompt is a 'scheduled run' of its chat; every other origin is only a time for the rhythm", async () => {
  const { read } = make({
    rows: [row({ messageID: "ms", origin: "schedule", sessionID: "ses_c", at: NOW - 3 * MIN }), row({ messageID: "mr", origin: "routine", sessionID: "ses_c", at: NOW - 2 * MIN }), row({ messageID: "mj", origin: "job", sessionID: "ses_c", at: NOW - 4 * MIN }), row({ messageID: "mp", origin: "peer", sessionID: "ses_c", at: NOW - 5 * MIN })],
  });
  const one = (await read(0))["other-bbbbbbbbbb"];
  assert.deepEqual(one.events, [{ kind: "scheduled-run", at: NOW - 3 * MIN, by: "schedule", title: "Capo audio", sessionId: "ses_c", messageId: "ms" }]);
  assert.deepEqual([...one.stamps].sort(), [NOW - 5 * MIN, NOW - 4 * MIN, NOW - 3 * MIN, NOW - 2 * MIN]);
});

test("a session with no known folder, or in no project, is dropped — never guessed", async () => {
  const { read } = make({ rows: [row({ sessionID: "ses_zzz" }), row({ messageID: "mx", sessionID: "ses_x" })] });
  assert.deepEqual(await read(0), {});
  const { read: noInfo } = make({ rows: [row()], sessions: { ses_a: { title: "T", directory: "" } } });
  assert.deepEqual(await noInfo(0), {});
});

test("a session with no title says 'a chat'", async () => {
  const { read } = make({ rows: [row({ first: true })], sessions: { ses_a: { title: "", directory: "/repo/site" } } });
  assert.equal((await read(0))["site-aaaaaaaaaa"].events[0].title, "a chat");
});

test("the task events and the routine runs of each project are merged in; a routine run is one event at its end (or start while running) with its outcome", async () => {
  const { read, calls } = make({
    jobs: { "site-aaaaaaaaaa": [{ kind: "task-started", at: NOW - 2 * DAY, by: "you", title: "T", agentSlug: "dev", jobId: "j1" }] },
    runs: [
      { id: "r1", routineId: "rt", name: "Ronda pulse", directory: "/repo/site", startedAt: NOW - 2 * MIN, endedAt: null, status: "running" },
      { id: "r2", routineId: "rt", name: "Ronda pulse", directory: "/repo/site", startedAt: NOW - DAY - 10 * MIN, endedAt: NOW - DAY, status: "done" },
      { id: "r3", routineId: "rt2", name: "Elsewhere", directory: "/nowhere", startedAt: NOW - MIN, endedAt: null, status: "running" },
    ],
  });
  const out = await read(NOW - 14 * DAY);
  const events = out["site-aaaaaaaaaa"].events;
  assert.deepEqual(events.filter((e) => e.kind === "routine-run").map((e) => [e.title, e.at, e.outcome, e.by]), [["Ronda pulse", NOW - 2 * MIN, "running", "routine"], ["Ronda pulse", NOW - DAY, "done", "routine"]]);
  assert.equal(events.filter((e) => e.kind === "task-started").length, 1);
  assert.deepEqual([calls.jobs[0], calls.runs[0], calls.rows[0]], [NOW - 14 * DAY, NOW - 14 * DAY, NOW - 14 * DAY]);
});

test("a failing source is skipped: the others still answer", async () => {
  const read = createProjectActivity({
    promptRows: () => { throw new Error("db"); },
    jobEvents: async () => ({ "site-aaaaaaaaaa": [{ kind: "task-ended", at: NOW - MIN, title: "T", outcome: "done", jobId: "j" }] }),
    routineRuns: async () => { throw new Error("routines"); },
    sessionInfo: () => null,
    projectOfDirectory: async () => null,
    now: () => NOW,
    log: () => {},
  });
  const out = await read(0);
  assert.equal(out["site-aaaaaaaaaa"].events.length, 1);
});

test("each distinct folder is looked up once per read", async () => {
  const { read, calls } = make({ rows: [row({ messageID: "a" }), row({ messageID: "b" }), row({ messageID: "c", sessionID: "ses_b" })] });
  await read(0);
  assert.deepEqual(calls.dirs, ["/repo/site"]);
});

import { buildSessionLookup } from "./projectActivity.mjs";

test("buildSessionLookup: a session's title from the sidebar tree (nested sessions too) and its folder from the box's own cache, else from its window", () => {
  const projects = [
    {
      tmuxSession: "ws",
      windows: [
        { index: 1, name: "Capo audio", opencodeSessionId: "ses_w", paneCurrentPath: "/repo/site" },
        { index: 2, name: "Other", opencodeSessionId: "ses_w2", paneCurrentPath: "/repo/other" },
      ],
      tree: [{ sessionId: "ses_w", title: "Capo audio", children: [{ sessionId: "ses_child", title: "Audio check", children: [{ sessionId: "ses_deep", title: "", children: [] }] }] }, { sessionId: null, title: "terminal", children: [] }],
    },
  ];
  const lookup = buildSessionLookup(projects, (sid) => ({ ses_child: "/repo/site-worktree" })[sid] ?? "");
  assert.deepEqual(lookup("ses_w"), { title: "Capo audio", directory: "/repo/site" }, "the window's folder when the cache has none");
  assert.deepEqual(lookup("ses_child"), { title: "Audio check", directory: "/repo/site-worktree" }, "the cache wins");
  assert.deepEqual(lookup("ses_deep"), { title: "", directory: "" });
  assert.equal(lookup("ses_unknown"), null);
  assert.deepEqual(buildSessionLookup(null, () => "")("x"), null);
  // a session not in the tree but with a folder in the cache is still placeable
  assert.deepEqual(buildSessionLookup([], (sid) => (sid === "ses_q" ? "/repo/site" : ""))("ses_q"), { title: "", directory: "/repo/site" });
});

// ---- review fix #4: stamps arrive with their own sessions; each project is capped on its own ----
import { PROJECT_EVENT_CAP, PROJECT_STAMP_CAP } from "./projectActivity.mjs";

test("#4 stamps (other origins' times) are placed on projects through their session; one with no known folder is dropped", async () => {
  const { read } = make({
    rows: [],
    stamps: [{ sessionID: "ses_a", at: NOW - 5 * MIN }, { sessionID: "ses_c", at: NOW - 4 * MIN }, { sessionID: "ses_x", at: NOW - 3 * MIN }, { sessionID: "ses_nobody", at: NOW - 2 * MIN }],
  });
  const out = await read(0);
  assert.deepEqual(out["site-aaaaaaaaaa"], { events: [], stamps: [NOW - 5 * MIN] });
  assert.deepEqual(out["other-bbbbbbbbbb"], { events: [], stamps: [NOW - 4 * MIN] });
  assert.equal(Object.keys(out).length, 2);
});

test("#4 a busy project is capped on its own (the newest events and stamps kept) and a quiet project's older ones are all still there", async () => {
  assert.ok(PROJECT_EVENT_CAP >= 100 && PROJECT_STAMP_CAP >= 1000);
  const busyStamps = Array.from({ length: PROJECT_STAMP_CAP + 1000 }, (_, i) => ({ sessionID: "ses_a", at: NOW - (i + 1) * MIN }));
  const busyRows = Array.from({ length: PROJECT_EVENT_CAP + 50 }, (_, i) => row({ messageID: `u${i}`, sessionID: "ses_a", at: NOW - (i + 1) * MIN }));
  const quiet = { sessionID: "ses_c", at: NOW - 10 * DAY };
  const { read } = make({ rows: [...busyRows, row({ messageID: "q", sessionID: "ses_c", at: NOW - 10 * DAY, first: true })], stamps: [...busyStamps, quiet] });
  const out = await read(0);
  const busy = out["site-aaaaaaaaaa"];
  assert.equal(busy.events.length, PROJECT_EVENT_CAP);
  assert.equal(busy.stamps.length, PROJECT_STAMP_CAP);
  assert.equal(Math.max(...busy.stamps), NOW - MIN, "the newest are kept");
  assert.ok(busy.events.every((e) => e.at >= NOW - PROJECT_EVENT_CAP * MIN - MIN));
  const other = out["other-bbbbbbbbbb"];
  assert.deepEqual(other.events.map((e) => [e.kind, e.messageId]), [["session-started", "q"]]);
  assert.ok(other.stamps.includes(NOW - 10 * DAY), "the quiet project's older events survive");
});

test("only a prompt recorded with the `user` origin is ever the owner's: an unknown origin, a missing record's `unknown`, a webhook, a peer or a plugin is a time for the rhythm and nothing else", async () => {
  const { read } = make({
    rows: [
      row({ messageID: "mu", origin: "unknown", at: NOW - 5 * MIN, first: true }),
      row({ messageID: "mw", origin: "webhook", at: NOW - 6 * MIN }),
      row({ messageID: "mp", origin: "plugin", at: NOW - 7 * MIN }),
      row({ messageID: "me", origin: "peer", at: NOW - 8 * MIN }),
    ],
  });
  const one = (await read(0))["site-aaaaaaaaaa"];
  assert.deepEqual(one.events, [], "no owner event from any of them");
  assert.equal(one.stamps.length, 4, "they still count for the rhythm");
});

test("every distinct folder is placed on its project once, and all at once — never one await per row, session or run", async () => {
  let inFlight = 0;
  let peak = 0;
  const calls = [];
  const sessions = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`ses_${i}`, { title: `Chat ${i}`, directory: `/repo/p${i % 3}` }]));
  const read = createProjectActivity({
    promptRows: () => ({ rows: Array.from({ length: 6 }, (_, i) => row({ messageID: `m${i}`, sessionID: `ses_${i}`, at: NOW - (i + 1) * MIN, first: true })), stamps: [{ sessionID: "ses_0", at: NOW - 9 * MIN }] }),
    jobEvents: async () => ({}),
    routineRuns: async () => [{ id: "r1", name: "Nightly", directory: "/repo/p1", startedAt: NOW - 2 * MIN, endedAt: NOW - MIN, status: "done" }],
    sessionInfo: (sid) => sessions[sid] ?? null,
    projectOfDirectory: async (dir) => {
      calls.push(dir);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return `slug-${dir.slice(-2)}`;
    },
  });
  const out = await read(0);
  assert.deepEqual([...calls].sort(), ["/repo/p0", "/repo/p1", "/repo/p2"], "one lookup per distinct folder");
  assert.equal(peak, 3, "all three at once");
  assert.equal(out["slug-p1"].events.some((e) => e.kind === "routine-run"), true);
});
