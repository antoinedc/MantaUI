// The trial record beside tmux (windowsStore.mjs), driven through tmux.mjs with a fake tmux that keeps real state: what
// is asserted is the log, the file and what the tmux functions return.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import * as tmux from "./tmux.mjs";
import { createWindowsStore, createWindowsTrial, OPERATIONS } from "./windowsStore.mjs";
import { writeJsonAtomic } from "./jsonStore.mjs";
import { snapshotFrom } from "./topology.mjs";
import { chainFake } from "./fixtures/tmuxChainFake.mjs";

// every line any test logs, checked at the end for names
const EVERY_LINE = [];

/** A tmux that holds sessions and windows and answers the commands tmux.mjs runs. */
function fakeTmux() {
  const sessions = new Map(); // name → { path, windows: Map index → window }
  // every command that changes something, with its arguments, in `log`; `timeoutNext` runs the command, then reports a timeout
  const f = { sessions, startTime: 1000, pid: 100, nextId: 0, down: false, failNext: null, timeoutNext: null, faultLists: false, gate: null, commands: [], log: [], beforeNewWindow: null };
  const window = (cwd, name, command) => ({ id: `@${f.nextId++}`, name: name ?? command ?? "bash", cwd, command, options: {}, active: false });
  const commandOf = (args) => (args.includes("sh") ? "sleep" : "bash");
  const flag = (c, x) => (c.includes(x) ? c[c.indexOf(x) + 1] : undefined);
  const bare = (name) => name.replace(/^=/, "");
  const sessionOf = (name) => {
    const s = sessions.get(bare(name));
    if (!s) throw new Error(`tmux exited 1: can't find session: ${name}`);
    return s;
  };
  // "name:3", "name:=window-name", "=name:" (no window), "@7"
  const target = (t) => {
    if (t.startsWith("@")) {
      for (const [sessionName, s] of sessions) for (const [index, w] of s.windows) if (w.id === t) return { sessionName, s, index };
      throw new Error(`tmux exited 1: can't find window: ${t}`);
    }
    const at = t.lastIndexOf(":");
    const sessionName = t.slice(0, at).replace(/^=/, "");
    const s = sessionOf(sessionName);
    const rest = t.slice(at + 1);
    const index = rest.startsWith("=") ? [...s.windows].find(([, w]) => w.name === rest.slice(1))?.[0] : rest === "" ? undefined : Number(rest);
    return { sessionName, s, index };
  };
  const windowAt = (t) => {
    const found = target(t);
    const w = found.s.windows.get(found.index);
    if (!w) throw new Error(`tmux exited 1: can't find window: ${found.index}`);
    return { ...found, w };
  };
  const nextIndex = (s) => { let i = 1; while (s.windows.has(i)) i++; return i; };
  const activate = (s, w) => { for (const x of s.windows.values()) x.active = x === w; };
  const expand = (fmt, vars) => fmt.replace(/#\{\?(\w+),1,0\}|#\{([^}]*)\}/g, (_, cond, key) => (cond ? (vars[cond] ? "1" : "0") : vars[key] ?? ""));

  /** A window another program opened, at the lowest free number unless one is given. */
  f.stranger = (name, index) => {
    f.down = f.killed = false;
    let s = sessions.get(name);
    if (!s) sessions.set(name, (s = { path: "/srv", windows: new Map() }));
    const w = window("/srv", "secretstranger", "npm");
    s.windows.set(index ?? nextIndex(s), w);
    return w;
  };
  f.killServer = () => { sessions.clear(); f.down = f.killed = true; f.startTime++; f.pid++; f.nextId = 0; };
  const made = (args, index, w) => `${expand(flag(args, "-F"), { window_index: String(index), window_id: w.id, start_time: String(f.startTime), pid: String(f.pid) })}\n`;
  const handle = async (args) => {
    const [verb] = args;
    if (verb.startsWith("list-") || verb === "show-window-options") {
      if (f.faultLists) throw new Error("tmux exited 1: lost server");
      if (f.down) throw new Error("tmux exited 1: no server running on /tmp/fake");
    } else {
      f.commands.push(verb);
      f.log.push(args.join(" "));
      if (f.killed && verb !== "new-session") throw new Error("tmux exited 1: no server running on /tmp/fake");
      if (verb === "new-session") f.down = f.killed = false;
      if (f.gate) await f.gate;
      if (f.failNext === verb) { f.failNext = null; throw new Error(`tmux exited 1: ${verb} failed`); }
    }
    let stdout = "";
    if (verb === "list-sessions") {
      for (const [name, s] of [...sessions].sort((a, b) => (a[0] < b[0] ? -1 : 1))) stdout += `${expand(flag(args, "-F"), { session_name: name, session_path: s.path, start_time: String(f.startTime), pid: String(f.pid) })}\n`;
    } else if (verb === "list-windows") {
      for (const [name, s] of sessions) {
        for (const [index, w] of [...s.windows].sort((a, b) => a[0] - b[0])) {
          stdout += `${expand(flag(args, "-F"), { session_name: name, window_index: String(index), window_name: w.name, window_active: w.active, pane_current_path: w.cwd, pane_current_command: w.command, window_id: w.id, ...w.options })}\n`;
        }
      }
    } else if (verb === "new-session") {
      const name = flag(args, "-s");
      if (sessions.has(name)) throw new Error(`tmux exited 1: duplicate session: ${name}`);
      const w = window(realpathSync(flag(args, "-c")), flag(args, "-n"), commandOf(args));
      w.active = true;
      sessions.set(name, { path: flag(args, "-c"), windows: new Map([[1, w]]) });
      stdout = made(args, 1, w);
    } else if (verb === "new-window") {
      const { s, sessionName, index: wanted } = target(flag(args, "-t"));
      const index = wanted ?? nextIndex(s);
      f.beforeNewWindow?.(sessionName, index);
      if (s.windows.has(index)) throw new Error(`tmux exited 1: create window failed: index ${index} in use`);
      const w = window(realpathSync(flag(args, "-c")), flag(args, "-n"), commandOf(args));
      s.windows.set(index, w);
      if (!args.includes("-d")) activate(s, w);
      stdout = args.includes("-P") ? made(args, index, w) : "";
    } else if (verb === "set-window-option") {
      const { w } = windowAt(flag(args, "-t"));
      w.options[args.at(-2)] = args.at(-1);
    } else if (verb === "rename-window") {
      windowAt(flag(args, "-t")).w.name = args.at(-1);
    } else if (verb === "rename-session") {
      const s = sessionOf(flag(args, "-t"));
      sessions.delete(bare(flag(args, "-t")));
      sessions.set(args.at(-1), s);
    } else if (verb === "kill-window") {
      const { s, sessionName, index } = windowAt(flag(args, "-t"));
      const wasActive = s.windows.get(index).active;
      s.windows.delete(index);
      if (s.windows.size === 0) sessions.delete(sessionName);
      else if (wasActive) activate(s, [...s.windows.values()][0]);
    } else if (verb === "kill-session") {
      sessionOf(flag(args, "-t"));
      sessions.delete(bare(flag(args, "-t")));
    } else if (verb === "select-window") {
      const { s, w } = windowAt(flag(args, "-t"));
      activate(s, w);
    } else if (verb === "respawn-pane") {
      const { w } = windowAt(flag(args, "-t"));
      Object.assign(w, { cwd: realpathSync(flag(args, "-c")), command: "sleep" });
    } else if (verb === "move-window") {
      const from = windowAt(flag(args, "-s"));
      const to = target(flag(args, "-t"));
      from.s.windows.delete(from.index);
      to.s.windows.set(to.index, from.w);
    }
    if (f.timeoutNext === verb) { f.timeoutNext = null; throw new Error(`tmux ${verb} timed out after 10s`); }
    return { stdout };
  };
  f.transport = chainFake((cmd, args) => handle(args));
  return f;
}

/** A box: folders, the fake tmux, an owned-session file, and a trial store with its log. */
async function box(t, { on = true, storeOptions = {} } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "windows-store-")));
  const folder = (name) => { const dir = join(home, name); mkdirSync(dir, { recursive: true }); return dir; };
  const file = join(home, "windows.json");
  const lines = [];
  const log = (line) => { lines.push(line); EVERY_LINE.push(line); };
  const fake = fakeTmux();
  tmux._setRun(fake.transport);
  tmux._resetOwnedSessionsCache();
  tmux._setOwnedSessionsPath(join(home, "owned.json"));
  const b = { home, folder, file, lines, fake, log, store: null };
  b.start = (options = storeOptions) => {
    b.store = createWindowsStore({ path: file, log, ...options });
    tmux.setWindowsShadow(b.store);
    return b.store;
  };
  /** One real listing: the cache is dropped so it is read again. */
  b.list = () => { tmux._resetProjectListCache(); return tmux.listProjects("/none"); };
  b.diffs = () => lines.filter((l) => l.startsWith("[windows] diff "));
  b.saved = async () => { await b.store.flush(); return JSON.parse(readFileSync(file, "utf8")); };
  b.sum = () => { b.store.sum(); return lines.at(-1); };
  t.after(async () => {
    await b.store?.flush();
    tmux.setWindowsShadow(null);
    tmux._setRun(null);
    tmux._resetOwnedSessionsCache();
    rmSync(home, { recursive: true, force: true });
  });
  if (on) b.start();
  return b;
}

