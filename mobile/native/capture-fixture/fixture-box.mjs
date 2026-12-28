// manta capture-fixture box — a self-contained local stand-in for the box
// server, built ONLY to drive the native iOS app through the BET-627 overflow
// surface on the simulator so a deterministic screen store can be captured.
//
// It is capture infrastructure, not a product feature. It implements exactly
// the wire the native app speaks (S2 pairing claim + the `rpc/<channel>` JSON
// envelope + POST /api/upload) and returns fixture data: one project with one
// chat window, a small transcript, one scheduled job (so the overflow sheet's
// live-count badge is non-zero) and one secret (metadata only). Nothing here
// talks to tmux, opencode, the gateway or any real box.
//
// The app connects over the simulator's own loopback, so start it with
//   node mobile/native/capture-fixture/fixture-box.mjs
// it binds 127.0.0.1:8787 (same port the real box uses locally) and prints a
// fresh 6-digit pairing code on each start. Pair the app with that code and
// server URL http://127.0.0.1:8787, then the session list / chat / overflow
// sheet render from these fixtures.

import fs from "node:fs";
import http from "node:http";
import crypto from "node:crypto";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";

const PORT = Number(process.env.FIXTURE_PORT || 8787);
const HOST = "127.0.0.1";

// BET-630: how long the `opencode:messages` RPC sleeps before answering. The
// refetch capture needs the app's `refreshing` window (which drives the ambient
// composer-hairline sweep) to last long enough to be caught, so the capture
// runs set this to a few seconds. The mid-turn capture needs it fast so the
// chat opens promptly.
const MSGS_DELAY_MS = Number(process.env.FIXTURE_MSGS_DELAY_MS || 0);

// BET-1151 (C4 load-earlier): when set, the `opencode:messages` RPC honors the
// client's `limit` and returns only the most recent `limit` messages (the tail
// window), exactly as a real opencode box does. Because the total history is
// longer than the window, `hasEarlier` becomes true in the app and the
// "Load earlier messages" edge row is reachable at the pinned top; tapping it
// widens the window by `earlierMessageStep` and reveals more of the transcript.
//
// Default OFF so the gesture/scroll harness keeps the FULL tall transcript on
// screen (its C5 check needs all messages laid out to overflow the viewport).
// Turn it on for the C4 load-earlier capture only:
//   FIXTURE_EARLY_HISTORY=1 node mobile/native/capture-fixture/fixture-box.mjs
const EARLY_HISTORY = process.env.FIXTURE_EARLY_HISTORY === "1";

const SESSION_ID = "session-1";
const PROJECT = "Demo";
const CWD = `/Users/${process.env.USER || "demo"}/demo`;

// One-time pairing code, fresh per server start (mirrors the real box's
// short-lived single-use code). Overridable with FIXTURE_CODE so a capture
// run can pin a known code and type it deterministically.
const pairingCode = process.env.FIXTURE_CODE || String(Math.floor(100000 + Math.random() * 900000));
const BOX_ID = randomBytes(16).toString("hex");
const BOX_TOKEN = randomBytes(16).toString("hex");

const now = Math.floor(Date.now() / 1000);

const PROJECTS = [
  {
    tmuxSession: PROJECT,
    defaultCwd: CWD,
    attached: false,
    mantaOwned: true,
    windows: [
      {
        index: 0,
        name: "Chat",
        active: true,
        paneCurrentPath: CWD,
        opencodeSessionId: SESSION_ID,
      },
    ],
  },
];

// Gesture-fixture filler: the chat opens auto-scrolled to the tail, so the
// newest message is the LAST element of the array. To make the transcript tall
// enough to actually scroll (the BET-1104 "scrolls on the first swipe" check
// needs overflow), older filler messages are PREPENDED before the two anchor
// messages below. The anchors (m1/m2) stay at the tail so the chat opens with
// them on screen, exactly as the overflow capture harness expects.
function buildTallTranscript() {
  const filler = [];
  const FILLER_PAIRS = 22; // 44 messages -> many screens of long prose
  let id = 1000;
  for (let i = 0; i < FILLER_PAIRS; i++) {
    const uid = "f" + (id++);
    const aid = "f" + (id++);
    const pid = id;
    // A several-line paragraph so each assistant row owns real height and the
    // whole transcript overflows the viewport many times over.
    const prose = (
      "This is fixture paragraph " + i + ", part of the taller transcript the " +
      "gesture tests need so there is something to scroll. It is intentionally " +
      "a few sentences long so the row owns measurable height on screen. " +
      "Repeating the filler across the array gives the transcript enough " +
      "vertical extent that a single upward drag must begin scrolling " +
      "immediately, which is the point of the exercise. ".repeat(2)
    );
    filler.push(
      {
        info: { id: uid, sessionID: SESSION_ID, role: "user", time: { created: now - 1000000 } },
        parts: [{ type: "text", id: "p" + (pid - 1), messageID: uid, text: "Filler question " + i }],
      },
      {
        info: { id: aid, sessionID: SESSION_ID, role: "assistant", time: { created: now - 900000, completed: now - 899000 } },
        parts: [{ type: "text", id: "p" + pid, messageID: aid, text: prose }],
      }
    );
  }
  return filler;
}

