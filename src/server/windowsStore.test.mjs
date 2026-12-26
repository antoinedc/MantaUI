// The trial record beside tmux (windowsStore.mjs), driven through tmux.mjs with a fake tmux that keeps real state: what
// is asserted is the log, the file and what the tmux functions return.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import * as tmux from "./tmux.mjs";
import { createWindowsStore, createWindowsTrial } from "./windowsStore.mjs";
import { writeJsonAtomic } from "./jsonStore.mjs";
import { chainFake } from "./fixtures/tmuxChainFake.mjs";

// every line any test logs, checked at the end for names
const EVERY_LINE = [];

/** A tmux that holds sessions and windows and answers the commands tmux.mjs runs. */
function fakeTmux() {
  const sessions = new Map(); // name → { path, windows: Map index → window }
  const f = { sessions, startTime: 1000, down: false, failNext: null, gate: null, commands: [] };
  const window = (cwd, name, command) => ({ name: name ?? command ?? "bash", cwd, command, options: {}, active: false });
  const commandOf = (args) => (args.includes("sh") ? "sleep" : "bash");
  const flag = (c, x) => (c.includes(x) ? c[c.indexOf(x) + 1] : undefined);
  const sessionOf = (name) => {
    const s = sessions.get(name);
    if (!s) throw new Error(`tmux exited 1: can't find session: ${name}`);
    return s;
  };
  // "name:3", "name:=window-name", "=name:" (no window)
  const target = (t) => {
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

  f.transport = chainFake(async (cmd, args) => {
    const [verb] = args;
    if (verb.startsWith("list-") || verb === "show-window-options") {
      if (f.down) throw new Error("tmux exited 1: no server running on /tmp/fake");
    } else {
      f.commands.push(verb);
      if (f.gate) await f.gate;
      if (f.failNext === verb) { f.failNext = null; throw new Error(`tmux exited 1: ${verb} failed`); }
    }
    let stdout = "";
    if (verb === "list-sessions") {
      for (const [name, s] of sessions) stdout += `${expand(flag(args, "-F"), { session_name: name, session_path: s.path, start_time: String(f.startTime) })}\n`;
    } else if (verb === "list-windows") {
      for (const [name, s] of sessions) {
        for (const [index, w] of [...s.windows].sort((a, b) => a[0] - b[0])) {
          stdout += `${expand(flag(args, "-F"), { session_name: name, window_index: String(index), window_name: w.name, window_active: w.active, pane_current_path: w.cwd, pane_current_command: w.command, ...w.options })}\n`;
        }
      }
    } else if (verb === "new-session") {
      const name = flag(args, "-s");
      if (sessions.has(name)) throw new Error(`tmux exited 1: duplicate session: ${name}`);
      const w = window(realpathSync(flag(args, "-c")), flag(args, "-n"), commandOf(args));
      w.active = true;
      sessions.set(name, { path: flag(args, "-c"), windows: new Map([[1, w]]) });
      stdout = "1\n";
    } else if (verb === "new-window") {
      const { s, index: wanted } = target(flag(args, "-t"));
      const index = wanted ?? nextIndex(s);
      if (s.windows.has(index)) throw new Error("tmux exited 1: create window failed: index in use");
      const w = window(realpathSync(flag(args, "-c")), flag(args, "-n"), commandOf(args));
      s.windows.set(index, w);
      activate(s, w);
      stdout = args.includes("-P") ? `${index}\n` : "";
    } else if (verb === "set-window-option") {
      const { w } = windowAt(flag(args, "-t"));
      w.options[args.at(-2)] = args.at(-1);
    } else if (verb === "rename-window") {
      windowAt(flag(args, "-t")).w.name = args.at(-1);
    } else if (verb === "rename-session") {
      const s = sessionOf(flag(args, "-t"));
      sessions.delete(flag(args, "-t"));
      sessions.set(args.at(-1), s);
    } else if (verb === "kill-window") {
      const { s, sessionName, index } = windowAt(flag(args, "-t"));
      const wasActive = s.windows.get(index).active;
      s.windows.delete(index);
      if (s.windows.size === 0) sessions.delete(sessionName);
      else if (wasActive) activate(s, [...s.windows.values()][0]);
    } else if (verb === "kill-session") {
      sessionOf(flag(args, "-t"));
      sessions.delete(flag(args, "-t"));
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
    return { stdout };
  });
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

// last: it reads what every test above logged
test("no log line holds a workspace name, window name, folder or chat id", () => {
  assert.ok(EVERY_LINE.length > 20);
  const bad = EVERY_LINE.filter((l) => /secret|ses_|handoff-|\/tmp|windows-store-/.test(l));
  assert.deepEqual(bad, []);
});
