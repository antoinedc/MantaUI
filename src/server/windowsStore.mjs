// windowsStore.mjs — the box's own record of workspaces and windows, kept beside tmux (remove tmux, steps 1 and 2).
//
// The record is built from Manta's OWN changes (tmux.mjs tells it each one once tmux has accepted it) and each real listing is
// compared with it. Box config `windowsStore`: "shadow" — tmux decides, the record takes tmux's version after logging the
// differences; "decide" — chats come from the record, windows without a chat from tmux, and a chat that lost its window gets
// one again (tmux.mjs does the tmux side); anything else — off.
// Notes: docs/repo-notes/windows-store.md. Contract: docs/superpowers/specs/2026-12-26-remove-tmux.md and
// 2026-12-27-remove-tmux-step-2-brief.md.
import { copyFileSync, readFileSync, realpathSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { statePath } from "../shared/paths.mjs";
import { writeJsonAtomic } from "./jsonStore.mjs";

const VERSION = 1; // written in "shadow", so the file stays what the previous version reads
const DECIDE_VERSION = 2; // adds tmux window ids, the next number per workspace and when it was saved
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

// run for every window of every listing: no regular expression
const DELETED = " (deleted)";
const withoutDeleted = (folder) => {
  const path = String(folder ?? "");
  return path.endsWith(DELETED) ? path.slice(0, -DELETED.length) : path;
};
const hasChat = (workspace) => workspace.windows.some((w) => w.chatId);
const countChats = (workspaces) => workspaces.reduce((n, ws) => n + ws.windows.filter((w) => w.chatId).length, 0);
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0); // tmux's own order of session names
const serverKey = (startTime, pid) => `${startTime}/${pid}`;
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

/** What one matched pair (record, tmux) differs in. */
function differences(a, b) {
  const was = a.window;
  const is = b.window;
  const kinds = [];
  if (a.workspace !== b.workspace) kinds.push("workspace");
  if (was.index !== is.index) kinds.push("moved");
  if (was.chatId !== is.chatId) kinds.push("chat");
  // a shell renames itself and changes folder on its own: only the placeholder's are Manta's
  if (was.placeholder && was.name !== is.name) kinds.push("name");
  if (was.placeholder && withoutDeleted(was.folder) !== is.folder) kinds.push("folder");
  // written out: a loop over the names costs more than the rest of this, and every window goes through it
  if (was.owner !== is.owner) kinds.push("owner");
  if (was.worktree !== is.worktree) kinds.push("worktree");
  if (was.armed !== is.armed) kinds.push("armed");
  if (was.issue !== is.issue) kinds.push("issue");
  if (was.active !== is.active) kinds.push("active");
  return kinds;
}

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
    for (const kind of differences(a, b)) differ(kind, chat);
    if (was.name !== is.name || was.folder !== is.folder) stale = true;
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

// ---------- "decide": the record's side of a listing ----------

/** Each listed window in the record's shape, with tmux's id and the parsed window it came from. */
function liveWindows(projects, winStdout) {
  const extra = new Map();
  for (const line of winStdout.split("\n")) {
    const f = line.split("\t");
    if (f.length > 11) extra.set(`${f[0]}\t${f[1]}`, { issue: f[9] || null, command: f[10], id: f[11] || null });
  }
  return projects.flatMap((p) => p.windows.map((raw) => {
    const { issue = null, command = "", id = null } = extra.get(`${p.tmuxSession}\t${raw.index}`) ?? {};
    return {
      workspace: p.tmuxSession,
      id,
      raw,
      window: {
        index: raw.index, name: raw.name, folder: withoutDeleted(raw.paneCurrentPath), chatId: raw.opencodeSessionId,
        worktree: raw.worktreePath, owner: raw.owner, armed: raw.viewArmed === true, issue, active: raw.active,
        placeholder: PLACEHOLDER_COMMANDS.has(command),
      },
    };
  }));
}