const MESSAGES = [
  ...buildTallTranscript(),
  {
    info: {
      id: "m1",
      sessionID: SESSION_ID,
      role: "user",
      time: { created: now },
    },
    parts: [
      {
        type: "text",
        id: "p1",
        messageID: "m1",
        text: "Can this sheet show attach, a live scheduled-task count and secrets?",
      },
    ],
  },
  {
    info: {
      id: "m2",
      sessionID: SESSION_ID,
      role: "assistant",
      time: { created: now, completed: now + 2 },
    },
    parts: [
      {
        type: "text",
        id: "p2",
        messageID: "m2",
        text: "Yes — tap the ellipsis in the header. Scheduled tasks carries a live count, and secrets lists names without ever sending a value to the phone.",
      },
    ],
  },
];

const SCHEDULES = [
  {
    id: "sch-1",
    cron: "0 9 * * *",
    prompt: "Give a one-paragraph standup summary of this session.",
    recurring: true,
    label: "Morning standup",
    sessionID: SESSION_ID,
    directory: CWD,
    createdAt: now,
    lastFiredMinute: "9:00",
  },
];

const SECRETS = [
  {
    id: "sec-1",
    key: "GITHUB_TOKEN",
    scope: "session",
    sessionID: SESSION_ID,
    project: PROJECT,
    hint: "Used for gh pr",
    hasValue: true,
    createdAt: now,
    updatedAt: now,
  },
  {
    id: "sec-2",
    key: "DEPLOY_KEY",
    scope: "shared",
    hint: "Release signing",
    hasValue: true,
    createdAt: now,
    updatedAt: now,
  },
];

// Home (`work-reads-1`), driven by MantaHomeAnswersUITests. Off unless FIXTURE_WORK=1, so the older drivers
// still land on the session list. /__control: work-offline, work-online, work-fail, work-deliver, work-push.
const WORK = process.env.FIXTURE_WORK === "1";
const work = { offline: false, failing: false, answers: [] };
const QUESTIONS = ["Which login should we keep?", "Ship the export today?", "Rename the plan page?"].map((question, i) => ({
  id: `q${i + 1}`,
  project: "demo",
  agentName: "Dev",
  taskName: "Tidy the account pages",
  questions: [{
    question,
    options: [
      { label: `First choice ${i + 1} (Recommended)`, description: "The safe one." },
      { label: `Second choice ${i + 1}`, description: "The quick one." },
    ],
  }],
  state: "open",
  askedAt: Date.now() - (3 - i) * 3_600_000,
}));

function workRpc(channel, args) {
  const open = QUESTIONS.filter((q) => q.state === "open" && !q.delivering);
  const facts = { needs: open.length };
  switch (channel) {
    case "work:home":
      return {
        box: { needs: open.length, ready: 0, facts },
        projects: [{ slug: "demo", name: "Demo", status: open.length ? "needs-you" : "quiet", facts, strip: [] }],
      };
    case "work:project":
      return { project: "demo", facts, now: [] };
    case "work:looked":
      return { ok: true };
    case "agents:needs-you":
      return { questions: open };
    case "agents:open-chat":
    case "agents:open-project-chat":
      return { tmuxSession: PROJECT, windowIndex: 0 };
    case "artifacts:ready":
      return { rows: [] };
    case "agents:question-get": {
      const q = QUESTIONS.find((one) => one.id === args[0]?.id);
      // A delivery that fails: the box had taken the answer, gives up, and opens the question again.
      if (q?.delivering && work.failing) {
        delete q.delivering;
        q.error = "The task stopped before your answer arrived";
      }
      return { question: q ?? null };
    }
    case "agents:question-answer": {
      const q = QUESTIONS.find((one) => one.id === args[0]?.id);
      if (!q) return { ok: false, error: "No such question" };
      work.answers.push({ id: q.id, answers: args[0].answers });
      if (q.state === "answered") return q;
      delete q.error;
      if (work.failing) q.delivering = { at: Date.now() };
      else Object.assign(q, { state: "answered", answer: args[0].answers });
      return q;
    }
    default:
      return undefined;
  }
}

