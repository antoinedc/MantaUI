// windowsStore.mjs — the box's own record of workspaces and windows, kept beside tmux (remove tmux, step 1).
//
// The record is built from Manta's OWN changes (tmux.mjs tells it each one once tmux has accepted it), never by copying a
// listing: each real listing is compared with it, differences are logged, and the record then takes tmux's version. tmux
// decides everything; nothing reads this record. Off unless box config `windowsStore` is "shadow".
// Notes: docs/repo-notes/windows-store.md. Contract: docs/superpowers/specs/2026-12-26-remove-tmux.md, "Step 1: design".
import { readFileSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { statePath } from "../shared/paths.mjs";
import { writeJsonAtomic } from "./jsonStore.mjs";

const VERSION = 1;
const SUM_EVERY_MS = 60 * 60_000;
const PLACEHOLDER_COMMANDS = new Set(["sh", "sleep"]);
const OPTIONS = {
  "@manta-session-id": { field: "chatId", op: "set-chat", read: (v) => v || null },
  "@manta-worktree-path": { field: "worktree", op: "set-worktree", read: (v) => v || null },
  "@manta-owner": { field: "owner", op: "set-owner", read: readOwner },
  "@manta-view-armed": { field: "armed", op: "set-armed", read: (v) => String(v).trim() === "1" },
  "@manta-forge-issue": { field: "issue", op: "set-issue", read: (v) => v || null },
};

/** Every `op` word a `sum` line can carry (the gate script names the ones it never saw). */
export const OPERATIONS = [
  "new-session", "new-window", "chat-window", "move-window", "set-chat", "new-chat", "set-worktree", "set-owner", "set-armed",
  "set-issue", "rename-window", "rename-session", "kill-window", "kill-session", "select-window", "rebase", "own", "disown",
];

// A change made by hand can close or rename a window; it never does any of these.
const HAND_MADE_NEVER = new Set(["moved", "chat", "folder", "owner", "worktree", "armed", "issue", "owned", "missing"]);

/** Does a difference count against the gate? The table in the spec; the active window never does. */
export function isFailingDiff(origin, kind, chat) {
  if (kind === "active") return false;
  if (origin === "manta" || origin === "start") return true;
  return origin === "outside" && chat && HAND_MADE_NEVER.has(kind);
}

// The same mapping as tmux.mjs `resolveOwner` (tmux.mjs imports nothing from here, and this imports nothing from it).
function readOwner(raw) {
  const v = String(raw ?? "").trim();
  return v === "job" || v === "view" ? v : "user";
}

const withoutDeleted = (folder) => String(folder ?? "").replace(/ \(deleted\)$/, "");
const hasChat = (workspace) => workspace.windows.some((w) => w.chatId);
const countChats = (workspaces) => workspaces.reduce((n, ws) => n + ws.windows.filter((w) => w.chatId).length, 0);
const countWindows = (workspaces) => workspaces.reduce((n, ws) => n + ws.windows.length, 0);
const flatten = (workspaces) => workspaces.flatMap((ws) => ws.windows.map((window) => ({ workspace: ws.name, window })));

// ---------- a listing → the record's shape ----------

/**
 * `projects` is what parseSessions made of the listing (before the install folder is filtered out); the raw outputs carry
 * the three fields only this needs: the session's `#{start_time}`, the window's forge issue and its running command.
 */
function readListing(projects, sessStdout, winStdout) {
  const startedAt = sessStdout.split("\n").map((l) => Number(l.split("\t")[3])).find((n) => n > 0) ?? null;
  const extra = new Map();
  for (const line of winStdout.split("\n")) {
    const f = line.split("\t");
    if (f.length > 10) extra.set(`${f[0]}\t${f[1]}`, { issue: f[9] || null, command: f[10] });
  }
  const workspaces = projects.map((p) => ({
    name: p.tmuxSession,
    path: p.startPath ?? null,
    owned: p.mantaOwned === true,
    windows: p.windows.map((w) => {
      const { issue = null, command = "" } = extra.get(`${p.tmuxSession}\t${w.index}`) ?? {};
      return {
        index: w.index,
        name: w.name,
        folder: withoutDeleted(w.paneCurrentPath),
        chatId: w.opencodeSessionId,
        worktree: w.worktreePath,
        owner: w.owner,
        armed: w.viewArmed === true,
        issue,
        active: w.active,
        placeholder: PLACEHOLDER_COMMANDS.has(command),
      };
    }),
  }));
  return { startedAt, workspaces };
}

// ---------- compare ----------

/**
 * The differences between the record and a listing, plus the pairs matched. A window is matched by place and chat id,
 * then by chat id alone (it moved), then by place alone (its chat changed).
 */
function compare(record, live) {
  const left = [];
  const right = new Set(flatten(live));
  const pairs = [];
  const samePlace = (a, b) => a.workspace === b.workspace && a.window.index === b.window.index;
  // almost every window matches by place and chat id: looked up, so the usual listing costs one pass
  const places = new Map([...right].map((r) => [`${r.workspace}\t${r.window.index}`, r]));
  for (const a of flatten(record)) {
    const b = places.get(`${a.workspace}\t${a.window.index}`);
    if (right.has(b) && a.window.chatId === b.window.chatId) {
      pairs.push([a, b]);
      right.delete(b);
    } else left.push(a);
  }
  const take = (matches) => {
    for (let i = left.length - 1; i >= 0; i--) {
      for (const r of right) {
        if (!matches(left[i], r)) continue;
        pairs.push([left[i], r]);
        right.delete(r);
        left.splice(i, 1);
        break;
      }
    }
  };
  take((a, b) => a.window.chatId !== null && a.window.chatId === b.window.chatId);
  take(samePlace);

  const diffs = [];
  let stale = false; // something not compared changed (a shell's name or folder): the record still takes it
  const differ = (kind, chat) => diffs.push({ kind, chat: Boolean(chat) });
  for (const [a, b] of pairs) {
    const was = a.window;
    const is = b.window;
    const chat = was.chatId || is.chatId;
    if (a.workspace !== b.workspace) differ("workspace", chat);
    if (was.index !== is.index) differ("moved", chat);
    if (was.chatId !== is.chatId) differ("chat", chat);
    // a shell renames itself and changes folder on its own: only the placeholder's are Manta's
    if (was.placeholder && was.name !== is.name) differ("name", chat);
    if (was.placeholder && withoutDeleted(was.folder) !== is.folder) differ("folder", chat);
    if (was.name !== is.name || was.folder !== is.folder) stale = true;
    for (const kind of ["owner", "worktree", "armed", "issue", "active"]) if (was[kind] !== is[kind]) differ(kind, chat);
  }
  for (const { window } of left) differ("extra", window.chatId);
  for (const { window } of right) differ("missing", window.chatId);
  for (const ws of record) {
    const other = live.find((x) => x.name === ws.name);
    if (!other) continue;
    const chat = hasChat(ws) || hasChat(other);
    if (ws.owned !== other.owned) differ("owned", chat);
    if (ws.path !== other.path) differ("workspace", chat);
  }
  return { diffs, pairs, stale };
}

/** The listing as the new record. `placeholder` is Manta's own knowledge: a window already recorded keeps it. */
function adopt(live, pairs) {
  const known = new Map(pairs.map(([a, b]) => [b.window, a.window.placeholder]));
  return live.map((ws) => ({ ...ws, windows: ws.windows.map((w) => ({ ...w, placeholder: known.get(w) ?? w.placeholder })) }));
}

/** `[{kind, chat}]` → one entry per kind and chat flag, with its count. */
function grouped(diffs) {
  const groups = new Map();
  for (const { kind, chat } of diffs) {
    const key = `kind=${kind} chat=${chat ? 1 : 0}`;
    const g = groups.get(key) ?? { kind, chat, n: 0, key };
    g.n++;
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => a.key.localeCompare(b.key));
}

// ---------- the store ----------

/**
 * The trial's record. Every method catches its own errors: the first unexpected one logs `off reason=error`, deletes the
 * file and turns the store off for good (`broken`), so it can never fail or delay an action.
 */
export function createWindowsStore({
  path = statePath("windows.json"),
  log = (line) => console.log(line),
  write = writeJsonAtomic,
  realpath = realpathSync,
} = {}) {
  let record = null; // { version, tmuxStartedAt, workspaces } — null until imported or loaded
  let off = false;
  let broken = false;
  let fromDisk = false; // loaded from the file and not compared yet: the next comparison is origin "start"
  // what happened since the last comparison
  let changed = false;
  let failedCommand = false;
  let lastOp = "none";
  // changes in flight, and how many ever started: a listing that overlaps one is not compared
  let running = 0;
  let started = 0;
  let held = null; // the differences last logged while the record was kept over an empty tmux
  // the `sum` line
  let counts = emptyCounts();
  // saving: one write running, one waiting, the newest content wins
  let lastContent = null;
  let waiting = null;
  let writing = null;
  let saveFailureLogged = false;
  let removal = null;

  function emptyCounts() {
    return { compared: 0, skipped: 0, saves: 0, saveFailed: 0, ops: new Map(), fail: 0, other: 0 };
  }

  function breakDown() {
    off = broken = true;
    waiting = null;
    log("[windows] off reason=error");
    removal = remove();
  }

  function safely(fn) {
    if (off) return undefined;
    try {
      return fn();
    } catch {
      breakDown();
      return undefined;
    }
  }

  /** Wait for the write in flight, then delete the file: the store is off. */
  async function remove() {
    try {
      await writing;
      await rm(path, { force: true });
    } catch (e) {
      log(`[windows] delete-failed code=${e?.code ?? "unknown"}`);
    }
  }

  function save() {
    const sorted = [...record.workspaces]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((ws) => ({ ...ws, windows: [...ws.windows].sort((a, b) => a.index - b.index) }));
    const content = JSON.stringify({ ...record, workspaces: sorted });
    // the newest content wins over one still waiting, also when it equals what is being written
    if (content === lastContent) {
      waiting = null;
      return;
    }
    waiting = content;
    writing ??= drain();
  }

  async function drain() {
    await null; // changes made in the same turn share one write
    while (waiting !== null && !off) {
      const content = waiting;
      waiting = null;
      lastContent = content;
      try {
        await write(path, content, { mode: 0o600, flush: true });
        counts.saves++;
      } catch (e) {
        // not retried until the content changes again
        counts.saveFailed++;
        if (!saveFailureLogged) log(`[windows] save-failed code=${e?.code ?? "unknown"}`);
        saveFailureLogged = true;
      }
    }
    writing = null;
  }

  function load() {
    let text;
    try {
      text = readFileSync(path, "utf-8");
    } catch (e) {
      if (e?.code === "ENOENT") return; // first run: the next listing is imported
      throw e;
    }
    const doc = JSON.parse(text);
    if (doc?.version !== VERSION || !Array.isArray(doc.workspaces)) throw new Error("not a windows record");
    record = doc;
    lastContent = text;
    fromDisk = true;
  }

  // ---------- Manta's own changes ----------

  const workspaceOf = (name) => record.workspaces.find((ws) => ws.name === name);
  const windowOf = (workspace, index) => workspaceOf(workspace)?.windows.find((w) => w.index === Number(index));

  function dropWindow(ws, window) {
    ws.windows.splice(ws.windows.indexOf(window), 1);
    // closing the last window removes the workspace, as in tmux
    if (ws.windows.length === 0) record.workspaces.splice(record.workspaces.indexOf(ws), 1);
  }

  function activate(ws, window) {
    for (const w of ws.windows) w.active = w === window;
  }

  function addWindow(ws, { index, name, cwd, placeholder, chatId = null }) {
    const window = {
      index: Number(index), name: name ?? "", folder: realpath(cwd), chatId, worktree: null, owner: "user",
      armed: false, issue: null, active: false, placeholder: Boolean(placeholder),
    };
    ws.windows = ws.windows.filter((w) => w.index !== window.index);
    ws.windows.push(window);
    activate(ws, window);
  }

  /** Apply one accepted tmux change to the record; returns the `op` word it counts as. */
  function apply(c) {
    switch (c.op) {
      case "new-session": {
        // "made by Manta" follows add/removeOwnedSession, so a replaced entry keeps it
        const owned = workspaceOf(c.workspace)?.owned ?? false;
        const ws = { name: c.workspace, path: c.cwd, owned, windows: [] };
        record.workspaces = [...record.workspaces.filter((x) => x.name !== c.workspace), ws];
        addWindow(ws, c);
        return c.op;
      }
      case "new-window":
      case "chat-window": {
        const ws = workspaceOf(c.workspace);
        if (ws) addWindow(ws, c);
        return c.op;
      }
      case "move-window": {
        const window = windowOf(c.workspace, c.from);
        if (window) window.index = Number(c.index);
        return c.op;
      }
      case "set-option": {
        const option = OPTIONS[c.option];
        if (!option) return c.op;
        const window = windowOf(c.workspace, c.index);
        const value = option.read(c.value);
        const replaced = option.field === "chatId" && window?.chatId && window.chatId !== value;
        if (window) window[option.field] = value;
        return replaced ? "new-chat" : option.op;
      }
      case "rename-window": {
        const window = windowOf(c.workspace, c.index);
        if (window) window.name = c.name;
        return c.op;
      }
      case "rename-session": {
        const ws = workspaceOf(c.from);
        if (ws) ws.name = c.to;
        return c.op;
      }
      case "kill-window": {
        const window = windowOf(c.workspace, c.index);
        if (window) dropWindow(workspaceOf(c.workspace), window);
        return c.op;
      }
      case "kill-session":
        record.workspaces = record.workspaces.filter((ws) => ws.name !== c.workspace);
        return c.op;
      case "select-window": {
        const window = windowOf(c.workspace, c.index);
        if (window) activate(workspaceOf(c.workspace), window);
        return c.op;
      }
      case "rebase": {
        const window = windowOf(c.workspace, c.index);
        if (window) Object.assign(window, { folder: realpath(c.cwd), placeholder: true });
        return c.op;
      }
      case "own":
      case "disown": {
        const ws = workspaceOf(c.workspace);
        if (ws) ws.owned = c.op === "own";
        return c.op;
      }
      default:
        return c.op;
    }
  }

  /**
   * Run one change: counted as running, then applied once `command` succeeded. A failed command is not applied, is
   * remembered, and its error is rethrown untouched. `change(result)` describes what was done.
   */
  async function mirror(command, change) {
    running++;
    started++;
    let result;
    try {
      result = await command();
    } catch (e) {
      running--;
      failedCommand = true;
      throw e;
    }
    safely(() => {
      if (!record) return; // not imported yet: the import reads it from tmux
      const op = apply(change(result));
      changed = true;
      lastOp = op;
      counts.ops.set(op, (counts.ops.get(op) ?? 0) + 1);
      save();
    });
    running--;
    return result;
  }

  // ---------- tmux's listings ----------

  /** Taken when a listing begins; handed back to `listed`. */
  function listingStarts() {
    return { running, started };
  }

  /** Compare one real listing (never a failed or swallowed one) with the record, then take tmux's version. */
  function listed(token, projects, sessStdout, winStdout) {
    safely(() => {
      if (token.running > 0 || token.started !== started) {
        counts.skipped++;
        return;
      }
      const live = readListing(projects, sessStdout, winStdout);
      if (!record) {
        record = { version: VERSION, tmuxStartedAt: live.startedAt, workspaces: live.workspaces };
        log(`[windows] start imported=${countWindows(live.workspaces)}`);
        settle();
        save();
        return;
      }
      const restarted = live.startedAt !== null && record.tmuxStartedAt !== null && live.startedAt !== record.tmuxStartedAt;
      const origin = restarted ? "tmux-restart" : fromDisk ? "start" : failedCommand ? "failed-command" : changed ? "manta" : "outside";
      const { diffs, pairs, stale } = compare(record.workspaces, live.workspaces);
      const groups = grouped(diffs);
      // never empty over full: chats that Manta didn't close stay recorded
      const keep = countChats(live.workspaces) === 0 && countChats(record.workspaces) > 0;
      const signature = groups.map((g) => `${g.key} n=${g.n}`).join(",");
      if (signature !== held) {
        const op = origin === "manta" ? lastOp : "none";
        for (const g of groups) {
          log(`[windows] diff origin=${origin} op=${op} ${g.key} n=${g.n}`);
          counts[isFailingDiff(origin, g.kind, g.chat) ? "fail" : "other"] += g.n;
        }
      }
      held = keep && diffs.length ? signature : null;
      counts.compared++;
      if (fromDisk) log(`[windows] start compared=${countWindows(live.workspaces)} diffs=${diffs.length}`);
      settle();
      // nothing to take and nothing to write on the usual listing
      const startedAt = live.startedAt ?? record.tmuxStartedAt;
      if (!keep && (diffs.length || stale || startedAt !== record.tmuxStartedAt)) {
        record = { version: VERSION, tmuxStartedAt: startedAt, workspaces: adopt(live.workspaces, pairs) };
        save();
      }
    });
  }

  function settle() {
    fromDisk = changed = failedCommand = false;
    lastOp = "none";
  }

  /** The hourly line: what happened since the last one. */
  function sum() {
    safely(() => {
      const c = counts;
      counts = emptyCounts();
      const ops = [...c.ops].map(([op, n]) => `${op}:${n}`).join(",");
      log(`[windows] sum compared=${c.compared} skipped=${c.skipped} saves=${c.saves} saveFailed=${c.saveFailed} ops=${ops} fail=${c.fail} other=${c.other}`);
    });
  }

  /** Waits for the write running and the one waiting (and, once it broke, for the file to go). */
  async function flush() {
    await writing;
    await removal;
  }

  /** Turned off by the setting: no more work, and the file goes. */
  async function close() {
    off = true;
    waiting = null;
    await remove();
  }

  safely(load);
  return { mirror, listingStarts, listed, sum, flush, close, get broken() { return broken; } };
}

// ---------- the switch ----------

/**
 * Turns the trial on and off from the box config (`windowsStore: "shadow"` is on, anything else off). `tick` runs at boot
 * and once a minute; off deletes the file, also at a boot with it off. A store that broke stays off until a restart.
 */
export function createWindowsTrial({
  configGet,
  setShadow,
  path = statePath("windows.json"),
  log = (line) => console.log(line),
  now = Date.now,
  createStore = createWindowsStore,
}) {
  let store = null;
  let cleared = false; // the file is already gone
  let broken = false;
  let lastSum = 0;

  async function tick() {
    if (broken) return;
    try {
      const on = (await configGet())?.windowsStore === "shadow";
      if (store?.broken) {
        broken = true;
        store = null;
        setShadow(null);
      } else if (on && !store) {
        store = createStore({ path, log });
        cleared = false;
        lastSum = now();
        setShadow(store);
      } else if (on && now() - lastSum >= SUM_EVERY_MS) {
        lastSum = now();
        store.sum();
      } else if (!on && store) {
        setShadow(null);
        const closing = store;
        store = null;
        cleared = true;
        log("[windows] off reason=config");
        await closing.close();
      } else if (!on && !cleared) {
        await rm(path, { force: true });
        cleared = true;
      }
    } catch {
      broken = true;
      store = null;
      setShadow(null);
      log("[windows] off reason=error");
    }
  }

  /** On a normal stop: the last `sum` line, then the pending write. */
  async function flush() {
    if (!store || store.broken) return;
    store.sum();
    await store.flush();
  }

  return { tick, flush };
}
