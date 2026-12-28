// The handoff engine on the box's store (spec 2026-12-26-handoff-cheap-saves.md): the process dies at every file
// operation, an old file is taken over, a box goes back a version and forward again, and saves stay small however much
// history there is. The store alone: store.test.mjs. The whole engine suite on it: engine.onStore.test.mjs.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHandoffStore } from "./store.mjs";
import { madeUpState } from "./madeUpStore.mjs";
import { emptyState } from "./state.mjs";
import { createWorld, readyRecord, settle, standardWorld } from "./testWorld.mjs";

process.env.HANDOFF_TEST_STORE = "files";

const DAY = 24 * 3600_000;
const load = (w) => createHandoffStore({ files: w.files, warn: () => {} }).load();
const press = (w) => w.engine.create({ sessionId: "ses_p", trigger: "button", action: "suggest", start: true });
async function turn(w) {
  const ev = (type, properties) => w.engine.observeEvent({ type, properties: { sessionID: "ses_p", ...properties } });
  ev("session.status", { status: { type: "busy" } });
  ev("session.next.step.ended", { tokens: { input: 250_000, cache: { read: 0, write: 0 } }, providerID: "anthropic", modelID: "claude-opus-4-8" });
  ev("session.status", { status: { type: "idle" } });
  ev("session.idle", {});
  await settle(60);
}
async function restart(w) {
  w.pauseTimers.length = 0;
  w.timers.length = 0;
  w.engine = w.build();
  await w.engine.recover();
  await settle(60);
  await w.runTimers();
  await settle(60);
}
const recordsOf = (w) => Object.values(w.engine._state.records);

/** What the disk must read back as: the state the main file on disk was saved from (pruned records may briefly return). */
function assertReadsBackAsSaved(w) {
  const saved = w.taken.get(w.files.main);
  const { records, ...rest } = load(w);
  const { records: expected, ...sections } = saved;
  assert.deepEqual(rest, sections, "links and every other section are those of one landed save");
  for (const [id, rec] of Object.entries(expected)) assert.deepEqual(records[id], rec, `record ${id} is neither lost nor from another step`);
  return saved;
}

// ---- killed at every file operation -------------------------------------------------------------------------------

const scenarios = {
  "a full press": {
    setup: async () => {
      const w = standardWorld();
      await readyRecord(w);
      await settle(30);
      return w;
    },
    act: (w) => press(w),
  },
  "a dismissal": {
    setup: async () => {
      const w = standardWorld();
      const rec = await readyRecord(w);
      await w.engine.setMode("ses_p", "off"); // the next save files the card
      await settle(30);
      w.card = rec.id;
      return w;
    },
    act: (w) => w.engine.dismiss(w.card),
  },
  "an automatic suggestion replacing an older one": {
    setup: async () => {
      const w = standardWorld({ mode: "suggest" });
      await turn(w);
      await settle(30);
      assert.equal(recordsOf(w)[0].state, "ready");
      w.mode = "auto";
      return w;
    },
    act: (w) => turn(w),
  },
  "a retry of a filed record": {
    setup: async () => {
      const w = standardWorld();
      w.failures.generate.push({}, {});
      await w.engine.create({ sessionId: "ses_p", trigger: "button" });
      await settle(30);
      await w.engine.setMode("ses_p", "off");
      await settle(30);
      assert.equal(recordsOf(w)[0].state, "failed");
      assert.equal(w.files.records.size, 1, "filed");
      w.card = recordsOf(w)[0].id;
      return w;
    },
    act: (w) => w.engine.retry(w.card),
  },
  "a prune": {
    setup: async () => {
      const w = standardWorld();
      const rec = await readyRecord(w);
      await w.engine.dismiss(rec.id);
      await w.engine.setMode("ses_p", "off");
      await settle(30);
      assert.equal(w.files.records.size, 1, "filed");
      w.clock += 31 * DAY;
      return w;
    },
    act: (w) => w.engine.sweep(),
  },
};