// A chat that is one conversation across handoffs (`handoff-thread-1`), driven by MantaHandoffThreadUITests. Off
// unless FIXTURE_HANDOFF=1. Three parts: A (deleted), B (more messages than the first window, so "Load earlier"
// is needed) and C (live). /__control: handoff (hand the live session off, as the box commits one), handoff-state.
// Event shapes and their order follow src/server/handoff/engine.mjs (start, runStart, commit).
// With FIXTURE_HANDOFF_RUN=1 the box also lists `handoff-run-1`: it answers the row and the pause in thread:get, and
// /__control handoff-row-{suggested,waiting,running,failed,none} puts each state at the end of the thread.
// With FIXTURE_HANDOFF_QUEUE=1 as well it lists `handoff-queue-1`: a prompt sent while the row is running is held,
// listed in the inbox, and delivered when the handoff ends (or, on failure, to the current session).
const HANDOFF = process.env.FIXTURE_HANDOFF === "1";
const HANDOFF_RUN = HANDOFF && process.env.FIXTURE_HANDOFF_RUN === "1";
const HANDOFF_QUEUE = HANDOFF_RUN && process.env.FIXTURE_HANDOFF_QUEUE === "1";
const DELETED_PART = "session-handoff-a";
const thread = { parts: [], messages: {}, marked: {}, records: [], running: null, row: null, prompts: [], seq: 0, held: [], rev: 0 };

const handingOff = () => HANDOFF_QUEUE && (thread.running !== null || thread.row?.state === "running");

function inboxSnapshot(sessionID) {
  const items = sessionID === liveSession()
    ? thread.held.map(({ messageId, text, createdAt, attachmentCount }) =>
        ({ id: messageId, text, delivery: "steer", createdAt, attachmentCount }))
    : [];
  return { epoch: "fixture", rev: thread.rev, items };
}

function sendInbox(sessionID) {
  thread.rev += 1;
  wsSend({ kind: "stream", sub: "inbox", sessionId: sessionID, payload: inboxSnapshot(sessionID) });
}

/** Deliver what was held, in order, to the session the conversation is now in. */
function releaseHeld() {
  if (!thread.held.length) return;
  const to = liveSession();
  for (const { text } of thread.held.splice(0)) {
    thread.prompts.push({ sessionId: to, text });
    threadMessage(to, "user", text);
  }
  sendInbox(to);
  startTurn(to);
  answerTurn(to, "Noted.", 500);
}

function threadMessage(sessionID, role, text) {
  const id = `msg_fixture_${String(++thread.seq).padStart(4, "0")}`;
  const at = Date.now();
  const message = {
    info: { id, sessionID, role, time: role === "user" ? { created: at } : { created: at, completed: at } },
    parts: [{ type: "text", id: `prt_${id}`, messageID: id, text }],
  };
  thread.messages[sessionID].push(message);
  return message;
}

function addPart(sessionID, handoffText) {
  thread.parts.push(sessionID);
  thread.messages[sessionID] = [];
  if (handoffText) thread.marked[sessionID] = threadMessage(sessionID, "user", handoffText).info.id;
  return thread.marked[sessionID];
}

function addExchange(sessionID, n) {
  const nn = String(n).padStart(2, "0");
  threadMessage(sessionID, "user", `Question ${nn}`);
  threadMessage(sessionID, "assistant", `Answer ${nn}.`);
}

if (HANDOFF) {
  thread.parts.push(DELETED_PART);
  addPart("session-handoff-b", "Handoff text of the second part.");
  for (let n = 1; n <= 25; n++) addExchange("session-handoff-b", n);
  addPart("session-handoff-c", "Handoff text of the third part.");
  for (let n = 26; n <= 27; n++) addExchange("session-handoff-c", n);
}

const liveSession = () => thread.parts.filter((id) => id !== thread.running?.successorId).at(-1);