const oc = { createSession: async () => ({ id: `ses_made${Math.random().toString(36).slice(2, 8)}` }) };
const chatWindow = (b, name, extra = {}) => tmux.newWindow({ sessionName: "secretproj", windowName: name, cwd: b.folder("secretfolder"), chatMode: true, oc, ...extra });
const newWorkspace = (b) => tmux.newSession({ name: "secretproj", cwd: b.folder("secretfolder"), windowName: "secretfirst", chatMode: true, oc });

/** A workspace with two chat windows, listed once (imported). */
async function seeded(t, options) {
  const b = await box(t, options);
  await b.list();
  await newWorkspace(b);
  await chatWindow(b, "secretsecond");
  await b.list();
  return b;
}

test("every change Manta makes is mirrored: the next listing finds no difference", async (t) => {
  const b = await seeded(t);
  const dir = b.folder("secretfolder");
  const clean = async (what) => { await b.list(); assert.deepEqual(b.diffs(), [], what); };
  await clean("new-session and new-window");
  // a fork: a shell window through newWindowGetIndex, then the chat mark
  const fork = await tmux.newWindowGetIndex("secretproj", "secretfork", dir);
  await tmux.restampSessionId("secretproj", fork, "ses_secretfork");
  await clean("fork");
  const stamped = await tmux.createStampedChatWindow({ sessionName: "secretproj", tempName: "handoff-1", cwd: dir, sessionId: "ses_secrethandoff" });
  await clean("stamped window");
  await tmux.stampOwner("secretproj", stamped, "job");
  await tmux.stampViewArmed("secretproj", stamped);
  await tmux.stampWorktreePath("secretproj", stamped, b.folder("secretworktree"));
  await tmux.setWindowOption("secretproj", stamped, "@manta-forge-issue", "secret/repo#1");
  await clean("the five marks");
  await tmux.renameWindow({ sessionName: "secretproj", windowIndex: stamped, newName: "secretrenamed" });
  await tmux.selectWindow({ sessionName: "secretproj", windowIndex: 1 });
  await tmux.rebaseHolder("secretproj", stamped, b.folder("secretparent"));
  await clean("rename, select, re-base");
  await tmux.restoreChatWindow({ sessionName: "secretproj", windowIndex: 9, windowName: "secretrestored", cwd: dir, opencodeSessionId: "ses_secretrestored" });
  await clean("restore at a given number");
  await tmux.restoreChatWindow({ createSession: true, sessionName: "secretrestoredproj", windowIndex: 4, windowName: "secretmoved", cwd: dir, opencodeSessionId: "ses_secretmoved", mantaOwned: true });
  await clean("restore of a whole workspace, with move-window");
  await tmux.renameSession({ oldName: "secretrestoredproj", newName: "secretrenamedproj" });
  await clean("rename-session");
  await tmux.killWindow({ sessionName: "secretproj", windowIndex: 2 });
  await clean("kill-window");
  await tmux.killSession("secretrenamedproj");
  await clean("kill-session");
  const doc = await b.saved();
  assert.deepEqual(doc.workspaces.map((w) => w.name), ["secretproj"]);
  assert.equal(doc.version, 1);
  assert.equal(doc.tmuxStartedAt, 1000);
});