for (const [name, { setup, act }] of Object.entries(scenarios)) {
  for (const cut of [false, true]) {
    test(`${cut ? "power lost" : "killed"} at each file operation during ${name}: nothing lost, mixed or sent twice`, async () => {
      let points = 0;
      for (let k = 1; ; k++) {
        const w = await setup();
        w.files.dieAt = w.files.ops + k;
        void act(w).catch(() => {});
        await settle(80);
        if (!w.files.dead) break;
        points++;
        if (cut) w.files.powerCut();
        w.files.revive();
        const saved = assertReadsBackAsSaved(w);
        await restart(w);
        const after = load(w);
        for (const [sid, link] of Object.entries(saved.links)) assert.deepEqual(after.links[sid], link, `k=${k}: link of ${sid}`);
        // an automatic attempt still being written leaves no record at all after a restart
        const dropped = (r) => r.trigger === "auto" && ["requested", "generating"].includes(r.state);
        if (name !== "a prune") {
          for (const [id, r] of Object.entries(saved.records)) assert.equal(Boolean(after.records[id]), !dropped(r), `k=${k}: record ${id}`);
        }
        const sent = [...w.sessions.keys()].flatMap((sid) => w.accepted(sid));
        assert.ok(sent.length <= 1, `k=${k}: one handoff message at most, got ${sent.length}`);
        for (const r of recordsOf(w)) assert.notEqual(r.state, "starting", `k=${k}: no start is left half done`);
        assert.ok(k < 500, "the scenario ends");
      }
      assert.ok(points >= 3, `every step was a place to die (${points})`);
    });
  }
}

// ---- taking over an old file ---------------------------------------------------------------------------------------

/** A made-up file as the previous version wrote it, with a record in every state. */
function oldFile() {
  const state = emptyState();
  let n = 0;
  const add = (name, fields, internal = {}) => {
    const id = `hof_${name.padStart(20, "0")}`;
    state.records[id] = { id, fromSessionId: `ses_${name}`, kind: "auto", trigger: "button", text: `text of ${name}`, createdAt: ++n, updatedAt: n, ...fields, internal: { body: `draft of ${name}`, ...internal } };
    return id;
  };
  const committed = (name, continuation) => {
    const successorId = `ses_${name}after`;
    const id = add(name, { state: "committed", successorId, how: "clear", messageId: `msg_${name}` });
    state.continuations[successorId] = { recordId: id, ...continuation };
    state.links[`ses_${name}`] = { branches: [], replacedBy: successorId };
    state.links[successorId] = { branches: [], replaces: `ses_${name}`, handoffMessageId: `msg_${name}` };
    state.successors[successorId] = true;
  };
  add("ready", { state: "ready" });
  add("failed", { state: "failed", reason: "no answer" });
  committed("armed", { preamble: "waiting for a first message" });
  committed("draft", { draft: "not sent yet", draftRevision: 1 });
  committed("sent", { send: { messageId: "msg_sent", text: "text of sent and more", attempted: true, confirmed: true } });
  for (const step of ["begin", "fence", "create", "prepare", "send", "commit"]) {
    const successorId = `ses_${step}next`;
    const id = add(step, { state: "starting", step, how: "clear", disposition: "send", successorId, messageId: `msg_${step}` }, step === "commit" ? { commit: { attached: true } } : {});
    if (["prepare", "send", "commit"].includes(step)) state.continuations[successorId] = { recordId: id, send: { messageId: `msg_${step}`, text: `unconfirmed ${step}`, attempted: step !== "prepare", confirmed: false } };
  }
  state.fences.ses_send = { successorId: "ses_sendnext", recordId: "hof_0000000000000000send" };
  state.held.ses_send = [{ id: "msg_held", kind: "prompt", args: { text: "held", messageID: "msg_held" }, at: 1 }];
  return state;
}

/** The same records and links, the confirmed send's copy of the text apart. */
function withoutConfirmedCopies(state) {
  const out = structuredClone(state);
  for (const c of Object.values(out.continuations)) if (c.send?.confirmed) delete c.send.text;
  return out;
}