function handoffEvent(record) {
  const { id, fromSessionId, successorId, state, how, disposition } = record;
  wsSend({ kind: "handoff", payload: { id, fromSessionId, state, successorId, how, disposition, canRewrite: false } });
}

function answerTurn(sessionID, text, delayMs) {
  setTimeout(() => {
    threadMessage(sessionID, "assistant", text);
    wsSend({ kind: "stream", sub: "turnComplete", sessionId: sessionID, payload: { complete: true, running: false } });
  }, delayMs);
}

function startTurn(sessionID) {
  wsSend({ kind: "stream", sub: "running", sessionId: sessionID, payload: { running: true, since: Date.now() } });
}

const ROW_RECORD_STATE = { suggested: "ready", waiting: "requested", running: "generating", failed: "failed" };

/** Put one state of the handoff row at the end of the thread ("none" takes it away). */
function handoffRow(state) {
  const id = "hof_fixture_row";
  const record = {
    id, fromSessionId: liveSession(), kind: "suggest", trigger: "user", state: ROW_RECORD_STATE[state] ?? "cancelled",
    text: "Carry on where the last part stopped.", createdAt: Date.now(), updatedAt: Date.now(),
    ...(state === "failed" ? { reason: "the model didn\u2019t answer." } : {}),
  };
  thread.records = [...thread.records.filter((r) => r.id !== id), record];
  thread.row = ROW_RECORD_STATE[state]
    ? { id, state, paused: state === "running", ...(record.reason ? { reason: record.reason } : {}) }
    : null;
  handoffEvent(record);
  if (!handingOff()) releaseHeld();
  return record;
}

function handOff() {
  if (thread.running) return;
  thread.row = null;
  const from = liveSession();
  const n = thread.records.length + 1;
  const successorId = `session-handoff-next-${n}`;
  const record = {
    id: `hof_fixture_${n}`, fromSessionId: from, kind: "suggest", trigger: "user", state: "starting",
    text: `Handoff text number ${n}: carry on where the last part stopped.`,
    createdAt: Date.now(), updatedAt: Date.now(), successorId, how: "clear", disposition: "send",
  };
  thread.records.push(record);
  thread.running = record;
  handoffEvent(record);
  record.messageId = addPart(successorId, record.text);
  startTurn(successorId);
  setTimeout(() => {
    thread.running = null;
    Object.assign(record, { state: "committed", updatedAt: Date.now() });
    handoffEvent(record);
    answerTurn(successorId, `Answer ${27 + n}: carrying on.`, 1000);
    releaseHeld();
  }, 1500);
}

function handoffList(sessionId) {
  const committed = thread.parts.filter((id) => id !== thread.running?.successorId);
  const at = committed.indexOf(sessionId);
  const predecessors = committed.slice(0, Math.max(at, 0)).reverse()
    .map((id) => (id === DELETED_PART ? { id, deleted: true } : { id, title: "Chat" }));
  const links = { branches: [] };
  if (at > 0) links.replaces = committed[at - 1];
  if (at >= 0 && at < committed.length - 1) links.replacedBy = committed[at + 1];
  return {
    records: thread.records
      .filter((r) => r.fromSessionId === sessionId || r.successorId === sessionId)
      .map((r) => ({ ...r, canRewrite: false }))
      .reverse(),
    links,
    chain: { predecessors },
    dismissed: false,
    mode: "suggest",
    modeIsDefault: true,
  };
}