test("the record stores the folder's real path", async (t) => {
  const b = await seeded(t);
  symlinkSync(b.folder("secretreal"), join(b.home, "secretlink"));
  const index = await tmux.newWindowGetIndex("secretproj", "secretlinked", join(b.home, "secretlink"), true);
  await b.list();
  assert.deepEqual(b.diffs(), []);
  const doc = await b.saved();
  assert.equal(doc.workspaces[0].windows.find((w) => w.index === index).folder, join(b.home, "secretreal"));
});

test("closing the last window removes the workspace from the record", async (t) => {
  const b = await seeded(t);
  // no listing can tidy the record up: each one fails to find tmux
  b.fake.down = true;
  await tmux.killWindow({ sessionName: "secretproj", windowIndex: 1 });
  await tmux.killWindow({ sessionName: "secretproj", windowIndex: 2 });
  assert.deepEqual((await b.saved()).workspaces, [], "Manta closing the last chat empties it");
  b.fake.down = false;
  await b.list();
  assert.deepEqual(b.diffs(), []);
});

test("the test can fail: a change left out is reported as Manta's, once", async (t) => {
  const b = await seeded(t);
  const store = b.store;
  // the same store, but the rename is not applied to the record
  tmux.setWindowsShadow({
    ...store,
    mirror: (command, change) => store.mirror(command, (r) => (change(r).op === "rename-window" ? { op: "rename-window" } : change(r))),
  });
  await tmux.renameWindow({ sessionName: "secretproj", windowIndex: 2, newName: "secretother" });
  await b.list();
  await b.list();
  assert.deepEqual(b.diffs(), ["[windows] diff origin=manta op=rename-window kind=name chat=1 n=1"]);
  assert.match(b.sum(), / fail=1 other=0$/);
});

test("five chats opened at once: no false difference, and the next quiet listing is compared", async (t) => {
  const b = await seeded(t);
  b.sum();
  let release;
  b.fake.gate = new Promise((r) => { release = r; });
  const opening = Promise.all([1, 2, 3, 4, 5].map((n) => chatWindow(b, `secretburst${n}`)));
  await new Promise((r) => setImmediate(r));
  await b.list(); // taken while the five run
  b.fake.gate = null;
  release();
  await opening;
  await b.list();
  assert.deepEqual(b.diffs(), []);
  const [, compared, skipped] = b.sum().match(/compared=(\d+) skipped=(\d+)/);
  assert.ok(Number(skipped) >= 1, "the listing taken during the changes is skipped");
  assert.ok(Number(compared) >= 1, "the quiet one is compared");
});

test("a window closed by hand is reported, not a failure; a chat id changed by hand is one", async (t) => {
  const b = await seeded(t);
  b.sum();
  b.fake.sessions.get("secretproj").windows.delete(1);
  await b.list();
  assert.deepEqual(b.diffs(), ["[windows] diff origin=outside op=none kind=extra chat=1 n=1"]);
  assert.match(b.sum(), / fail=0 other=1$/);
  b.lines.length = 0;
  b.fake.sessions.get("secretproj").windows.get(2).options["@manta-session-id"] = "ses_secrethand";
  await b.list();
  assert.deepEqual(b.diffs(), ["[windows] diff origin=outside op=none kind=chat chat=1 n=1"]);
  assert.match(b.sum(), / fail=1 other=0$/);
  await b.list();
  assert.equal(b.diffs().length, 1, "tmux's version was taken: counted once");
});

test("a failed tmux command is not applied, is rethrown, and what differs after it is only reported", async (t) => {
  const b = await seeded(t);
  b.sum();
  b.fake.failNext = "rename-window";
  await assert.rejects(tmux.renameWindow({ sessionName: "secretproj", windowIndex: 1, newName: "secretnope" }), /rename-window failed/);
  b.fake.sessions.get("secretproj").windows.delete(2);
  await b.list();
  assert.deepEqual(b.diffs(), ["[windows] diff origin=failed-command op=none kind=extra chat=1 n=1"]);
  assert.match(b.sum(), / fail=0 other=1$/);
});

test("a restart with the same list: diffs=0; with a window gone meanwhile: origin=start", async (t) => {
  const b = await seeded(t);
  await b.store.flush();
  b.lines.length = 0;
  b.start();
  await b.list();
  assert.deepEqual(b.lines, ["[windows] start compared=2 diffs=0"]);
  await b.store.flush();
  b.fake.sessions.get("secretproj").windows.delete(2);
  b.lines.length = 0;
  b.start();
  await b.list();
  assert.deepEqual(b.lines, ["[windows] diff origin=start op=none kind=extra chat=1 n=1", "[windows] start compared=1 diffs=1"]);
});

test("tmux restarted: reported, not a failure", async (t) => {
  const b = await seeded(t);
  await b.store.flush();
  b.fake.startTime = 2000;
  b.fake.sessions.get("secretproj").windows.delete(2);
  b.lines.length = 0;
  b.start();
  await b.list();
  assert.deepEqual(b.diffs(), ["[windows] diff origin=tmux-restart op=none kind=extra chat=1 n=1"]);
  assert.match(b.sum(), / fail=0 other=1$/);
});