test("taking over an old file, stopped anywhere and resumed, keeps every record and link; twice changes nothing", async () => {
  const old = oldFile();
  const expected = withoutConfirmedCopies(old);
  for (let k = 1; ; k++) {
    const w = createWorld();
    w.disk.json = JSON.stringify(old, null, 2);
    w.engine = w.build();
    w.files.dieAt = w.files.ops + k;
    void w.engine._persist().catch(() => {});
    await settle(30);
    const died = w.files.dead;
    w.files.revive();
    w.engine = w.build();
    assert.deepEqual(w.engine._state, expected, `k=${k}: after a restart`);
    await w.engine._persist();
    await settle(30);
    await w.engine._persist();
    await settle(30);
    const once = { main: w.files.main, records: [...w.files.records], writes: w.files.recordWrites };
    w.engine = w.build();
    assert.deepEqual(w.engine._state, expected, `k=${k}: taken over`);
    await w.engine._persist();
    await settle(30);
    assert.deepEqual({ main: w.files.main, records: [...w.files.records], writes: w.files.recordWrites }, once, `k=${k}: a second time changes nothing`);
    if (!died) break;
  }
});

test("a confirmed send loses its copy of the text in the save that confirms it; an unconfirmed one keeps it", async () => {
  const w = standardWorld();
  const landed = [];
  w.files.writeMain = ((write) => async (data) => (landed.push(JSON.parse(data)), write(data)))(w.files.writeMain);
  w.engine = w.build();
  await press(w);
  await settle(60);
  const sends = landed.flatMap((s) => Object.values(s.continuations).map((c) => c.send)).filter(Boolean);
  assert.ok(sends.some((s) => !s.confirmed) && sends.some((s) => s.confirmed));
  for (const s of sends) assert.equal(typeof s.text, s.confirmed ? "undefined" : "string");
});

// ---- going back a version, then forward ----------------------------------------------------------------------------

const PREVIOUS = "8d268c8c";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const git = (args, opts) => execFileSync("git", ["-C", ROOT, ...args], { stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 26, ...opts });
let previous = null;
let previousDir = null;

before(async () => {
  try {
    git(["cat-file", "-e", `${PREVIOUS}^{commit}`]);
  } catch {
    return; // a checkout without history: the test below says so
  }
  previousDir = mkdtempSync(join(ROOT, "node_modules/.handoff-previous-")); // inside, so its packages resolve
  execFileSync("tar", ["-x", "-C", previousDir], { input: git(["archive", PREVIOUS, "src", "package.json"]) });
  previous = (await import(pathToFileURL(join(previousDir, "src/server/handoff/engine.mjs")).href)).createHandoffEngine;
});
after(() => {
  if (previousDir) rmSync(previousDir, { recursive: true, force: true });
});