function handoffRpc(channel, args) {
  switch (channel) {
    case "tmux:list":
      return PROJECTS.map((p) => ({
        ...p,
        windows: p.windows.map((w) => ({ ...w, opencodeSessionId: liveSession(), threadId: thread.parts[0] })),
      }));
    case "opencode:list-sessions":
      return [{ id: liveSession(), slug: "chat", title: "Chat", cost: 0, tokens: { input: 0, output: 0 }, time: { created: now, updated: now } }];
    case "thread:get":
      return {
        threadId: thread.parts[0],
        liveSessionId: liveSession(),
        parts: thread.parts.filter((id) => id !== thread.running?.successorId).map((sessionId) => ({ sessionId })),
        handoff: thread.running ? { id: thread.running.id, state: "running", paused: HANDOFF_RUN } : thread.row,
      };
    case "opencode:inbox":
      return inboxSnapshot(args[0]);
    case "handoff:create":
      // A press with `start` begins writing at once; without it the box only offers a suggestion.
      return { handoff: handoffRow(args[0]?.start ? "running" : "suggested") };
    case "handoff:start":
      handOff();
      return { handoff: thread.running };
    case "handoff:dismiss":
      return { handoff: handoffRow("none") };
    case "handoff:list":
      return handoffList(args[0]?.sessionId);
    case "opencode:messages": {
      const [sessionID, opts = {}] = args;
      // The words the app reads as "this session is gone".
      if (sessionID === DELETED_PART) return new Error("opencode listMessages 404: session not found");
      const all = thread.messages[sessionID] ?? [];
      const tail = opts.limit > 0 ? all.slice(-opts.limit) : all;
      return opts.view ? tail.map((m) => (m.info.id === thread.marked[sessionID] ? { ...m, view: { handoff: true } } : m)) : tail;
    }
    case "opencode:prompt": {
      const { sessionId, text, messageID, attachments } = args[0] ?? {};
      if (handingOff()) {
        thread.held.push({ messageId: messageID, text, createdAt: Date.now(), attachmentCount: attachments?.length ?? 0 });
        sendInbox(liveSession());
        return { held: true, messageId: messageID, deliveredTo: liveSession() };
      }
      thread.prompts.push({ sessionId, text });
      if (!thread.messages[sessionId]) return new Error(`opencode prompt 404: no session ${sessionId}`);
      threadMessage(sessionId, "user", text);
      startTurn(sessionId);
      answerTurn(sessionId, "Noted.", 500);
      return { deliveredTo: sessionId };
    }
    default:
      return undefined;
  }
}

function pushAlert() {
  const file = `/tmp/manta-fixture-push-${PORT}.json`;
  fs.writeFileSync(file, JSON.stringify({ aps: { alert: { title: "Fixture alert", body: QUESTIONS[2].questions[0].question }, badge: 1 } }));
  execFile("xcrun", ["simctl", "push", process.env.FIXTURE_SIMULATOR || "booted", "com.antoinedc.mantaui", file],
    (error) => console.error(`[push] ${error ?? "sent"}`));
}

function rpcResult(result) {
  return JSON.stringify({ result: result === undefined ? null : result });
}

function rpc(channel, args) {
  const answer = WORK ? workRpc(channel, args) : HANDOFF ? handoffRpc(channel, args) : undefined;
  if (answer !== undefined) return answer;
  switch (channel) {
    case "tmux:list":
      return PROJECTS;
    case "opencode:messages":
      // BET-1151 C4: in early-history mode, return just the tail `limit` window
      // so the app sees a real "more history exists above" page. `hasEarlier`
      // in the store is `loaded.count >= limit`, so returning a full page makes
      // the load-earlier edge row appear; a page shorter than `limit` (after
      // widening) means the top of history is reached and the row drops away.
      if (EARLY_HISTORY) {
        const preOpts = args[1];
        const limit = preOpts && typeof preOpts === "object" ? preOpts.limit : undefined;
        const window = Number.isInteger(limit) && limit > 0 ? MESSAGES.slice(-limit) : MESSAGES;
        if (Number.isInteger(limit) && limit > 0) {
          console.error(`[rpc] opencode:messages early-history window limit=${limit} -> ${window.length} msgs (full=${MESSAGES.length})`);
        }
        return new Promise((resolve) => {
          setTimeout(() => resolve(window), MSGS_DELAY_MS);
        });
      }
      return new Promise((resolve) => {
        setTimeout(() => resolve(MESSAGES), MSGS_DELAY_MS);
      });
    case "opencode:list-sessions":
      return [
        {
          id: SESSION_ID,
          slug: "chat",
          title: "Chat",
          model: { id: "claude-sonnet-4-6", providerID: "anthropic" },
          cost: 0.312,
          tokens: { input: 8123, output: 342 },
          time: { created: now, updated: now },
        },
      ];
    case "schedule:list":
      return SCHEDULES;
    case "secrets:list":
      return SECRETS;
    case "config:get":
      // BET-1028: expose a Groq key so the composer's mic button is available
      // (it is hidden otherwise — the mic gate reads `groqApiKey` from here).
      return { pinnedWindows: [], hapticsEnabled: true, groqApiKey: "fixture-groq-key" };
    case "config:update":
      return {};
    case "opencode:models":
      return [];
    case "opencode:default-model":
      return null;
    case "opencode:permissions":
      return [];
    case "opencode:questions":
      return [];
    case "opencode:vcs-branch":
      // NOTE: the app's `MantaAPIClient.decode` crashes (uncaught
      // NSJSONSerialization dataWithJSONObject: exception) when asked to decode
      // a top-level String — which is what a real git branch name produces. To
      // let the capture reach the overflow sheet we return null (no branch),
      // matching what the box reports for a folder that is not a git repo.
      return null;
    case "git:list-worktrees":
      return [];
    case "fs:list-dirs":
      return [];
    case "voice:transcribe":
      return null;
    case "voice:classify-command":
      return null;
    default:
      // No-op channels (prompt, replies, abort, compact, clear, fork, delete,
      // tmux mutations, …) — the surfaces we capture never rely on their reply.
      return null;
  }
}