test("a failed listing, and a tmux with no chats, leave the file unchanged", async (t) => {
  const b = await seeded(t);
  await b.store.flush();
  const before = readFileSync(b.file, "utf8");
  b.fake.down = true;
  await b.list();
  b.fake.down = false;
  const session = b.fake.sessions.get("secretproj");
  const kept = session.windows;
  session.windows = new Map([[7, { name: "secretshell", cwd: b.home, command: "bash", options: {}, active: true }]]);
  b.lines.length = 0;
  await b.list();
  const logged = b.diffs().length;
  assert.ok(logged > 0);
  await b.list();
  await b.store.flush();
  assert.equal(readFileSync(b.file, "utf8"), before);
  assert.equal(b.diffs().length, logged, "logged once, not at every listing");
  // the chats come back: nothing differs any more
  session.windows = kept;
  b.lines.length = 0;
  await b.list();
  assert.deepEqual(b.diffs(), []);
});

test("100 identical listings save nothing; a burst of 20 changes saves a few times, the last content right", async (t) => {
  let writes = 0;
  const b = await seeded(t, { storeOptions: { write: (...a) => { writes++; return writeJsonAtomic(...a); } } });
  await b.store.flush();
  writes = 0;
  for (let i = 0; i < 100; i++) await b.list();
  await b.store.flush();
  assert.equal(writes, 0);
  await Promise.all(Array.from({ length: 20 }, (_, i) => tmux.renameWindow({ sessionName: "secretproj", windowIndex: 2, newName: `secretburst${i}` })));
  const doc = await b.saved();
  assert.ok(writes >= 1 && writes <= 3, `${writes} writes`);
  assert.equal(doc.workspaces[0].windows[1].name, "secretburst19");
});