test("the previous version starts on the new file with every link and unfinished handoff; forward again, history is back", async (t) => {
  if (!previous) return t.skip(`commit ${PREVIOUS} is not in this checkout`);
  const w = standardWorld();
  await press(w); // one finished handoff
  await settle(60);
  const done = recordsOf(w)[0];
  assert.equal(done.state, "committed");
  w.addSession("ses_q");
  w.addWindow("proj", 4, "other", "ses_q");
  const card = await readyRecord(w, { sessionId: "ses_q" }); // one suggestion
  w.addSession("ses_u");
  w.addWindow("proj", 5, "third", "ses_u");
  let answer;
  w.beforeCreate = () => new Promise((r) => (answer = r)); // one handoff that is still on its way…
  await w.engine.create({ sessionId: "ses_u", trigger: "button", action: "suggest", start: true });
  await settle(60);
  void w.engine.admitOwnedPrompt({ sessionId: "ses_u", text: "typed meanwhile", messageID: "msg_held" }); // …with a message held
  await settle(30);
  for (const mode of ["off", "suggest"]) {
    await w.engine.setMode("ses_q", mode); // later saves: whatever may leave the main file has left it
    await settle(30);
  }
  const before = structuredClone(load(w));
  assert.ok(!Object.hasOwn(JSON.parse(w.files.main).records, card.id), "the suggestion is filed");

  // back: the previous version reads and writes handoffs.json alone
  w.beforeCreate = null;
  const old = w.build({
    factory: (deps) => previous({ ...deps, snapshot: undefined, load: () => JSON.parse(w.files.main), save: async (s) => void (w.files.main = JSON.stringify(s, null, 2)) }),
  });
  assert.deepEqual(old._state.links, before.links, "every link");
  const unfinished = Object.values(before.records).find((r) => r.fromSessionId === "ses_u");
  assert.deepEqual(old._state.records[unfinished.id], unfinished, "the unfinished handoff, whole");
  assert.equal(old._state.held.ses_u[0].id, "msg_held");
  await old.recover();
  await settle(60);
  assert.equal(old.get(unfinished.id).state, "committed");
  const successor = old.get(unfinished.id).successorId;
  assert.equal(w.posts.filter((p) => p.target === successor && p.id === old.get(unfinished.id).messageId).length, 1);
  assert.equal(w.posts.filter((p) => p.id === "msg_held").length, 1);
  assert.equal(w.posts.filter((p) => p.id === done.messageId).length, 1, "the finished one is not sent again");
  assert.equal(old.get(card.id), null, "(a filed suggestion is not shown by the old version)");

  w.engine = w.build();
  assert.deepEqual(w.engine.get(card.id).text, before.records[card.id].text, "the suggestion is back");
  assert.equal(w.engine.summariesFor("ses_p").asPredecessor[0].text, done.text, "and the history");
  assert.equal(w.engine.get(unfinished.id).state, "committed", "what the old version did stays");
});

// ---- saves stay small ----------------------------------------------------------------------------------------------

/** A world on a full store that has been taken over: everything finished is in its own file. */
async function fullWorld(state = madeUpState()) {
  const w = standardWorld({ mode: "off" });
  w.disk.json = JSON.stringify(state);
  w.engine = w.build();
  await w.engine._persist();
  await settle(30);
  await w.engine._persist();
  await settle(30);
  return w;
}

/** Sizes of the main-file writes `act` caused. */
async function savesDuring(w, act) {
  const sizes = [];
  const write = w.files.writeMain;
  w.files.writeMain = async (data) => (sizes.push(Buffer.byteLength(data)), write(data));
  await act();
  await settle(60);
  w.files.writeMain = write;
  return sizes;
}

test("size guard: once filed the main file is under 1 MB however long the texts, and one press writes under 15 MB", async () => {
  const w = await fullWorld();
  assert.equal(w.files.records.size, 740);
  assert.ok(Buffer.byteLength(w.files.main) < 1_000_000, `${Buffer.byteLength(w.files.main)} bytes`);
  const longer = await fullWorld(madeUpState({ textScale: 10 }));
  assert.equal(longer.files.main.length, w.files.main.length, "no text is in the main file");

  const before = w.files.bytes;
  w.clock = 10_000;
  await press(w);
  await settle(60);
  assert.equal(recordsOf(w).find((r) => r.fromSessionId === "ses_p").state, "committed");
  assert.ok(w.files.bytes - before < 15_000_000, `${w.files.bytes - before} bytes written`);
});

test("on a full store a dismissal, a change of mode and a background result each cost one small save", async () => {
  const w = await fullWorld();
  const card = Object.values(w.engine._state.records).find((r) => r.state === "ready");
  for (const [what, act] of [
    ["a dismissal", () => w.engine.dismiss(card.id)],
    ["a change of mode", () => w.engine.setMode("ses_p", "suggest")],
    [
      "a background result",
      () => {
        w.engine._state.fences.ses_p = { successorId: "ses_next", recordId: "hof_other" };
        w.engine.observeRaw({ type: "session.inbox.enqueued", data: { sessionID: "ses_p", inboxID: "msg_r", item: { type: "synthetic", payload: { text: "done", metadata: { source: "subagent", childID: "ses_c" } } } } });
      },
    ],
  ]) {
    const sizes = await savesDuring(w, act);
    assert.equal(sizes.length, 1, `${what}: one save`);
    assert.ok(sizes[0] < 1_000_000, `${what}: ${sizes[0]} bytes`);
  }
});