const server = http.createServer((req, res) => {
  console.error(`[req] ${req.method} ${req.url}`);
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const { pathname } = url;

  // Unreachable: every call but the driver's own breaks off.
  if (work.offline && pathname !== "/__control") {
    req.socket.destroy();
    return;
  }

  if (WORK && pathname === "/api/version") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ version: "0.0.0-fixture", capabilities: ["work-reads-1"] }));
    return;
  }

  if (HANDOFF && pathname === "/api/version") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ version: "0.0.0-fixture", capabilities: ["handoff-thread-1", "transcript-view-1", ...(HANDOFF_RUN ? ["handoff-run-1"] : []), ...(HANDOFF_QUEUE ? ["handoff-queue-1"] : [])] }));
    return;
  }

  // S2 pairing — the app claims after a human enters the code + server URL.
  if (pathname === "/auth/pair" && req.method === "POST") { // (like the real box: POST with `X-Manta-Pair: 1`)
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ code: pairingCode }));
    return;
  }

  if (pathname === "/auth/claim" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let payload = {};
      try {
        payload = JSON.parse(body);
      } catch {
        /* ignore */
      }
      const code = payload.pairing_code || payload.code;
      if (code === pairingCode) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            box_token: BOX_TOKEN,
            box_id: BOX_ID,
            device_id: "fixture-device",
          })
        );
      } else {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "wrong code" }));
      }
    });
    return;
  }

  if (pathname === "/api/upload" && req.method === "POST") {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ path: `${CWD}/uploads/fixture.bin` }));
    });
    return;
  }

  if (pathname === "/push/register-apns" && req.method === "POST") {
    req.resume();
    req.on("end", () => res.writeHead(200).end());
    return;
  }

  if (pathname === "/api/health" || pathname === "/health" || pathname === "/") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, fixture: true }));
    return;
  }

  // JSON-RPC envelope: POST /rpc/<channel> with {"args": [...]}.
  if (pathname.startsWith("/rpc/") && req.method === "POST") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let args = [];
      try {
        args = JSON.parse(body).args || [];
      } catch {
        /* ignore */
      }
      const channel = decodeURIComponent(pathname.slice("/rpc/".length));
      Promise.resolve(rpc(channel, args)).then((result) => {
        console.error(`[rpc] ${channel} args=${JSON.stringify(args)} -> ${JSON.stringify(result).slice(0, 80)}`);
        if (result instanceof Error) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: result.message }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(rpcResult(result));
      });
    });
    return;
  }

  // Post-a-POST direct control channel — the capture driver hits this to drive
  // the app's live-stream states deterministically (BET-630). A real box would
  // emit these as interpreted stream frames; this lets a UI test trigger the
  // exact running / refetch transition instead of gambling on real model output.
  if (pathname === "/__control" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let action = "";
      try {
        action = JSON.parse(body).action || "";
      } catch {
        /* ignore */
      }
      console.error(`[control] ${action}`);
      switch (action) {
        case "baseline": // first frame: idle, so the next transition is not the first snapshot
          wsSend(wsFrame("running", { running: false }));
          wsSend(wsFrame("turnComplete", { complete: false, running: false }));
          break;
        case "start-turn": // running row appears above the composer (BET-630 D1)
          wsSend(wsFrame("running", { running: true }));
          break;
        case "end-turn": // finished: running=false + turnComplete -> canonical refetch (sweep)
          wsSend(wsFrame("running", { running: false }));
          wsSend(wsFrame("turnComplete", { complete: true, running: false }));
          break;
        case "context": // BET-889: emit a known context/cache reading (what a
          // real box's `message.updated` interpreter publishes). Lets a UI test
          // verify the iOS context strip renders deterministically on-device.
          wsSend(wsFrame("context", {
            freshInput: 4200,
            cacheRead: 50800,
            cacheWrite: 0,
            totalInput: 55000,
            pct: 55,
            hasLimit: true,
            segments: [],
          }));
          wsSend(wsFrame("cache", {
            isStale: true,
            idleMs: 1_800_000,
            staleTokens: 12400,
            ttlMs: 3_600_000,
          }));
          break;
        case "context-nolimit": // BET-1138: emit a context reading with NO max
          // context (`hasLimit:false` — the box now passes that signal through
          // instead of fabricating a 200k window). Carries only the raw token
          // totals, which is what the unknown-state sheet shows.
          wsSend(wsFrame("context", {
            freshInput: 10000,
            cacheRead: 30000,
            cacheWrite: 5000,
            totalInput: 45000,
            pct: 0,
            hasLimit: false,
            segments: [],
          }));
          break;
        case "work-offline":
          work.offline = true;
          currentSocket?.destroy();
          break;
        case "work-online":
          work.offline = false;
          break;
        case "work-fail":
          work.failing = true;
          break;
        case "work-deliver":
          work.failing = false;
          break;
        case "work-push":
          pushAlert();
          break;
        case "handoff-row-suggested":
        case "handoff-row-waiting":
        case "handoff-row-running":
        case "handoff-row-failed":
        case "handoff-row-none":
          if (HANDOFF) handoffRow(action.slice("handoff-row-".length));
          break;
        case "handoff":
          if (HANDOFF) handOff();
          break;
        default:
          break;
      }
      const handoff = HANDOFF ? { liveSessionId: liveSession(), prompts: thread.prompts, run: HANDOFF_RUN } : {};
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, action, answers: work.answers, ...handoff }));
    });
    return;
  }

  // /events is a WebSocket the app attaches for live streaming. It is a real
  // upgrade (so the app's stream reaches `connected` and drop→connect can
  // resync) but carries no frames unless the /__control channel asks it to
  // (BET-630 keeps the running row / refetch sweep fully deterministic).
  if (pathname === "/events") {
    res.writeHead(426, { "Content-Type": "text/plain" });
    res.end("upgrade required");
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});