/** A recorded window in the shape `listProjects` returns. */
function listedWindow(w) {
  return {
    index: w.index, name: w.name, active: w.active, paneCurrentPath: w.folder, opencodeSessionId: w.chatId,
    worktreePath: w.worktree, owner: w.owner, ...(w.armed ? { viewArmed: true } : {}),
  };
}

function listedProject(name, attached, startPath, windows, owned) {
  const sorted = windows.sort((a, b) => a.index - b.index);
  return {
    tmuxSession: name, attached, ...(startPath ? { startPath } : {}), windows: sorted, mantaOwned: owned,
    defaultCwd: sorted[0]?.paneCurrentPath ?? "~",
  };
}

/** The chats of a set of workspaces as comparable lines: workspace, number, name, chat id. */
const chatLines = (entries) => entries.map(([workspace, index, name, chatId]) => `${workspace}\t${index}\t${name}\t${chatId}`).sort().join("\n");

// ---------- the store ----------

/**
 * The record. Every method catches its own errors: the first unexpected one logs `off reason=error`, deletes the
 * file and turns the store off for good (`broken`), so it can never fail or delay an action.
 */
export function createWindowsStore({
  path = statePath("windows.json"),
  log = (line) => console.log(line),
  write = writeJsonAtomic,
  realpath = realpathSync,
  mode = "shadow",
  topologyPath = statePath("topology.json"),
  now = Date.now,
} = {}) {
  let record = null; // { version, tmuxStartedAt, workspaces } — null until imported or loaded
  // "decide" only
  let deciding = mode === "decide";
  let pending = false; // shadow → decide: waiting for a listing without a chat difference
  let validated = false; // a listing was taken by this process: window ids can be trusted
  let server = null; // the tmux server (start time and pid) the last listing or create came from
  let lastServer = null;
  let outdated = null; // topology.json's chats when another version ran since the record was saved
  let attached = new Set(); // workspaces with a client attached, as last listed
  let hidden = new Set(); // workspaces where a window without a chat sits on a chat's number
  let listingFailed = false;
  let lastInput = null; // what the last listing was built from: unchanged, the record can't differ and isn't saved
  const flags = new WeakMap(); // window → { lost, failed, suspect, reported, session }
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
    return { compared: 0, skipped: 0, saves: 0, saveFailed: 0, ops: new Map(), fail: 0, other: 0, repaired: 0 };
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
    // `savedAt` says when the content last changed, so it is left out of the comparison
    const content = JSON.stringify({ ...record, savedAt: undefined, workspaces: sorted });
    // the newest content wins over one still waiting, also when it equals what is being written
    if (content === lastContent) {
      waiting = null;
      return;
    }
    waiting = { content, text: deciding ? JSON.stringify({ ...record, savedAt: now(), workspaces: sorted }) : content };
    writing ??= drain();
  }

  async function drain() {
    await null; // changes made in the same turn share one write
    while (waiting !== null && !off) {
      const { content, text } = waiting;
      waiting = null;
      lastContent = content;
      try {
        await write(path, text, { mode: 0o600, flush: true });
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
    let doc;
    try {
      doc = JSON.parse(readFileSync(path, "utf-8"));
      if (![VERSION, DECIDE_VERSION].includes(doc?.version) || !Array.isArray(doc.workspaces) || doc.workspaces.some((ws) => !Array.isArray(ws?.windows))) {
        throw new Error("not a windows record");
      }
    } catch (e) {
      if (e?.code === "ENOENT") return; // first run: the next listing is imported
      if (!deciding) throw e;
      // keep what was there for a person to look at, and import from tmux
      if (e?.code === undefined) copyFileSync(path, `${path}.bad`);
      log("[windows] start unreadable");
      return;
    }
    record = doc;
    fromDisk = true;
    if (deciding) {
      outdated = newerTopology(doc.savedAt ?? statSync(path).mtimeMs);
      record = { version: DECIDE_VERSION, tmuxStartedAt: doc.tmuxStartedAt ?? null, next: doc.next ?? {}, workspaces: doc.workspaces };
      for (const { workspace, window } of flatten(record.workspaces)) bump(workspace, window.index);
    } else {
      record = shadowRecord(doc);
      lastContent = JSON.stringify(record);
    }
  }

  /** What "shadow" keeps of a record: version 1's fields only. */
  function shadowRecord({ tmuxStartedAt, workspaces }) {
    return {
      version: VERSION,
      tmuxStartedAt,
      workspaces: workspaces.map((ws) => ({ ...ws, windows: ws.windows.map(({ id, idAt, ...w }) => w) })),
    };
  }

  /** topology.json's chats, when it was written after the record was last saved (another version ran in between). */
  function newerTopology(savedAt) {
    let topology;
    try {
      topology = JSON.parse(readFileSync(topologyPath, "utf-8"));
    } catch (e) {
      if (e?.code !== "ENOENT") log("[windows] start topology-unreadable");
      return null;
    }
    if (!(topology?.capturedAt > savedAt) || !Array.isArray(topology.sessions)) return null;
    return chatLines(topology.sessions.flatMap((s) => (s.windows ?? []).map((w) => [s.tmuxSession, w.index, w.name, w.opencodeSessionId])));
  }

  // ---------- numbers ----------

  /** The next number of a workspace is above every number ever seen in it. */
  function bump(workspace, index) {
    const known = Object.hasOwn(record.next, workspace) ? record.next[workspace] : 0;
    if (Number(index) >= known) record.next[workspace] = Number(index) + 1;
  }

  function reserve(workspace) {
    return safely(() => {
      if (!deciding || !record || !Object.hasOwn(record.next, workspace)) return null;
      const number = record.next[workspace]++;
      save();
      return number;
    }) ?? null;
  }

  // ---------- Manta's own changes ----------

  const workspaceOf = (name) => record.workspaces.find((ws) => ws.name === name);
  const windowOf = (workspace, index) => workspaceOf(workspace)?.windows.find((w) => w.index === Number(index));
  const flag = (window) => {
    let f = flags.get(window);
    if (!f) flags.set(window, (f = { lost: false, failed: false, suspect: false, reported: "", session: null }));
    return f;
  };

  function dropWindow(ws, window) {
    ws.windows.splice(ws.windows.indexOf(window), 1);
    // closing the last window removes the workspace, as in tmux
    if (ws.windows.length === 0) record.workspaces.splice(record.workspaces.indexOf(ws), 1);
  }

  function activate(ws, window) {
    for (const w of ws.windows) w.active = w === window;
  }

  function addWindow(ws, { index, name, cwd, placeholder, chatId = null, id = null, server: from = null }) {
    const window = {
      index: Number(index), name: name ?? "", folder: realpath(cwd), chatId, worktree: null, owner: "user",
      armed: false, issue: null, active: false, placeholder: Boolean(placeholder),
    };
    if (deciding) {
      if (id) {
        Object.assign(window, { id, idAt: from });
        server = from;
      }
      bump(ws.name, index);
    }
    ws.windows = ws.windows.filter((w) => w.index !== window.index);
    ws.windows.push(window);
    activate(ws, window);
  }

  /** Apply one accepted tmux change to the record; returns the `op` word it counts as. */
  function apply(c) {
    switch (c.op) {
      case "new-session": {
        // "decide" keeps a recorded workspace's chats: tmux losing the session doesn't remove them
        const recorded = deciding && workspaceOf(c.workspace);
        if (recorded) {
          addWindow(recorded, c);
          return c.op;
        }
        // "made by Manta" follows add/removeOwnedSession, so a replaced entry keeps it
        const owned = workspaceOf(c.workspace)?.owned ?? false;
        const ws = { name: c.workspace, path: c.cwd, owned, windows: [] };
        record.workspaces = [...record.workspaces.filter((x) => x.name !== c.workspace), ws];
        addWindow(ws, c);
        return c.op;
      }
      case "new-window":
      case "chat-window": {
        let ws = workspaceOf(c.workspace);
        if (!ws && deciding) record.workspaces.push((ws = { name: c.workspace, path: c.cwd, owned: false, windows: [] }));
        if (ws) addWindow(ws, c);
        return c.op;
      }
      case "move-window": {
        const window = windowOf(c.workspace, c.from);
        if (window) window.index = Number(c.index);
        if (window && deciding) bump(c.workspace, c.index);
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
        if (deciding && Object.hasOwn(record.next, c.from)) {
          bump(c.to, record.next[c.from] - 1);
          delete record.next[c.from];
        }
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

  const overlapped = (token) => token.running > 0 || token.started !== started;
  const originOf = (restarted) => (restarted ? "tmux-restart" : fromDisk ? "start" : failedCommand ? "failed-command" : changed ? "manta" : "outside");

  /**
   * One real listing (never a failed or swallowed one). "shadow" compares it with the record, then takes tmux's version.
   * "decide" returns what `listProjects` answers, built from the record.
   */
  function listed(token, projects, sessStdout, winStdout, installHome) {
    return safely(() => {
      if (overlapped(token)) {
        counts.skipped++;
        return deciding ? recorded() : undefined;
      }
      if (deciding) return decide(projects, sessStdout, winStdout, installHome);
      const live = readListing(projects, sessStdout, winStdout);
      if (!record) {
        record = { version: VERSION, tmuxStartedAt: live.startedAt, workspaces: live.workspaces };
        log(`[windows] start imported=${countWindows(live.workspaces)}`);
        settle();
        save();
        return pending ? takeOver(projects, sessStdout, winStdout, installHome) : undefined;
      }
      const restarted = live.startedAt !== null && record.tmuxStartedAt !== null && live.startedAt !== record.tmuxStartedAt;
      const origin = originOf(restarted);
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
      if (pending && !keep && !diffs.some((d) => d.chat && d.kind !== "active")) return takeOver(projects, sessStdout, winStdout, installHome);
      return undefined;
    });
  }

  /** "shadow" → "decide", on a listing where the record and tmux hold the same chats. */
  function takeOver(projects, sessStdout, winStdout, installHome) {
    pending = false;
    deciding = true;
    record = { version: DECIDE_VERSION, tmuxStartedAt: record.tmuxStartedAt, next: {}, workspaces: record.workspaces };
    fromDisk = true; // says `start decide`
    return decide(projects, sessStdout, winStdout, installHome);
  }

  /** The record plus the windows without a chat last seen: for a listing that failed or overlapped a change. */
  function recorded() {
    if (!deciding || !record) return undefined;
    return [...record.workspaces]
      .sort((a, b) => byText(a.name, b.name))
      .map((ws) => listedProject(ws.name, attached.has(ws.name), ws.path, ws.windows.map(listedWindow), ws.owned));
  }

  /** The listing threw. */
  function failed() {
    return safely(() => {
      const list = recorded();
      if (list && !listingFailed) log("[windows] listing-failed");
      listingFailed = Boolean(list);
      return list;
    });
  }

  function report(diffs, origin) {
    const op = origin === "manta" ? lastOp : "none";
    for (const g of grouped(diffs)) {
      log(`[windows] diff mode=decide origin=${origin} op=${op} ${g.key} n=${g.n}`);
      // a window tmux lost counts against the gate only if its repair fails
      const lost = g.kind === "extra" && g.chat;
      counts[!lost && g.chat && g.kind !== "active" ? "fail" : "other"] += g.n;
    }
  }

  /** A recorded chat tmux has no window for: removed when the last command on it failed, else kept for a repair. */
  function lose(ws, window, diffs) {
    const f = flag(window);
    if (f.suspect) {
      dropWindow(ws, window);
      diffs.push({ kind: "extra", chat: true });
      return;
    }
    if (!f.lost) diffs.push({ kind: "extra", chat: true });
    f.lost = true;
    window.id = window.idAt = null;
    window.active = false;
  }

  /** No tmux server: no id is valid and every chat needs a window. */
  function noServer(token) {
    return safely(() => {
      if (!deciding || !record) return undefined;
      if (overlapped(token)) {
        counts.skipped++;
        return recorded();
      }
      const diffs = [];
      const origin = originOf(server !== null);
      // tmux went away: a repair that failed is worth one more try
      if (server !== null) for (const { window } of flatten(record.workspaces)) flag(window).failed = false;
      server = null;
      validated = true;
      attached = new Set();
      hidden = new Set();
      outdated = null; // never take tmux's version when it has no chats
      for (const ws of [...record.workspaces]) {
        for (const window of [...ws.windows]) if (window.chatId) lose(ws, window, diffs);
      }
      // with no chat to bring back, nothing is left to start a server for: its windows are gone
      if (!record.workspaces.some(hasChat)) record.workspaces = [];
      report(diffs, origin);
      settle();
      save();
      lastInput = null;
      return recorded();
    });
  }

  function decide(projects, sessStdout, winStdout, installHome) {
    const [startTime, pid] = sessStdout.split("\n")[0].split("\t").slice(3, 5);
    const current = startTime ? serverKey(startTime, pid) : null;
    const startedAt = Number(startTime) || null;
    let live = liveWindows(projects, winStdout);
    listingFailed = false;

    const fresh = !record;
    if (!record) record = { version: DECIDE_VERSION, tmuxStartedAt: startedAt, next: {}, workspaces: [] };
    const restarted = startedAt !== null && record.tmuxStartedAt !== null && startedAt !== record.tmuxStartedAt;
    const origin = originOf(restarted);
    const booting = fromDisk || fresh;
    server = current;
    if (current && lastServer && current !== lastServer) for (const { window } of flatten(record.workspaces)) flag(window).failed = false;
    lastServer = current ?? lastServer;
    record.tmuxStartedAt = startedAt ?? record.tmuxStartedAt;

    // another version ran in between: the record is out of date, take tmux's version once
    let imported = fresh;
    if (outdated !== null) {
      const recordedChats = chatLines(record.workspaces
        .filter((ws) => [...ws.windows].sort((a, b) => a.index - b.index)[0]?.folder !== installHome)
        .flatMap((ws) => ws.windows.filter((w) => w.chatId).map((w) => [ws.name, w.index, w.name, w.chatId])));
      if (outdated !== recordedChats && live.some((l) => l.window.chatId)) {
        record.workspaces = [];
        imported = true;
      }
      outdated = null;
    }

    const diffs = [];
    const claimed = new Set();
    const match = new Map(); // recorded chat window → listed window
    const chats = flatten(record.workspaces).filter((r) => r.window.chatId);
    const place = (workspace, index) => `${workspace}\t${index}`;
    const byId = new Map(live.map((l) => [l.id, l]));
    const byPlace = new Map(live.map((l) => [place(l.workspace, l.window.index), l]));
    const pair = (find) => {
      for (const r of chats) {
        if (match.has(r.window)) continue;
        const found = find(r);
        if (!found || claimed.has(found)) continue;
        match.set(r.window, found);
        claimed.add(found);
      }
    };
    const atPlace = (r) => byPlace.get(place(r.workspace, r.window.index));
    // by tmux's id, then the chat at its place, then the chat anywhere, then another chat at its place
    pair((r) => (r.window.id && r.window.idAt === current ? byId.get(r.window.id) : undefined));
    pair((r) => (atPlace(r)?.window.chatId === r.window.chatId ? atPlace(r) : undefined));
    pair((r) => live.find((l) => !claimed.has(l) && l.window.chatId === r.window.chatId));
    pair((r) => (atPlace(r)?.window.chatId ? atPlace(r) : undefined));

    for (const { workspace, window } of chats) {
      const ws = workspaceOf(workspace);
      const found = match.get(window);
      if (!found) {
        lose(ws, window, diffs);
        continue;
      }
      const f = flag(window);
      const kinds = differences({ workspace, window }, { workspace: found.workspace, window: found.window });
      const shown = kinds.filter((kind) => kind !== "active").join(",");
      if (f.suspect) {
        // the last command on it failed: what tmux has is what happened
        for (const kind of kinds) if (kind !== "active") diffs.push({ kind, chat: true });
        const { placeholder, ...taken } = found.window;
        Object.assign(window, taken);
        if (found.workspace !== workspace) {
          dropWindow(ws, window);
          let to = workspaceOf(found.workspace);
          if (!to) record.workspaces.push((to = { ...ws, name: found.workspace, windows: [] }));
          to.windows.push(window);
        }
        // no chat mark any more: it is a window without a chat, listed from tmux
        if (!window.chatId) claimed.delete(found);
        f.suspect = false;
        f.reported = "";
      } else {
        // logged when it appears, not at every listing
        for (const kind of kinds) if (kind !== "active" && !f.reported.split(",").includes(kind)) diffs.push({ kind, chat: true });
        f.reported = shown;
        window.active = found.window.active;
      }
      window.id = found.id;
      window.idAt = current;
      f.lost = f.failed = false;
      f.session = found.workspace;
    }

    // chats only tmux has
    const numbers = new Set(); // the places recorded chats hold
    for (const ws of record.workspaces) for (const w of ws.windows) if (w.chatId) numbers.add(place(ws.name, w.index));
    const held = (name, index) => numbers.has(place(name, index));
    for (const l of live) {
      if (claimed.has(l) || !l.window.chatId) continue;
      claimed.add(l);
      let ws = workspaceOf(l.workspace);
      const p = projects.find((x) => x.tmuxSession === l.workspace);
      if (!ws) record.workspaces.push((ws = { name: l.workspace, path: p.startPath ?? null, owned: p.mantaOwned === true, windows: [] }));
      // a number another recorded chat holds is not given twice
      const index = held(l.workspace, l.window.index) ? record.next[l.workspace] : l.window.index;
      const window = { ...l.window, index, id: l.id, idAt: current };
      ws.windows = [...ws.windows.filter((w) => w.chatId || w.index !== index), window];
      numbers.add(place(l.workspace, index));
      bump(l.workspace, index);
      flag(window).session = l.workspace;
      if (!imported) diffs.push({ kind: "missing", chat: true });
    }

    // windows without a chat: as tmux lists them, except one sitting on a chat's number
    const loose = new Map(); // workspace → [{ window, raw }]
    hidden = new Set();
    for (const l of live) {
      bump(l.workspace, l.window.index);
      if (claimed.has(l)) continue;
      if (held(l.workspace, l.window.index)) {
        hidden.add(l.workspace);
        continue;
      }
      if (!loose.has(l.workspace)) loose.set(l.workspace, []);
      loose.get(l.workspace).push(l);
    }
    for (const ws of record.workspaces) {
      const before = ws.windows.filter((w) => !w.chatId);
      ws.windows = ws.windows.filter((w) => w.chatId);
      for (const l of loose.get(ws.name) ?? []) {
        const known = before.find((w) => (w.id && w.id === l.id && w.idAt === current) || w.index === l.window.index);
        ws.windows.push({ ...l.window, placeholder: known?.placeholder ?? l.window.placeholder, id: l.id, idAt: current });
      }
    }
    record.workspaces = record.workspaces.filter((ws) => ws.windows.length > 0);
    for (const [name, list] of loose) {
      if (workspaceOf(name)) continue;
      const p = projects.find((x) => x.tmuxSession === name);
      record.workspaces.push({ name, path: p.startPath ?? null, owned: p.mantaOwned === true, windows: list.map((l) => ({ ...l.window, id: l.id, idAt: current })) });
    }

    attached = new Set(projects.filter((p) => p.attached).map((p) => p.tmuxSession));
    validated = true;
    counts.compared++;
    report(diffs, origin);
    if (imported) log(`[windows] start imported=${countWindows(record.workspaces)}`);
    if (booting) log(`[windows] start decide chats=${countChats(record.workspaces)} diffs=${diffs.length}`);
    settle();
    // `started` counts every change and repair; comparing the whole record at every listing is most of its cost
    const input = `${started}\n${sessStdout}${winStdout}`;
    if (input !== lastInput) save();
    lastInput = input;

    const out = record.workspaces.map((ws) => {
      const p = projects.find((x) => x.tmuxSession === ws.name);
      if (!hasChat(ws)) return { ...p, windows: loose.get(ws.name).map((l) => l.raw), mantaOwned: ws.owned, defaultCwd: loose.get(ws.name)[0].raw.paneCurrentPath };
      const windows = [...ws.windows.filter((w) => w.chatId).map(listedWindow), ...(loose.get(ws.name) ?? []).map((l) => l.raw)];
      return listedProject(ws.name, attached.has(ws.name), ws.path ?? p?.startPath, windows, ws.owned);
    });
    // a workspace tmux lists with no window at all stays listed, as today
    for (const p of projects) if (p.windows.length === 0 && !workspaceOf(p.tmuxSession)) out.push(p);
    return out.sort((a, b) => byText(a.tmuxSession, b.tmuxSession));
  }

  // ---------- "decide": commands ----------

  /**
   * What a tmux command about the window at this place targets: `{target}` — tmux's own window id; `{none}` — a chat with no
   * valid id, so nothing is sent; null — workspace and number, as ever.
   */
  function target(workspace, index) {
    return safely(() => {
      if (!deciding || !validated || !record) return null;
      const window = windowOf(workspace, index);
      if (!window) return null;
      if ((window.chatId || window.placeholder) && window.id && window.idAt === server) return { target: window.id };
      return window.chatId ? { none: true } : null;
    }) ?? null;
  }

  /** The last command on this window (every window of the workspace without a number) failed: tmux decides next. */
  function suspect(workspace, index) {
    safely(() => {
      const windows = index === undefined ? (workspaceOf(workspace)?.windows ?? []) : [windowOf(workspace, index)].filter(Boolean);
      for (const window of windows) flag(window).suspect = true;
    });
  }

  /** A recorded chat's mark, without asking tmux: undefined when tmux is the one to ask. */
  function markOf(workspace, index, option) {
    return safely(() => {
      const field = OPTIONS[option]?.field;
      const window = deciding && record ? windowOf(workspace, index) : null;
      if (!field || !window?.chatId) return undefined;
      const value = window[field];
      return field === "armed" ? (value ? "1" : null) : field === "owner" && value === "user" ? null : value;
    });
  }

  function workspaceNames() {
    return safely(() => (deciding && record ? record.workspaces.map((ws) => ws.name) : [])) ?? [];
  }

  /**
   * Closing a workspace: null when tmux's whole session may go; else the targets to close one by one, because a program's
   * window sits on a chat's number there, or a chat's window is in another session.
   */
  function closeEach(workspace) {
    return safely(() => {
      const ws = deciding && record ? workspaceOf(workspace) : null;
      if (!ws) return null;
      const elsewhere = ws.windows.some((w) => w.chatId && !flag(w).lost && flag(w).session && flag(w).session !== workspace);
      if (!hidden.has(workspace) && !elsewhere) return null;
      return ws.windows.map((w) => target(workspace, w.index) ?? { target: `${workspace}:${w.index}` }).filter((t) => t.target).map((t) => t.target);
    }) ?? null;
  }

  // ---------- "decide": repair ----------

  const wanting = () => flatten(record.workspaces)
    .filter((r) => r.window.chatId && flag(r.window).lost && !flag(r.window).failed)
    .sort((a, b) => byText(a.workspace, b.workspace) || a.window.index - b.window.index);

  /** The next chat to give a window again, or null. Counts as a change running until `repaired` or `unrepaired`. */
  function nextRepair() {
    return safely(() => {
      if (!deciding || !record) return null;
      const next = wanting()[0];
      if (!next) return null;
      running++;
      started++;
      const ws = workspaceOf(next.workspace);
      const { index, name, folder, chatId, worktree, owner, armed, issue } = next.window;
      return { window: next.window, workspace: ws.name, owned: ws.owned, index, name, folder, chatId, worktree, owner, armed, issue };
    }) ?? null;
  }

  /**
   * tmux made the window. Returns what the chat is now (it may have changed meanwhile), or null when the window must be
   * closed again: the chat was closed or moved while it was being made.
   */
  function repaired(job, made) {
    running--;
    // the setting changed meanwhile: the window is the chat's own, it stays
    if (off || !deciding) return job;
    return safely(() => {
      const ws = record.workspaces.find((x) => x.windows.includes(job.window));
      if (!ws || ws.name !== job.workspace || job.window.index !== job.index) return null;
      Object.assign(job.window, { id: made.id, idAt: made.server, placeholder: true });
      server = made.server;
      lastServer = made.server; // a server this repair started is no reason to try the failed ones again
      const f = flag(job.window);
      f.lost = false;
      f.session = ws.name;
      counts.repaired++;
      log("[windows] repaired n=1");
      save();
      return job.window;
    }) ?? null;
  }

  /** The chat stays listed; tried again only after a server or tmux restart. */
  function unrepaired(job, reason) {
    running--;
    safely(() => {
      flag(job.window).failed = true;
      counts.fail++;
      log(`[windows] unrepaired reason=${reason} n=1`);
    });
  }

  function setMode(next) {
    safely(() => {
      if (next === "decide") {
        pending = !deciding;
        return;
      }
      pending = false;
      lastInput = null;
      if (!deciding) return;
      deciding = false;
      fromDisk = false;
      if (record) {
        record = shadowRecord(record);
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
      const decided = deciding && record
        ? ` repaired=${c.repaired} unrepaired=${flatten(record.workspaces).filter((r) => flag(r.window).failed).length} chats=${countChats(record.workspaces)}`
        : "";
      log(`[windows] sum compared=${c.compared} skipped=${c.skipped} saves=${c.saves} saveFailed=${c.saveFailed} ops=${ops} fail=${c.fail} other=${c.other}${decided}`);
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
  return {
    mirror, listingStarts, listed, sum, flush, close, setMode,
    noServer, failed, target, suspect, markOf, reserve, workspaceNames, closeEach, nextRepair, repaired, unrepaired,
    get broken() { return broken; },
    get deciding() { return deciding && !off; },
    /** tmux.mjs asks tmux for window ids too. */
    get wantsIds() { return (deciding || pending) && !off; },
    get validated() { return validated; },
  };
}

// ---------- the switch ----------

/**
 * Sets the store from the box config (`windowsStore`: "shadow" or "decide", anything else off). `tick` runs at boot and once
 * a minute; off deletes the file, also at a boot with it off. A store that broke stays off until a restart.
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
      const setting = (await configGet())?.windowsStore;
      const mode = setting === "shadow" || setting === "decide" ? setting : null;
      const on = mode !== null;
      if (store && !store.broken && on) store.setMode(mode);
      if (store?.broken) {
        broken = true;
        store = null;
        setShadow(null);
      } else if (on && !store) {
        store = createStore({ path, log, mode });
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