/** What the tmux functions answer for one fixed run, with the trial set up by `prepare`. */
async function answers(t, prepare) {
  const b = await box(t, { on: false });
  prepare(b);
  const out = [];
  const dir = b.folder("secretfolder");
  const fixedOc = { createSession: async () => ({ id: "ses_secretfixed" }) };
  out.push(await tmux.newSession({ name: "secretproj", cwd: dir, windowName: "secretfirst", chatMode: true, oc: fixedOc }));
  out.push(await tmux.newWindow({ sessionName: "secretproj", windowName: "secretsecond", cwd: dir }));
  out.push(await tmux.renameWindow({ sessionName: "secretproj", windowIndex: 2, newName: "secretnew" }));
  out.push(await tmux.killWindow({ sessionName: "secretproj", windowIndex: 2 }));
  out.push(await tmux.killWindow({ sessionName: "secretproj", windowIndex: 7 }));
  await assert.rejects(tmux.renameWindow({ sessionName: "secretproj", windowIndex: 7, newName: "x" }), /can't find window/);
  out.push(await b.list());
  await b.store?.flush();
  const spawns = b.fake.transport.spawns;
  return { out: JSON.parse(JSON.stringify(out).replaceAll(b.home, "HOME")), commands: spawns.map((a) => a[0]), args: spawns.flat().join(" "), b };
}

const boom = () => { throw new Error("secret boom"); };

test("listProjects and every answer are the same with the trial on, off, throwing and on a full disk", async (t) => {
  const off = await answers(t, () => {});
  const on = await answers(t, (b) => b.start({}));
  assert.deepEqual(on.out, off.out);
  assert.deepEqual(on.commands, off.commands, "no extra tmux command");
  // off is today's code path: the listing asks tmux for nothing more
  assert.doesNotMatch(off.args, /start_time|pane_current_command|@manta-forge-issue/);
  // the window ids are "decide"'s only
  assert.doesNotMatch(on.args, /window_id|#\{pid\}/);
  // the listing before this change (the fields the trial adds never reach it)
  assert.deepEqual(Object.keys(off.out.at(-1)[0].windows[0]), ["index", "name", "active", "paneCurrentPath", "opencodeSessionId", "worktreePath", "owner"]);

  const throwing = await answers(t, (b) => b.start({ realpath: boom }));
  assert.deepEqual(throwing.out, off.out);
  assert.equal(throwing.b.lines.filter((l) => l === "[windows] off reason=error").length, 1);
  assert.equal(throwing.b.store.broken, true);
  assert.equal(existsSync(throwing.b.file), false);

  const full = await answers(t, (b) => b.start({ write: async () => { throw Object.assign(new Error("secret full"), { code: "ENOSPC" }); } }));
  assert.deepEqual(full.out, off.out);
  assert.equal(full.b.lines.filter((l) => l === "[windows] save-failed code=ENOSPC").length, 1);
  assert.match(full.b.sum(), / saves=0 saveFailed=[1-9]/);
});

test("the switch: off makes no file and no line; shadow imports; off again deletes; an error stays off", async (t) => {
  const b = await box(t, { on: false });
  await tmux.newSession({ name: "secretproj", cwd: b.folder("secretfolder"), windowName: "secretfirst", chatMode: true, oc });
  writeFileSync(b.file, "{}");
  let setting;
  let shadow = null;
  let clock = 0;
  const trial = createWindowsTrial({
    configGet: async () => (setting === "throw" ? boom() : { windowsStore: setting }),
    setShadow: (s) => { shadow = s; tmux.setWindowsShadow(s); },
    path: b.file, log: b.log, now: () => clock,
  });
  await trial.tick();
  assert.equal(existsSync(b.file), false, "a boot with it off deletes the file");
  await b.list();
  await trial.flush();
  assert.deepEqual(b.lines, []);
  assert.equal(existsSync(b.file), false);

  setting = "shadow";
  await trial.tick();
  await b.list();
  await shadow.flush();
  assert.deepEqual(b.lines, ["[windows] start imported=1"]);
  assert.equal(existsSync(b.file), true);
  clock += 60 * 60_000;
  await trial.tick();
  assert.match(b.lines.at(-1), /^\[windows\] sum compared=0 skipped=0 saves=1 saveFailed=0 ops= fail=0 other=0$/);
  await tmux.killWindow({ sessionName: "secretproj", windowIndex: 1 });
  await trial.flush();
  assert.match(b.lines.at(-1), / ops=kill-window:1 /, "a normal stop writes the last line");

  setting = "off";
  await trial.tick();
  assert.equal(shadow, null);
  assert.equal(b.lines.at(-1), "[windows] off reason=config");
  assert.equal(existsSync(b.file), false);

  setting = "throw";
  await trial.tick();
  setting = "shadow";
  await trial.tick();
  assert.equal(b.lines.at(-1), "[windows] off reason=error");
  assert.equal(shadow, null, "stays off until a restart");
});

test("a chat given a new chat id counts as new-chat", async (t) => {
  const b = await seeded(t);
  b.sum();
  await tmux.restampSessionId("secretproj", 1, "ses_secretcleared");
  await b.list();
  assert.match(b.sum(), / ops=new-chat:1 /);
});

test("a shell renaming itself is no difference, and the record still takes the new name", async (t) => {
  const b = await seeded(t);
  const index = await tmux.newWindowGetIndex("secretproj", "secretshellwin", b.folder("secretfolder"));
  await b.list();
  b.fake.sessions.get("secretproj").windows.get(index).name = "secretvim";
  await b.list();
  assert.deepEqual(b.diffs(), []);
  assert.equal((await b.saved()).workspaces[0].windows.find((w) => w.index === index).name, "secretvim");
});

test("no other server file runs a tmux command that changes windows", () => {
  const root = fileURLToPath(new URL(".", import.meta.url));
  const changes = /["']tmux["'],\s*\[\s*["'](new-session|new-window|kill-window|kill-session|kill-pane|kill-server|rename-window|rename-session|move-window|swap-window|link-window|unlink-window|break-pane|join-pane|split-window|respawn-pane|respawn-window|select-window|set-window-option|set-option|set|setw|source-file)["']/g;
  const found = [];
  for (const name of readdirSync(root, { recursive: true })) {
    const file = relative(root, join(root, name));
    if (!file.endsWith(".mjs") || /\.(test|e2e)\.mjs$/.test(file) || file.startsWith("fixtures") || file === "tmux.mjs") continue;
    for (const [, verb] of readFileSync(join(root, file), "utf8").matchAll(changes)) {
      if (file === "local.mjs" && (verb === "set-option" || verb === "source-file")) continue; // tmux's own settings
      found.push(`${file}: ${verb}`);
    }
  }
  assert.deepEqual(found, []);
});

// ---------- "decide" (remove tmux, step 2) ----------

/** A box whose record decides, with two chats in one workspace. */
async function decided(t) {
  const b = await box(t, { on: false });
  b.topology = join(b.home, "topology.json");
  b.start = (more = {}) => {
    b.store = createWindowsStore({ path: b.file, log: b.log, mode: "decide", topologyPath: b.topology, ...more });
    tmux.setWindowsShadow(b.store);
    return b.store;
  };
  b.start();
  /** A listing, the repairs it starts, and the listing after them. */
  b.settle = async () => { await b.list(); await tmux.settleWindowRepairs(); return b.list(); };
  await b.list();
  await newWorkspace(b);
  await chatWindow(b, "secretsecond");
  await b.list();
  return b;
}

/** What tmux alone would list, with the record out of the way. */
async function fromTmux(b) {
  tmux.setWindowsShadow(null);
  const out = await b.list();
  tmux.setWindowsShadow(b.store);
  return out;
}
const chatsOf = (projects) => projects.flatMap((p) => p.windows.filter((w) => w.opencodeSessionId).map((w) => [p.tmuxSession, w.index, w.name, w.opencodeSessionId, w.paneCurrentPath]));
const numbersOf = (projects, name = "secretproj") => projects.find((p) => p.tmuxSession === name)?.windows.map((w) => w.index) ?? [];
const restarted = async (b) => { await b.store.flush(); b.lines.length = 0; b.start(); return b.settle(); };

test("decide: every operation, then a listing: the list equals the record and tmux, no failure", async (t) => {
  const b = await decided(t);
  const dir = b.folder("secretfolder");
  const same = async (what) => {
    const listed = await b.settle();
    assert.deepEqual(listed, await fromTmux(b), what);
    assert.deepEqual(b.diffs(), [], what);
  };
  await same("start");
  const fork = await tmux.newWindowGetIndex("secretproj", "secretfork", dir);
  await tmux.restampSessionId("secretproj", fork, "ses_secretfork");
  await same("fork");
  const stamped = await tmux.createStampedChatWindow({ sessionName: "secretproj", tempName: "handoff-1", cwd: dir, sessionId: "ses_secrethandoff" });
  await same("stamped window");
  await tmux.stampOwner("secretproj", stamped, "job");
  await tmux.stampViewArmed("secretproj", stamped);
  await tmux.stampWorktreePath("secretproj", stamped, b.folder("secretworktree"));
  await tmux.setWindowOption("secretproj", stamped, "@manta-forge-issue", "secret/repo#1");
  assert.equal(await tmux.getWindowOption("secretproj", stamped, "@manta-forge-issue"), "secret/repo#1");
  await same("marks");
  await tmux.restampSessionId("secretproj", stamped, "ses_secretcleared");
  await tmux.renameWindow({ sessionName: "secretproj", windowIndex: stamped, newName: "secretrenamed" });
  await tmux.selectWindow({ sessionName: "secretproj", windowIndex: 1 });
  await tmux.rebaseHolder("secretproj", stamped, b.folder("secretparent"));
  await same("new chat, rename, select, re-base");
  await tmux.restoreChatWindow({ sessionName: "secretproj", windowIndex: 9, windowName: "secretrestored", cwd: dir, opencodeSessionId: "ses_secretrestored" });
  await tmux.restoreChatWindow({ createSession: true, sessionName: "secretrestoredproj", windowIndex: 4, windowName: "secretmoved", cwd: dir, opencodeSessionId: "ses_secretmoved", mantaOwned: true });
  await same("restore, with move-window");
  await tmux.renameSession({ oldName: "secretrestoredproj", newName: "secretrenamedproj" });
  await same("rename-session");
  await tmux.killWindow({ sessionName: "secretproj", windowIndex: 2 });
  await tmux.killSession("secretrenamedproj");
  await same("closes");
  const sum = b.sum();
  for (const op of OPERATIONS) assert.match(sum, new RegExp(`[=,]${op}:`), op);
  assert.match(sum, / fail=0 other=0 repaired=0 unrepaired=0 chats=4$/);
});

test("decide: a chat's tmux window killed by hand stays listed with its number, name and marks, and is repaired", async (t) => {
  const b = await decided(t);
  await tmux.stampOwner("secretproj", 2, "job");
  await tmux.stampWorktreePath("secretproj", 2, b.folder("secretworktree"));
  await tmux.setWindowOption("secretproj", 2, "@manta-forge-issue", "secret/repo#1");
  await tmux.selectWindow({ sessionName: "secretproj", windowIndex: 1 });
  const before = await b.list();
  b.sum();
  b.fake.sessions.get("secretproj").windows.delete(2);
  assert.deepEqual(await b.list(), before, "listed at once, before any repair");
  assert.deepEqual(await b.settle(), before);
  const w = b.fake.sessions.get("secretproj").windows.get(2);
  assert.equal(w.name, "secretsecond");
  assert.equal(w.active, false, "made detached");
  assert.deepEqual(w.options, { "@manta-session-id": before[0].windows[1].opencodeSessionId, "@manta-owner": "job", "@manta-worktree-path": join(b.home, "secretworktree"), "@manta-forge-issue": "secret/repo#1" });
  assert.deepEqual(b.diffs(), ["[windows] diff mode=decide origin=outside op=none kind=extra chat=1 n=1"]);
  assert.ok(b.lines.includes("[windows] repaired n=1"));
  assert.match(b.sum(), / fail=0 other=1 repaired=1 unrepaired=0 chats=2$/);
});

test("decide: the record wins over a change made by hand, logged once", async (t) => {
  const b = await decided(t);
  const before = await b.list();
  const windows = b.fake.sessions.get("secretproj").windows;
  const w = windows.get(2);
  w.name = "secrethand";
  w.options["@manta-session-id"] = "ses_secrethand";
  windows.delete(2);
  windows.set(7, w);
  assert.deepEqual(await b.settle(), before);
  await b.list();
  assert.deepEqual(b.diffs().map((l) => l.match(/kind=(\w+)/)[1]).sort(), ["chat", "moved", "name"]);
  assert.equal(windows.size, 2, "nothing repaired or opened");
  // commands still reach the window, wherever it went
  await tmux.renameWindow({ sessionName: "secretproj", windowIndex: 2, newName: "secretagain" });
  assert.equal(w.name, "secretagain");
});

test("decide: another program takes a lost chat's number: closing and renaming the chat never reaches it", async (t) => {
  const b = await decided(t);
  await chatWindow(b, "secretthird");
  await b.list();
  b.fake.sessions.get("secretproj").windows.delete(2);
  const other = b.fake.stranger("secretproj", 2);
  const untouched = structuredClone(other);
  const listed = await b.settle();
  assert.deepEqual(numbersOf(listed), [1, 2, 3]);
  assert.equal(listed[0].windows[1].name, "secretsecond", "the chat keeps the number; the other window is left out");
  assert.ok(b.lines.includes("[windows] unrepaired reason=taken n=1"));
  assert.match(b.sum(), / repaired=0 unrepaired=1 chats=3$/);
  b.fake.log.length = 0;
  await tmux.renameWindow({ sessionName: "secretproj", windowIndex: 2, newName: "secretnew" });
  await tmux.selectWindow({ sessionName: "secretproj", windowIndex: 2 });
  await tmux.stampOwner("secretproj", 2, "job");
  await tmux.rebaseHolder("secretproj", 2, b.folder("secretparent"));
  assert.equal((await b.list())[0].windows[1].name, "secretnew");
  await tmux.killWindow({ sessionName: "secretproj", windowIndex: 2 });
  assert.deepEqual(numbersOf(await b.settle()), [1, 2, 3], "the program's window shows again once the number is free");
  assert.deepEqual(b.fake.log, []);
  assert.deepEqual(b.fake.sessions.get("secretproj").windows.get(2), untouched);
});

test("decide: closing a workspace's only listed chat leaves the program sharing its session running", async (t) => {
  const b = await decided(t);
  await tmux.killWindow({ sessionName: "secretproj", windowIndex: 2 });
  await b.list();
  b.fake.sessions.get("secretproj").windows.delete(1);
  const other = b.fake.stranger("secretproj", 1);
  assert.deepEqual(numbersOf(await b.settle()), [1]);
  await tmux.killSession("secretproj");
  assert.equal(b.fake.sessions.get("secretproj").windows.get(1), other);
});

test("decide: an old window id is never used after tmux restarted", async (t) => {
  const b = await decided(t);
  b.fake.killServer();
  // the other program's windows get the ids the chats had
  const others = [b.fake.stranger("secretother", 1), b.fake.stranger("secretother", 2)];
  b.fake.stranger("secretproj", 1);
  b.fake.stranger("secretproj", 2);
  await b.settle();
  b.fake.log.length = 0;
  await tmux.renameWindow({ sessionName: "secretproj", windowIndex: 1, newName: "secretnew" });
  await tmux.killWindow({ sessionName: "secretproj", windowIndex: 2 });
  assert.deepEqual(b.fake.log, []);
  assert.deepEqual(others.map((w) => w.name), ["secretstranger", "secretstranger"]);
});

test("decide: an old id is not used when a create sees the new tmux before any listing does", async (t) => {
  const b = await decided(t);
  b.fake.killServer();
  const other = b.fake.stranger("secretproj", 5); // gets the id the first chat had
  await tmux.newWindowGetIndex("secretproj", "secretnewone", b.folder("secretfolder"));
  b.fake.log.length = 0;
  await tmux.killWindow({ sessionName: "secretproj", windowIndex: 1 });
  await tmux.settleWindowRepairs();
  assert.deepEqual(b.fake.log.filter((c) => c.startsWith("kill-window")), []);
  assert.equal(b.fake.sessions.get("secretproj").windows.get(5), other);
});

test("decide: tmux gone, then back empty: the list never shrinks, all chats are repaired, one without its folder stays listed", async (t) => {
  const b = await decided(t);
  await tmux.newSession({ name: "secretgone", cwd: b.folder("secretdeleted"), windowName: "secretlost", chatMode: true, oc });
  const before = chatsOf(await b.list());
  rmSync(join(b.home, "secretdeleted"), { recursive: true });
  b.fake.killServer();
  assert.deepEqual(chatsOf(await b.list()), before, "no server");
  await tmux.settleWindowRepairs();
  for (let i = 0; i < 3; i++) assert.deepEqual(chatsOf(await b.settle()), before);
  assert.deepEqual([...b.fake.sessions.keys()], ["secretproj"]);
  assert.deepEqual(numbersOf(await fromTmux(b)), [1, 2]);
  assert.equal(b.lines.filter((l) => l === "[windows] unrepaired reason=folder n=1").length, 1, "tried once");
  assert.match(b.sum(), / repaired=2 unrepaired=1 chats=3$/);
  assert.equal((await b.list()).find((p) => p.tmuxSession === "secretgone").mantaOwned, true);
  assert.ok((await tmux.listSessionNames()).includes("secretgone"), "its name is taken");

  // a tmux that answers with nothing
  b.fake.sessions.clear();
  assert.deepEqual(chatsOf(await b.list()), before);
  await tmux.settleWindowRepairs();
  assert.deepEqual(numbersOf(await fromTmux(b)), [1, 2]);
});

test("decide: a closed number is never given out again, after a restart and after closing the workspace too", async (t) => {
  const b = await decided(t);
  await chatWindow(b, "secretthird"); // 1, 2, 3
  await tmux.killWindow({ sessionName: "secretproj", windowIndex: 3 });
  await tmux.killWindow({ sessionName: "secretproj", windowIndex: 2 });
  await chatWindow(b, "secretfourth");
  await chatWindow(b, "secretfifth");
  assert.deepEqual(numbersOf(await b.settle()), [1, 4, 5]);
  await tmux.killWindow({ sessionName: "secretproj", windowIndex: 5 });
  await restarted(b);
  await chatWindow(b, "secretsixth");
  assert.deepEqual(numbersOf(await b.list()), [1, 4, 6]);
  await tmux.killSession("secretproj");
  await restarted(b);
  await newWorkspace(b);
  assert.deepEqual(numbersOf(await b.list()), [7]);
  await tmux.renameSession({ oldName: "secretproj", newName: "secretrenamed" });
  const again = await tmux.newWindow({ sessionName: "secretrenamed", windowName: "secretn", cwd: b.folder("secretfolder"), chatMode: true, oc });
  assert.equal(again.windowIndex, 8, "the numbers follow a rename");
  // the create path that remakes a workspace tmux lost
  b.fake.killServer();
  const remade = await tmux.newWindow({ sessionName: "secretrenamed", windowName: "secretm", cwd: b.folder("secretfolder"), chatMode: true, oc });
  assert.ok(remade.windowIndex > 8);
  assert.ok(numbersOf(await b.settle(), "secretrenamed").includes(remade.windowIndex));
});

test("decide: ten chats opened at once while another program opens windows: ten numbers, no failure", async (t) => {
  const b = await decided(t);
  let asked = 0;
  b.fake.beforeNewWindow = (session, index) => { if (++asked % 3 === 0) b.fake.stranger(session, index); };
  const made = await Promise.all(Array.from({ length: 10 }, (_, i) => chatWindow(b, `secretten${i}`)));
  b.fake.beforeNewWindow = null;
  assert.equal(new Set(made.map((m) => m.windowIndex)).size, 10);
  const listed = await b.settle();
  assert.equal(chatsOf(listed).length, 12);
  assert.equal(new Set(numbersOf(listed)).size, numbersOf(listed).length);
  assert.deepEqual(b.diffs(), []);
});

test("decide: windows without a chat opened and closed right after a Manta change appear and go, nothing logged", async (t) => {
  const b = await decided(t);
  await tmux.renameWindow({ sessionName: "secretproj", windowIndex: 1, newName: "secretnew" });
  b.fake.stranger("secretproj", 3);
  b.fake.stranger("secretother", 1);
  const shown = await b.list();
  assert.deepEqual(shown, await fromTmux(b));
  await tmux.renameWindow({ sessionName: "secretproj", windowIndex: 1, newName: "secretnewer" });
  b.fake.sessions.get("secretproj").windows.delete(3);
  b.fake.sessions.delete("secretother");
  assert.deepEqual(await b.list(), await fromTmux(b));
  assert.deepEqual(b.diffs(), []);
});

test("decide: a listing that failed or overlapped a change answers with the record and the last windows without a chat", async (t) => {
  const b = await decided(t);
  b.fake.stranger("secretother", 1);
  const before = await b.list();
  b.fake.faultLists = true;
  assert.deepEqual(await b.list(), before);
  await b.list();
  assert.equal(b.lines.filter((l) => l === "[windows] listing-failed").length, 1);
  b.fake.faultLists = false;
  let release;
  b.fake.gate = new Promise((r) => { release = r; });
  const renaming = tmux.renameWindow({ sessionName: "secretproj", windowIndex: 1, newName: "secretslow" });
  await new Promise((r) => setImmediate(r));
  b.fake.sessions.get("secretproj").windows.delete(2);
  assert.deepEqual(await b.list(), before);
  b.fake.gate = null;
  release();
  await renaming;
});

test("decide: a close or a rename that timed out but happened is not undone", async (t) => {
  const b = await decided(t);
  b.fake.timeoutNext = "kill-window";
  await tmux.killWindow({ sessionName: "secretproj", windowIndex: 2 });
  assert.deepEqual(numbersOf(await b.settle()), [1], "the closed chat does not come back");
  assert.deepEqual(numbersOf(await fromTmux(b)), [1]);
  b.fake.timeoutNext = "rename-window";
  await assert.rejects(tmux.renameWindow({ sessionName: "secretproj", windowIndex: 1, newName: "secretlate" }), /timed out/);
  assert.equal((await b.settle())[0].windows[0].name, "secretlate");
  // one that did not happen leaves the chat as it was
  b.fake.failNext = "kill-window";
  await tmux.killWindow({ sessionName: "secretproj", windowIndex: 1 });
  assert.deepEqual(numbersOf(await b.settle()), [1]);
  b.fake.failNext = "rename-window";
  await assert.rejects(tmux.renameWindow({ sessionName: "secretproj", windowIndex: 1, newName: "secretnope" }), /rename-window failed/);
  assert.equal((await b.settle())[0].windows[0].name, "secretlate");
});

test("decide: another version ran in between: its result is kept; with an empty tmux the record is", async (t) => {
  const b = await decided(t);
  await b.store.flush();
  // the other version closed one chat, renamed one and opened one
  tmux.setWindowsShadow(null);
  await tmux.killWindow({ sessionName: "secretproj", windowIndex: 2 });
  await tmux.renameWindow({ sessionName: "secretproj", windowIndex: 1, newName: "secretthen" });
  await chatWindow(b, "secretadded");
  const theirs = await b.list();
  writeFileSync(b.topology, JSON.stringify(snapshotFrom(theirs, Date.now() + 60_000)));
  b.lines.length = 0;
  b.start();
  assert.deepEqual(await b.settle(), theirs);
  assert.deepEqual(b.lines, ["[windows] start imported=2", "[windows] start decide chats=2 diffs=0"]);

  await b.store.flush();
  writeFileSync(b.topology, JSON.stringify({ version: 1, capturedAt: Date.now() + 120_000, sessions: [] }));
  b.fake.sessions.clear();
  b.start();
  assert.deepEqual(chatsOf(await b.settle()), chatsOf(theirs));
});

test("decide: an older topology.json leaves the record in charge", async (t) => {
  const b = await decided(t);
  const before = await b.list();
  b.fake.sessions.get("secretproj").windows.get(1).name = "secrethand";
  writeFileSync(b.topology, JSON.stringify(snapshotFrom(await fromTmux(b), 1)));
  assert.deepEqual(await restarted(b), before);
});

test("decide: a version 1 file is used, and ids and numbers come from the first listing", async (t) => {
  const b = await seeded(t);
  const before = await b.list();
  await b.store.flush();
  assert.equal(JSON.parse(readFileSync(b.file, "utf8")).version, 1);
  b.fake.sessions.get("secretproj").windows.get(2).name = "secrethand";
  b.store = createWindowsStore({ path: b.file, log: b.log, mode: "decide", topologyPath: join(b.home, "none.json") });
  tmux.setWindowsShadow(b.store);
  b.lines.length = 0;
  assert.deepEqual(chatsOf(await b.list()), chatsOf(before));
  assert.equal(b.lines.at(-1), "[windows] start decide chats=2 diffs=1");
  await b.store.flush();
  const doc = JSON.parse(readFileSync(b.file, "utf8"));
  assert.equal(doc.version, 2);
  assert.deepEqual(doc.next, { secretproj: 3 });
  assert.ok(doc.workspaces[0].windows.every((w) => w.id && w.idAt));
});

test("decide: a broken file is kept as .bad and tmux imported; a full disk and a throwing store leave the actions working", async (t) => {
  const b = await decided(t);
  const before = await b.list();
  await b.store.flush();
  writeFileSync(b.file, "{ broken");
  assert.deepEqual(await restarted(b), before);
  assert.equal(readFileSync(`${b.file}.bad`, "utf8"), "{ broken");
  assert.deepEqual(b.lines, ["[windows] start unreadable", "[windows] start imported=2", "[windows] start decide chats=2 diffs=0"]);

  await b.store.flush();
  b.start({ write: async () => { throw Object.assign(new Error("secret full"), { code: "ENOSPC" }); } });
  await b.list();
  await tmux.renameWindow({ sessionName: "secretproj", windowIndex: 1, newName: "secretfull" });
  assert.equal((await b.list())[0].windows[0].name, "secretfull");

  await b.store.flush();
  b.start({ realpath: boom });
  await b.list();
  await chatWindow(b, "secretafter");
  assert.equal(b.store.broken, true);
  await tmux.renameWindow({ sessionName: "secretproj", windowIndex: 1, newName: "secretbroken" });
  assert.deepEqual(await b.list(), await fromTmux(b));
  assert.equal(b.lines.filter((l) => l === "[windows] off reason=error").length, 1);
});

test("the switch: shadow to decide waits for a listing without a chat difference; back lets tmux decide; off deletes", async (t) => {
  const b = await box(t, { on: false });
  await newWorkspace(b);
  await chatWindow(b, "secretsecond");
  let setting = "shadow";
  let store = null;
  const trial = createWindowsTrial({
    configGet: async () => ({ windowsStore: setting }),
    setShadow: (s) => { store = s; tmux.setWindowsShadow(s); },
    path: b.file, log: b.log,
    createStore: (o) => createWindowsStore({ ...o, topologyPath: join(b.home, "none.json") }),
  });
  await trial.tick();
  await b.list();
  setting = "decide";
  await trial.tick();
  assert.equal(store.deciding, false);
  b.fake.sessions.get("secretproj").windows.get(2).options["@manta-session-id"] = "ses_secrethand";
  await b.list();
  assert.equal(store.deciding, false, "a chat differs: not yet");
  await b.list();
  assert.equal(store.deciding, true);
  assert.equal(b.lines.at(-1), "[windows] start decide chats=2 diffs=0");

  setting = "shadow";
  await trial.tick();
  assert.equal(store.deciding, false);
  b.fake.sessions.get("secretproj").windows.delete(2);
  b.fake.log.length = 0;
  assert.deepEqual(numbersOf(await b.list()), [1]);
  await tmux.settleWindowRepairs();
  assert.deepEqual(b.fake.log, []);
  await store.flush();
  assert.equal(JSON.parse(readFileSync(b.file, "utf8")).version, 1);

  setting = "off";
  await trial.tick();
  assert.equal(existsSync(b.file), false);
});

// last: it reads what every test above logged
test("no log line holds a workspace name, window name, folder or chat id", () => {
  assert.ok(EVERY_LINE.length > 20);
  const bad = EVERY_LINE.filter((l) => /secret|ses_|handoff-|\/tmp|windows-store-/.test(l));
  assert.deepEqual(bad, []);
});