function wsFrame(sub, payload) {
  return { kind: "stream", sub, sessionId: SESSION_ID, payload };
}

function wsSend(obj) {
  const sock = currentSocket;
  if (!sock || sock.destroyed) return;
  const payload = Buffer.from(JSON.stringify(obj));
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.from([0x81, 126, (len >> 8) & 0xff, len & 0xff]);
  } else {
    const b = Buffer.alloc(10);
    b[0] = 0x81;
    b[1] = 127;
    b.writeUInt32BE(len, 6);
    header = b;
  }
  sock.write(Buffer.concat([header, payload]));
}

// Minimal RFC 6455 server handshake + server→client text framing (no masking
// needed on the server→client leg). Enough for the app's URLSessionWebSocket
// client to attach; we never have to decode a client frame.
server.on("upgrade", (req, socket) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  if (url.pathname !== "/events" || work.offline) {
    socket.destroy();
    return;
  }
  const key = req.headers["sec-websocket-key"];
  const accept = crypto
    .createHash("sha1")
    .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      "Sec-WebSocket-Accept: " +
      accept +
      "\r\n\r\n"
  );
  currentSocket = socket;
  if (HANDOFF) {
    // What a real box says on connect, then its heartbeat (the app reconnects a silent socket).
    wsSend({ kind: "runningSet", payload: { epoch: "fixture", sessions: [] } });
    const beat = setInterval(() => wsSend({ kind: "heartbeat", ts: Date.now() }), 15_000);
    socket.on("close", () => clearInterval(beat));
  }
  socket.on("close", () => {
    if (currentSocket === socket) currentSocket = null;
  });
  socket.on("error", () => {});
});

let currentSocket = null;

server.listen(PORT, HOST, () => {
  console.log(`fixture-box listening on http://${HOST}:${PORT}`);
  console.log(`FIXTURE_CODE=${pairingCode}`);
  console.log(`FIXTURE_BOX_ID=${BOX_ID}`);
  console.log(`FIXTURE_TOKEN=${BOX_TOKEN}`);
});
