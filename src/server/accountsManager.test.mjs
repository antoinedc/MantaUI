// The accounts:* channels (spec §8 Contract v2), against the REAL accounts
// service + seat assigner over a temp sandbox. Only the world is faked: the
// Anthropic profile endpoint, the claude-login launcher, opencode's OAuth flow
// and its auth store.
import { accountsErrorMessage } from "./accountsCopy.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAccountsService, identityFromProfile, allSeats, readCodexEntryFile } from "./accounts.mjs";
import { createSeatAssigner } from "./seatAssignment.mjs";
import { createAccountsManager, ACCOUNTS_SAFE_ERROR_MESSAGE } from "./accountsManager.mjs";

const quiet = { warn() {}, log() {} };
const orgA = { uuid: "org-A", name: "Useronda", organization_type: "claude_team", rate_limit_tier: "default_claude_max_5x" };
const orgZ = { uuid: "org-Z", name: "Zeta", organization_type: "claude_pro" };
const profileOf = (uuid, email, org = orgA) => ({ account: { uuid, email }, organization: org });
const credsJson = (access) => JSON.stringify({ claudeAiOauth: { accessToken: access, refreshToken: `r-${access}`, expiresAt: 9e12 } });
const oauth = (access, accountId, extra = {}) => ({ type: "oauth", access, refresh: `r-${access}`, expires: 9e12, accountId, ...extra });

// The profile endpoint: a mutable table, so a test can "log in" a new token.
function fakeFetch(table) {
  return async (_url, init) => {
    const tok = String(init?.headers?.Authorization ?? "").replace("Bearer ", "");
    const p = table[tok];
    return { ok: Boolean(p), status: p ? 200 : 401, json: async () => p };
  };
}

async function rig({ codex = false, claude = true, managerExtra = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), "acct-mgr-"));
  const paths = {
    storePath: join(root, "state", "accounts.json"),
    seatsRoot: join(root, "secrets", "accounts"),
    claudeLivePath: join(root, "home", ".claude", ".credentials.json"),
    codexAuthPath: join(root, "home", "opencode-auth.json"),
    readLiveCodex: () => readCodexEntryFile(join(root, "home", "opencode-auth.json")),
  };
  await mkdir(join(root, "home", ".claude"), { recursive: true });
  const profiles = { "tok-A": profileOf("u-A", "a@example.com"), "tok-B": profileOf("u-B", "b@example.com") };
  if (claude) {
    for (const [id, tok] of [["seat-1", "tok-A"], ["seat-2", "tok-B"]]) {
      await mkdir(join(paths.seatsRoot, "claude", id), { recursive: true });
      await writeFile(join(paths.seatsRoot, "claude", id, ".credentials.json"), credsJson(tok));
    }
    await writeFile(paths.claudeLivePath, credsJson("tok-B")); // seat-2 is live
  }
  if (codex) await writeFile(paths.codexAuthPath, JSON.stringify({ openai: oauth("cx-A", "gpt-A") }));
  const accounts = createAccountsService({ ...paths, log: quiet, fetchImpl: fakeFetch(profiles) });
  await accounts.discover({ force: true });

  let assignStore = null;
  let snaps = [];
  const moves = [];
  const seatAssigner = createSeatAssigner({
    accounts,
    listSeatSnapshots: () => snaps,
    refreshSeatCredentials: async () => ({}),
    load: () => assignStore,
    save: async (d) => {
      assignStore = structuredClone(d);
    },
    notePluginSeen: () => {},
    onMoved: (e) => moves.push(e),
    log: quiet,
  });

  const calls = { claudeStart: [], claudeCancel: [], restore: [], codexStart: 0, usage: 0, maxConcurrentStarts: 0 };
  // `mint`: every start gets its own attempt id (like the real flow); `gate`: a promise the
  // restore of the previous live login waits for (a slow placement); `startDelayMs`: a slow start.
  const state = { restoreOk: true, codexShape: "oauth-auto", epoch: 7, mint: false, minted: 10, gate: null, startDelayMs: 0, startsRunning: 0 };
  const mgr = createAccountsManager({
    accounts,
    seatAssigner,
    listSeatSnapshots: () => snaps,
    routingActive: () => true,
    claudeLogin: {
      start: async (dir, seatId) => {
        calls.claudeStart.push({ dir, seatId });
        return { action: "start", shape: "claude-login", sessionKey: `claude-login-${seatId}`, startedAt: 1, cwd: "/home" };
      },
      cancel: (k) => calls.claudeCancel.push(k),
    },
    codex: {
      startConnect: async () => {
        calls.codexStart++;
        calls.maxConcurrentStarts = Math.max(calls.maxConcurrentStarts, ++state.startsRunning);
        try {
          if (state.startDelayMs) await new Promise((r) => setTimeout(r, state.startDelayMs));
          return { action: "start", shape: state.codexShape, url: "https://auth.example/device", methodIndex: 0, epoch: state.mint ? ++state.minted : state.epoch };
        } finally {
          state.startsRunning--;
        }
      },
      readLive: () => readCodexEntryFile(paths.codexAuthPath),
      restoreEntry: async (entry) => {
        calls.restore.push(entry.access);
        if (state.gate) await state.gate;
        if (!state.restoreOk) return { ok: false };
        await writeFile(paths.codexAuthPath, JSON.stringify({ openai: entry }));
        return { ok: true };
      },
    },
    fetchProfile: async (token) => identityFromProfile(profiles[token]),
    refreshUsage: async () => {
      calls.usage++;
      if (state.usageThrows) throw new Error("poll failed");
    },
    log: quiet,
    timings: state.timings,
    ...managerExtra,
  });
  return {
    root,
    paths,
    accounts,
    seatAssigner,
    mgr,
    calls,
    state,
    profiles,
    moves,
    setSnaps: (s) => (snaps = s),
    cleanup: () => rm(root, { recursive: true, force: true }),
    exists: (p) => stat(p).then(() => true, () => false),
  };
}
const ch = (r, name, input) => r.mgr.channels[name](input);
const allViewSeats = (view) => view.accounts.flatMap((a) => a.seats);

// ---- list --------------------------------------------------------------------

test("accounts:list: providers with ≥1 seat, the §8 shape, no secrets", async () => {
  const r = await rig();
  try {
    const { providers } = await ch(r, "accounts:list", {});
    assert.deepEqual(providers.map((p) => p.provider), ["claude"], "codex has no seat → omitted");
    const v = providers[0];
    assert.equal(v.mode, "auto");
    assert.equal(v.routingActive, true);
    assert.equal(v.accounts.length, 1);
    const seats = allViewSeats(v);
    assert.deepEqual(seats.map((s) => [s.id, s.live, s.status, s.email]), [
      ["seat-1", false, "ok", "a@example.com"],
      ["seat-2", true, "ok", "b@example.com"],
    ]);
    assert.doesNotMatch(JSON.stringify(providers), /tok-|secrets|credentialDir|accountUuid|u-A|u-B/);
  } finally {
    await r.cleanup();
  }
});

// ---- mode / active / rename --------------------------------------------------

test("set-mode / set-active: persisted, return the ProviderView; bad input → contract errors", async () => {
  const r = await rig();
  try {
    const m = await ch(r, "accounts:set-mode", { provider: "claude", mode: "manual" });
    assert.equal(m.mode, "manual");
    assert.equal((await r.accounts.getStore()).providers.claude.mode, "manual");
    const a = await ch(r, "accounts:set-active", { provider: "claude", seatId: "seat-1" });
    assert.equal(a.activeSeatId, "seat-1");
    assert.equal(a.nextSeatId, "seat-1", "manual: the next seat is the active seat");
    assert.deepEqual(await ch(r, "accounts:set-active", { provider: "claude", seatId: "seat-99" }), { error: "unknown-seat", message: accountsErrorMessage("unknown-seat") });
    assert.deepEqual(await ch(r, "accounts:set-active", { provider: "nope", seatId: "seat-1" }), { error: "unknown-provider", message: accountsErrorMessage("unknown-provider") });
    assert.deepEqual(await ch(r, "accounts:set-mode", { provider: "claude", mode: "turbo" }), { error: "unknown-provider", message: accountsErrorMessage("unknown-provider") });
    assert.deepEqual(await ch(r, "accounts:set-mode", { provider: "codex", mode: "auto" }), { error: "unknown-provider", message: accountsErrorMessage("unknown-provider") }, "no seats for that provider");
    assert.deepEqual(await ch(r, "accounts:set-mode", undefined), { error: "unknown-provider", message: accountsErrorMessage("unknown-provider") });
  } finally {
    await r.cleanup();
  }
});

test("rename: seat and account; label is trimmed; 1–40 chars, no control characters; unknown id", async () => {
  const r = await rig();
  try {
    const a = await ch(r, "accounts:rename", { provider: "claude", kind: "seat", id: "seat-1", label: "  Boss  " });
    assert.equal(allViewSeats(a).find((s) => s.id === "seat-1").label, "Boss");
    const b = await ch(r, "accounts:rename", { provider: "claude", kind: "account", id: "acct-1", label: "Work" });
    assert.equal(b.accounts[0].label, "Work");
    for (const bad of ["", "   ", "x".repeat(41), "a\nb", 5, undefined]) {
      assert.deepEqual(await ch(r, "accounts:rename", { provider: "claude", kind: "seat", id: "seat-1", label: bad }), { error: "invalid-label", message: accountsErrorMessage("invalid-label") }, JSON.stringify(bad));
    }
    assert.deepEqual(await ch(r, "accounts:rename", { provider: "claude", kind: "seat", id: "nope", label: "x" }), { error: "unknown-seat", message: accountsErrorMessage("unknown-seat") });
    assert.deepEqual(await ch(r, "accounts:rename", { provider: "claude", kind: "weird", id: "seat-1", label: "x" }), { error: "unknown-seat", message: accountsErrorMessage("unknown-seat") });
    assert.deepEqual(await ch(r, "accounts:rename", { provider: "x", kind: "seat", id: "seat-1", label: "x" }), { error: "unknown-provider", message: accountsErrorMessage("unknown-provider") });
    const stored = (await r.accounts.getStore()).providers.claude;
    assert.equal(allSeats(stored).find((s) => s.id === "seat-1").label, "Boss");
  } finally {
    await r.cleanup();
  }
});

// ---- manual mode end to end ---------------------------------------------------

test("manual mode: set-active makes the resolver send EVERY conversation (even one stored on another seat) to it; session-seat answers", async () => {
  const r = await rig();
  try {
    // Auto: place a conversation on seat-1 (least loaded).
    r.setSnaps([{ provider: "claude", seatId: "seat-1", windows: [{ kind: "session", pct: 5 }] }, { provider: "claude", seatId: "seat-2", windows: [{ kind: "session", pct: 60 }] }]);
    assert.equal((await r.seatAssigner.resolve("claude", "ses_1")).seatId, "seat-1");
    let s = await ch(r, "accounts:session-seat", { sessionId: "ses_1" });
    assert.deepEqual([s.provider, s.seatId, s.seatLabel, s.accountLabel, s.lastMove], ["claude", "seat-1", "Seat 1", "Useronda", undefined]);

    await ch(r, "accounts:set-mode", { provider: "claude", mode: "manual" });
    await ch(r, "accounts:set-active", { provider: "claude", seatId: "seat-2" });
    // session-seat reflects the pending switch at once
    s = await ch(r, "accounts:session-seat", { sessionId: "ses_1" });
    assert.equal(s.seatId, "seat-2");
    // The resolver ignores the stored assignment…
    const res = await r.seatAssigner.resolve("claude", "ses_1");
    assert.equal(res.seatId, "seat-2");
    assert.equal(res.live, true, "seat-2 is the live login → pass-through");
    // …and records the move so session-seat has a lastMove.
    s = await ch(r, "accounts:session-seat", { sessionId: "ses_1" });
    assert.equal(s.seatId, "seat-2");
    assert.equal(s.lastMove.from, "seat-1");
    assert.equal(s.lastMove.fromLabel, "Seat 1");
    assert.equal(s.lastMove.reason, "manual");
    assert.equal(r.moves.length, 0, "no accounts.moved for a manual switch");
    // Counts: manual mode — all of the provider's assignments sit on the active seat.
    const view = (await ch(r, "accounts:list", {})).providers[0];
    assert.equal(allViewSeats(view).find((x) => x.id === "seat-2").conversations, 1);
    assert.equal(allViewSeats(view).find((x) => x.id === "seat-1").conversations, 0);
    assert.equal(view.nextSeatId, "seat-2");
    assert.equal(await ch(r, "accounts:session-seat", { sessionId: "unknown" }), null);
    assert.equal(await ch(r, "accounts:session-seat", {}), null);
  } finally {
    await r.cleanup();
  }
});

test("auto mode view: nextSeatId is the least-loaded seat; conversations counted per seat", async () => {
  const r = await rig();
  try {
    r.setSnaps([{ provider: "claude", seatId: "seat-1", windows: [{ kind: "session", pct: 70 }] }, { provider: "claude", seatId: "seat-2", windows: [{ kind: "session", pct: 10 }] }]);
    await r.seatAssigner.resolve("claude", "a");
    await r.seatAssigner.resolve("claude", "b");
    const v = (await ch(r, "accounts:list", {})).providers[0];
    assert.equal(v.nextSeatId, "seat-2");
    assert.equal(allViewSeats(v).find((x) => x.id === "seat-2").conversations, 2);
    assert.equal(allViewSeats(v).find((x) => x.id === "seat-2").load, 10);
  } finally {
    await r.cleanup();
  }
});

// ---- remove ---------------------------------------------------------------------

test("remove-seat: the seat, its directory and its conversations' assignments go", async () => {
  const r = await rig();
  try {
    assert.deepEqual(await ch(r, "accounts:remove-seat", { provider: "claude", seatId: "seat-99" }), { error: "unknown-seat", message: accountsErrorMessage("unknown-seat") });
    assert.deepEqual(await ch(r, "accounts:remove-seat", { provider: "zzz", seatId: "seat-1" }), { error: "unknown-provider", message: accountsErrorMessage("unknown-provider") });
    r.setSnaps([{ provider: "claude", seatId: "seat-1", windows: [{ kind: "session", pct: 1 }] }, { provider: "claude", seatId: "seat-2", windows: [{ kind: "session", pct: 50 }] }]);
    await r.seatAssigner.resolve("claude", "ses_x");
    assert.equal(r.seatAssigner.assignments("claude").ses_x.seatId, "seat-1");
    const dir = join(r.paths.seatsRoot, "claude", "seat-1");
    assert.equal(await r.exists(dir), true);
    await ch(r, "accounts:set-active", { provider: "claude", seatId: "seat-1" });

    const v = await ch(r, "accounts:remove-seat", { provider: "claude", seatId: "seat-1" });
    assert.deepEqual(allViewSeats(v).map((s) => s.id), ["seat-2"]);
    assert.equal(v.activeSeatId, "seat-2", "the active seat moved to a surviving seat");
    assert.equal(await r.exists(dir), false, "directory deleted");
    assert.deepEqual(r.seatAssigner.assignments("claude"), {}, "its conversations are re-placed on the next request");
    assert.equal(await ch(r, "accounts:session-seat", { sessionId: "ses_x" }), null);
    // Discovery does not bring it back.
    await r.accounts.discover({ force: true });
    assert.deepEqual(allSeats((await r.accounts.getStore()).providers.claude).map((s) => s.id), ["seat-2"]);
  } finally {
    await r.cleanup();
  }
});

const modeOf = async (p) => (await stat(p)).mode & 0o777;

test("remove-seat (live, claude): the active seat becomes the live login, the removed seat is gone and its conversations re-placed; discovery does not bring it back", async () => {
  const r = await rig(); // seat-2 (tok-B) is live
  try {
    r.setSnaps([{ provider: "claude", seatId: "seat-1", windows: [{ kind: "session", pct: 40 }] }, { provider: "claude", seatId: "seat-2", windows: [{ kind: "session", pct: 1 }] }]);
    await r.seatAssigner.resolve("claude", "ses_live");
    assert.equal(r.seatAssigner.assignments("claude").ses_live.seatId, "seat-2");
    await ch(r, "accounts:set-active", { provider: "claude", seatId: "seat-1" });
    const dir2 = join(r.paths.seatsRoot, "claude", "seat-2");
    assert.equal(await r.exists(dir2), true);

    const v = await ch(r, "accounts:remove-seat", { provider: "claude", seatId: "seat-2" });
    assert.equal(v.error, undefined);
    assert.deepEqual(allViewSeats(v).map((s) => [s.id, s.live]), [["seat-1", true]]);
    assert.equal(v.activeSeatId, "seat-1");
    assert.equal(await readFile(r.paths.claudeLivePath, "utf-8"), credsJson("tok-A"), "the live file now holds the replacement's login");
    assert.equal((await modeOf(r.paths.claudeLivePath)).toString(8), "600");
    assert.equal(await r.exists(dir2), false, "removed seat's directory deleted");
    assert.deepEqual(r.seatAssigner.assignments("claude"), {}, "its conversations are re-placed");

    await r.accounts.discover({ force: true });
    const store = await r.accounts.getStore();
    assert.deepEqual(allSeats(store.providers.claude).map((s) => s.id), ["seat-1"], "discovery did not re-add the removed login");
    assert.equal(await readFile(r.paths.claudeLivePath, "utf-8"), credsJson("tok-A"));
  } finally {
    await r.cleanup();
  }
});

test("remove-seat (live, claude): without an active replacement the least-loaded usable seat is promoted", async () => {
  const r = await rig();
  try {
    // seat-3 (tok-C, org Z): usable, lightly loaded; seat-1 is heavier; seat-2 live and active.
    r.profiles["tok-C"] = profileOf("u-C", "c@example.com", orgZ);
    await mkdir(join(r.paths.seatsRoot, "claude", "seat-3"), { recursive: true });
    await writeFile(join(r.paths.seatsRoot, "claude", "seat-3", ".credentials.json"), credsJson("tok-C"));
    await r.accounts.discover({ force: true });
    await ch(r, "accounts:set-active", { provider: "claude", seatId: "seat-2" });
    r.setSnaps([
      { provider: "claude", seatId: "seat-1", windows: [{ kind: "session", pct: 80 }] },
      { provider: "claude", seatId: "seat-2", windows: [{ kind: "session", pct: 10 }] },
      { provider: "claude", seatId: "seat-3", windows: [{ kind: "session", pct: 5 }] },
    ]);
    const v = await ch(r, "accounts:remove-seat", { provider: "claude", seatId: "seat-2" });
    assert.equal(v.error, undefined);
    assert.equal(await readFile(r.paths.claudeLivePath, "utf-8"), credsJson("tok-C"));
    assert.equal(v.activeSeatId, "seat-3", "active follows the new live login");
    assert.deepEqual(allViewSeats(v).map((s) => [s.id, s.live]), [["seat-1", false], ["seat-3", true]]);
  } finally {
    await r.cleanup();
  }
});

test("remove-seat (live, claude): a promotion failure aborts with nothing changed", async () => {
  const r = await rig();
  try {
    await ch(r, "accounts:set-active", { provider: "claude", seatId: "seat-1" });
    // seat-1 is usable, but promoting it fails (the live slot cannot be written).
    const before = await readFile(r.paths.claudeLivePath, "utf-8");
    const storeBefore = JSON.stringify(await r.accounts.getStore());
    const orig = r.accounts.makeSeatLive;
    r.accounts.makeSeatLive = async () => ({ ok: false });
    await assert.rejects(ch(r, "accounts:remove-seat", { provider: "claude", seatId: "seat-2" }), new RegExp(ACCOUNTS_SAFE_ERROR_MESSAGE.slice(0, 20)));
    r.accounts.makeSeatLive = orig;
    assert.equal(await readFile(r.paths.claudeLivePath, "utf-8"), before);
    assert.equal(JSON.stringify(await r.accounts.getStore()), storeBefore);
    assert.equal(await r.exists(join(r.paths.seatsRoot, "claude", "seat-2")), true);
    assert.equal(await r.exists(join(r.paths.seatsRoot, "claude", "seat-1")), true);
  } finally {
    await r.cleanup();
  }
});

test("remove-seat (live, claude): a replacement whose credentials are unreadable aborts for real, live file untouched", async () => {
  const r = await rig();
  try {
    await ch(r, "accounts:set-active", { provider: "claude", seatId: "seat-1" });
    const before = await readFile(r.paths.claudeLivePath, "utf-8");
    // Corrupt the directory login of the only other seat AFTER the seat table was built.
    const states = await r.accounts.seatStates("claude");
    assert.equal(states.seats.find((x) => x.seatId === "seat-1").usable, true);
    const orig = r.accounts.seatStates;
    r.accounts.seatStates = async (p) => {
      const st = await orig(p);
      await writeFile(join(r.paths.seatsRoot, "claude", "seat-1", ".credentials.json"), "not json");
      return st;
    };
    await assert.rejects(ch(r, "accounts:remove-seat", { provider: "claude", seatId: "seat-2" }));
    r.accounts.seatStates = orig;
    assert.equal(await readFile(r.paths.claudeLivePath, "utf-8"), before, "live login untouched");
    assert.deepEqual(allSeats((await r.accounts.getStore()).providers.claude).map((s) => s.id), ["seat-1", "seat-2"]);
  } finally {
    await r.cleanup();
  }
});

test("remove-seat: the only seat is refused with last-seat; other seats with no usable one → no-replacement", async () => {
  const r = await rig();
  try {
    await ch(r, "accounts:remove-seat", { provider: "claude", seatId: "seat-1" });
    assert.deepEqual(await ch(r, "accounts:remove-seat", { provider: "claude", seatId: "seat-2" }), { error: "last-seat", message: accountsErrorMessage("last-seat") });
    assert.equal(await readFile(r.paths.claudeLivePath, "utf-8"), credsJson("tok-B"));
    assert.deepEqual(allSeats((await r.accounts.getStore()).providers.claude).map((s) => s.id), ["seat-2"]);
  } finally {
    await r.cleanup();
  }
  const r2 = await rig();
  try {
    await rm(join(r2.paths.seatsRoot, "claude", "seat-1", ".credentials.json")); // seat-1 can no longer serve
    assert.deepEqual(await ch(r2, "accounts:remove-seat", { provider: "claude", seatId: "seat-2" }), { error: "no-replacement", message: accountsErrorMessage("no-replacement") });
    assert.equal(await readFile(r2.paths.claudeLivePath, "utf-8"), credsJson("tok-B"));
  } finally {
    await r2.cleanup();
  }
});

test("remove-seat (live, codex): the replacement's entry is written through opencode's auth store", async () => {
  const r = await rig({ codex: true, claude: false });
  try {
    // seat-1 = cx-A (live). Add seat-2 = cx-B as a directory seat.
    const dir = join(r.paths.seatsRoot, "codex", "seat-2");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "auth.json"), JSON.stringify({ openai: oauth("cx-B", "gpt-B") }));
    await r.accounts.mutate("codex", (st) => {
      st.accounts[0].seats.push({ id: "seat-2", label: "Seat 2", email: null, accountUuid: "gpt-B", credentialDir: dir, status: "ok" });
      return st;
    });
    await ch(r, "accounts:set-active", { provider: "codex", seatId: "seat-2" });
    const v = await ch(r, "accounts:remove-seat", { provider: "codex", seatId: "seat-1" });
    assert.equal(v.error, undefined);
    assert.deepEqual(r.calls.restore, ["cx-B"]);
    assert.deepEqual(allViewSeats(v).map((s) => [s.id, s.live]), [["seat-2", true]]);
    assert.equal(JSON.parse(await readFile(r.paths.codexAuthPath, "utf-8")).openai.access, "cx-B");
    await r.accounts.discover({ force: true });
    assert.deepEqual(allSeats((await r.accounts.getStore()).providers.codex).map((s) => s.id), ["seat-2"]);

    // a failed write leaves everything in place
    const r2 = await rig({ codex: true, claude: false });
    try {
      const dir2 = join(r2.paths.seatsRoot, "codex", "seat-2");
      await mkdir(dir2, { recursive: true });
      await writeFile(join(dir2, "auth.json"), JSON.stringify({ openai: oauth("cx-B", "gpt-B") }));
      await r2.accounts.mutate("codex", (st) => {
        st.accounts[0].seats.push({ id: "seat-2", label: "Seat 2", email: null, accountUuid: "gpt-B", credentialDir: dir2, status: "ok" });
        return st;
      });
      r2.state.restoreOk = false;
      await assert.rejects(ch(r2, "accounts:remove-seat", { provider: "codex", seatId: "seat-1" }));
      assert.equal(JSON.parse(await readFile(r2.paths.codexAuthPath, "utf-8")).openai.access, "cx-A");
      assert.deepEqual(allSeats((await r2.accounts.getStore()).providers.codex).map((s) => s.id), ["seat-1", "seat-2"]);
    } finally {
      await r2.cleanup();
    }
  } finally {
    await r.cleanup();
  }
});

// ---- add seat: Claude -----------------------------------------------------------

test("add-seat (claude): a fresh 0700 directory, the launcher is given THAT directory, connect is the claude-login shape; nothing is a seat yet", async () => {
  const r = await rig();
  try {
    const out = await ch(r, "accounts:add-seat", { provider: "claude" });
    assert.equal(out.seatId, "seat-3");
    assert.equal(out.connect.shape, "claude-login");
    assert.equal(out.connect.sessionKey, "claude-login-seat-3");
    const dir = join(r.paths.seatsRoot, "claude", "seat-3");
    assert.deepEqual(r.calls.claudeStart, [{ dir, seatId: "seat-3" }]);
    assert.equal(((await stat(dir)).mode & 0o777).toString(8), "700");
    assert.deepEqual(await ch(r, "accounts:seat-status", { seatId: "seat-3" }), { state: "pending" });
    const v = (await ch(r, "accounts:list", {})).providers[0];
    assert.deepEqual(allViewSeats(v).map((s) => s.id), ["seat-1", "seat-2"], "a pending seat is not listed");
    // Discovery must not adopt the half-made directory either.
    await writeFile(join(dir, ".credentials.json"), credsJson("tok-C"));
    await r.accounts.discover({ force: true });
    assert.equal(allSeats((await r.accounts.getStore()).providers.claude).length, 2, "reserved while the sign-in decides");
  } finally {
    await r.cleanup();
  }
});

test("add-seat (claude): login completes → identified, grouped by org, labelled, announced; a second add gets the next id", async () => {
  const r = await rig();
  try {
    r.profiles["tok-C"] = profileOf("u-C", "c@example.com");
    const { seatId } = await ch(r, "accounts:add-seat", { provider: "claude", label: "  Spare " });
    await writeFile(join(r.paths.seatsRoot, "claude", seatId, ".credentials.json"), credsJson("tok-C"));
    const st = await ch(r, "accounts:seat-status", { seatId });
    assert.equal(st.state, "ok");
    assert.equal(st.seat.id, "seat-3");
    assert.equal(st.seat.label, "Spare");
    assert.equal(st.seat.email, "c@example.com");
    assert.equal(st.seat.live, false);
    const v = (await ch(r, "accounts:list", {})).providers[0];
    assert.equal(v.accounts.length, 1, "same org → same account");
    assert.deepEqual(allViewSeats(v).map((s) => s.id), ["seat-1", "seat-2", "seat-3"]);
    // Idempotent: asking again still answers ok, and does not place twice.
    assert.equal((await ch(r, "accounts:seat-status", { seatId })).state, "ok");
    assert.equal(allSeats((await r.accounts.getStore()).providers.claude).length, 3);
    // Next add takes a fresh id, never a reused one.
    assert.equal((await ch(r, "accounts:add-seat", { provider: "claude" })).seatId, "seat-4");
  } finally {
    await r.cleanup();
  }
});

test("add-seat (claude): the same login again → failed/duplicate-login and the NEW directory is deleted", async () => {
  const r = await rig();
  try {
    r.profiles["tok-A2"] = profileOf("u-A", "a@example.com"); // same person as seat-1
    const { seatId } = await ch(r, "accounts:add-seat", { provider: "claude" });
    const dir = join(r.paths.seatsRoot, "claude", seatId);
    await writeFile(join(dir, ".credentials.json"), credsJson("tok-A2"));
    assert.deepEqual(await ch(r, "accounts:seat-status", { seatId }), { state: "failed", error: "duplicate-login", message: accountsErrorMessage("duplicate-login") });
    assert.equal(await r.exists(dir), false);
    assert.equal(allSeats((await r.accounts.getStore()).providers.claude).length, 2);
    assert.equal(r.calls.claudeCancel.length, 1, "the login process is stopped too");
    // The answer stays stable.
    assert.deepEqual(await ch(r, "accounts:seat-status", { seatId }), { state: "failed", error: "duplicate-login", message: accountsErrorMessage("duplicate-login") });
  } finally {
    await r.cleanup();
  }
});

test("add-seat (claude) with accountId + a DIFFERENT org: failed/different-org(orgName), parked (dir kept) until confirm", async () => {
  const r = await rig();
  try {
    r.profiles["tok-Z"] = profileOf("u-Z", "z@example.com", orgZ);
    const { seatId } = await ch(r, "accounts:add-seat", { provider: "claude", accountId: "acct-1" });
    const dir = join(r.paths.seatsRoot, "claude", seatId);
    await writeFile(join(dir, ".credentials.json"), credsJson("tok-Z"));
    assert.deepEqual(await ch(r, "accounts:seat-status", { seatId }), { state: "failed", error: "different-org", message: accountsErrorMessage("different-org"), orgName: "Zeta" });
    assert.equal(await r.exists(dir), true, "kept, unplaced");
    assert.equal(allSeats((await r.accounts.getStore()).providers.claude).length, 2);
    await r.accounts.discover({ force: true });
    assert.equal(allSeats((await r.accounts.getStore()).providers.claude).length, 2, "discovery leaves the parked seat alone");

    const v = await ch(r, "accounts:add-seat-confirm", { seatId, newAccount: true });
    assert.equal(v.accounts.length, 2, "its own account, labelled by its org");
    assert.equal(v.accounts[1].label, "Zeta");
    assert.deepEqual(v.accounts[1].seats.map((s) => s.id), ["seat-3"]);
    assert.equal((await ch(r, "accounts:seat-status", { seatId })).state, "ok");
  } finally {
    await r.cleanup();
  }
});

test("add-seat-confirm {newAccount:false}: the seat goes into the account the user chose anyway; confirm of a non-parked seat → unknown-seat", async () => {
  const r = await rig();
  try {
    r.profiles["tok-Z"] = profileOf("u-Z", "z@example.com", orgZ);
    const { seatId } = await ch(r, "accounts:add-seat", { provider: "claude", accountId: "acct-1" });
    await writeFile(join(r.paths.seatsRoot, "claude", seatId, ".credentials.json"), credsJson("tok-Z"));
    await ch(r, "accounts:seat-status", { seatId });
    const v = await ch(r, "accounts:add-seat-confirm", { seatId, newAccount: false });
    assert.equal(v.accounts.length, 1);
    assert.equal(v.accounts[0].seats.length, 3);
    assert.deepEqual(await ch(r, "accounts:add-seat-confirm", { seatId, newAccount: false }), { error: "unknown-seat", message: accountsErrorMessage("unknown-seat") }, "already placed");
    assert.deepEqual(await ch(r, "accounts:add-seat-confirm", { seatId: "ghost", newAccount: true }), { error: "unknown-seat", message: accountsErrorMessage("unknown-seat") });
  } finally {
    await r.cleanup();
  }
});

test("cancel-seat: stops the login, deletes the directory, forgets the flow; unknown / repeated cancel is still {ok:true}", async () => {
  const r = await rig();
  try {
    const { seatId, connect } = await ch(r, "accounts:add-seat", { provider: "claude" });
    const dir = join(r.paths.seatsRoot, "claude", seatId);
    assert.equal(await r.exists(dir), true);
    assert.deepEqual(await ch(r, "accounts:cancel-seat", { seatId }), { ok: true });
    assert.equal(await r.exists(dir), false);
    assert.deepEqual(r.calls.claudeCancel, [connect.sessionKey]);
    assert.deepEqual(await ch(r, "accounts:cancel-seat", { seatId }), { ok: true });
    assert.deepEqual(await ch(r, "accounts:cancel-seat", { seatId: "ghost" }), { ok: true });
    assert.deepEqual(await ch(r, "accounts:seat-status", { seatId }), { state: "failed", error: "login-failed", message: accountsErrorMessage("login-failed") });
    // The id is free again and discovery would not resurrect it.
    assert.equal((await ch(r, "accounts:add-seat", { provider: "claude" })).seatId, "seat-3");
  } finally {
    await r.cleanup();
  }
});

test("cancel of a PARKED different-org seat deletes it too", async () => {
  const r = await rig();
  try {
    r.profiles["tok-Z"] = profileOf("u-Z", "z@example.com", orgZ);
    const { seatId } = await ch(r, "accounts:add-seat", { provider: "claude", accountId: "acct-1" });
    const dir = join(r.paths.seatsRoot, "claude", seatId);
    await writeFile(join(dir, ".credentials.json"), credsJson("tok-Z"));
    await ch(r, "accounts:seat-status", { seatId });
    await ch(r, "accounts:cancel-seat", { seatId });
    assert.equal(await r.exists(dir), false);
  } finally {
    await r.cleanup();
  }
});

test("add-seat: validation (provider, label, accountId) and a launcher that fails to start leave nothing behind", async () => {
  const r = await rig();
  try {
    assert.deepEqual(await ch(r, "accounts:add-seat", { provider: "nope" }), { error: "unknown-provider", message: accountsErrorMessage("unknown-provider") });
    assert.deepEqual(await ch(r, "accounts:add-seat", { provider: "claude", label: "x".repeat(50) }), { error: "invalid-label", message: accountsErrorMessage("invalid-label") });
    assert.deepEqual(await ch(r, "accounts:add-seat", { provider: "claude", accountId: "acct-404" }), { error: "unknown-seat", message: accountsErrorMessage("unknown-seat") });
    assert.equal((await readdirSafe(join(r.paths.seatsRoot, "claude"))).length, 2, "nothing created for refused requests");

    const broken = await rig();
    try {
      broken.calls.claudeStart.length = 0;
      const mgr = createAccountsManager({
        accounts: broken.accounts,
        seatAssigner: broken.seatAssigner,
        claudeLogin: { start: async () => { throw new Error("spawn failed: /secret/path"); }, cancel() {} },
        codex: {},
        log: quiet,
      });
      assert.deepEqual(await mgr.channels["accounts:add-seat"]({ provider: "claude" }), { error: "login-failed", message: accountsErrorMessage("login-failed") });
      assert.equal((await readdirSafe(join(broken.paths.seatsRoot, "claude"))).length, 2, "the new directory was removed");
      await broken.accounts.discover({ force: true });
      assert.equal(allSeats((await broken.accounts.getStore()).providers.claude).length, 2);
    } finally {
      await broken.cleanup();
    }
  } finally {
    await r.cleanup();
  }
});

async function readdirSafe(p) {
  const { readdir } = await import("node:fs/promises");
  return (await readdir(p)).filter((n) => n.startsWith("seat-"));
}

test("a sign-in that never produces credentials fails after the timeout, deleting its directory", async () => {
  const r = await rig();
  try {
    r.state.timings = { loginTimeoutMs: 0 };
    const mgr = createAccountsManager({
      accounts: r.accounts,
      seatAssigner: r.seatAssigner,
      claudeLogin: { start: async (dir, seatId) => ({ shape: "claude-login", sessionKey: `k-${seatId}` }), cancel: (k) => r.calls.claudeCancel.push(k) },
      codex: {},
      timings: { loginTimeoutMs: 0 },
      log: quiet,
    });
    const { seatId } = await mgr.channels["accounts:add-seat"]({ provider: "claude" });
    const dir = join(r.paths.seatsRoot, "claude", seatId);
    await new Promise((res) => setTimeout(res, 5));
    assert.deepEqual(await mgr.channels["accounts:seat-status"]({ seatId }), { state: "failed", error: "login-failed", message: `The sign-in wasn't finished within 15 minutes, so the box stopped waiting. Try again and finish it in the browser.` });
    assert.equal(await r.exists(dir), false);
  } finally {
    await r.cleanup();
  }
});

test("unexpected failures surface ONE safe literal — never a path or errno text", async () => {
  const r = await rig();
  try {
    const mgr = createAccountsManager({
      accounts: { ...r.accounts, seatStates: async () => { throw new Error("ENOENT: /home/dev/.manta-secrets/accounts/claude/seat-1"); } },
      seatAssigner: r.seatAssigner,
      claudeLogin: {},
      codex: {},
      log: quiet,
    });
    await assert.rejects(mgr.channels["accounts:list"]({}), (e) => e.message === ACCOUNTS_SAFE_ERROR_MESSAGE && !/ENOENT|home/.test(e.message));
  } finally {
    await r.cleanup();
  }
});

// ---- add seat: Codex ------------------------------------------------------------

test("add-seat (codex): borrows opencode's slot — the new login is saved as a seat (0600) and the previous live login is restored", async () => {
  const r = await rig({ codex: true, claude: false });
  try {
    assert.equal(allSeats((await r.accounts.getStore()).providers.codex).length, 1, "the live login was adopted as seat-1");
    const out = await ch(r, "accounts:add-seat", { provider: "codex", label: "Second" });
    assert.equal(out.seatId, "seat-2");
    assert.equal(out.connect.shape, "oauth-auto");
    assert.equal(r.calls.codexStart, 1);
    assert.deepEqual(await ch(r, "accounts:seat-status", { seatId: "seat-2" }), { state: "pending" });

    // opencode stores the NEW login in its one slot…
    await writeFile(r.paths.codexAuthPath, JSON.stringify({ openai: oauth("cx-B", "gpt-B") }));
    // …and tells us it landed.
    await r.mgr.onProviderLoginLanded({ id: "openai", epoch: 7 });

    const st = await ch(r, "accounts:seat-status", { seatId: "seat-2" });
    assert.equal(st.state, "ok");
    assert.equal(st.seat.id, "seat-2");
    assert.equal(st.seat.label, "Second");
    assert.equal(st.seat.live, false, "the live login did not change");
    const saved = JSON.parse(await readFile(join(r.paths.seatsRoot, "codex", "seat-2", "auth.json"), "utf-8"));
    assert.equal(saved.openai.access, "cx-B");
    assert.equal(((await stat(join(r.paths.seatsRoot, "codex", "seat-2", "auth.json"))).mode & 0o777).toString(8), "600");
    assert.equal(JSON.parse(await readFile(r.paths.codexAuthPath, "utf-8")).openai.access, "cx-A", "the previous live entry is back");
    assert.deepEqual(r.calls.restore, ["cx-A"]);
    const v = (await ch(r, "accounts:list", {})).providers[0];
    assert.equal(v.provider, "codex");
    assert.equal(v.accounts.length, 2, "a Codex login is its own account");
    assert.equal(allViewSeats(v).find((s) => s.id === "seat-1").live, true);
  } finally {
    await r.cleanup();
  }
});

test("add-seat (codex): if the restore FAILS the new login stays live and nothing is lost — the old login stays a seat", async () => {
  const r = await rig({ codex: true, claude: false });
  try {
    r.state.restoreOk = false;
    const { seatId } = await ch(r, "accounts:add-seat", { provider: "codex" });
    await writeFile(r.paths.codexAuthPath, JSON.stringify({ openai: oauth("cx-B", "gpt-B") }));
    await r.mgr.onProviderLoginLanded({ id: "openai", epoch: 7 });
    assert.equal((await ch(r, "accounts:seat-status", { seatId })).state, "ok");
    assert.equal(JSON.parse(await readFile(r.paths.codexAuthPath, "utf-8")).openai.access, "cx-B", "new login is the live one");
    const store = (await r.accounts.getStore()).providers.codex;
    assert.deepEqual(allSeats(store).map((s) => s.accountUuid).sort(), ["gpt-A", "gpt-B"], "both logins are seats");
    const v = (await ch(r, "accounts:list", {})).providers[0];
    assert.equal(allViewSeats(v).find((s) => s.id === seatId).live, true);
  } finally {
    await r.cleanup();
  }
});

test("add-seat (codex): a live login the store never saw is kept as its own seat when the restore fails", async () => {
  const r = await rig({ codex: true, claude: false });
  try {
    // The live slot was swapped to a login the store does not know.
    await writeFile(r.paths.codexAuthPath, JSON.stringify({ openai: oauth("cx-C", "gpt-C") }));
    r.state.restoreOk = false;
    const { seatId } = await ch(r, "accounts:add-seat", { provider: "codex" });
    await writeFile(r.paths.codexAuthPath, JSON.stringify({ openai: oauth("cx-B", "gpt-B") }));
    await r.mgr.onProviderLoginLanded({ id: "openai", epoch: 7 });
    assert.equal((await ch(r, "accounts:seat-status", { seatId })).state, "ok");
    const seats = allSeats((await r.accounts.getStore()).providers.codex);
    assert.deepEqual(seats.map((s) => s.accountUuid).sort(), ["gpt-A", "gpt-B", "gpt-C"]);
    const kept = seats.find((s) => s.accountUuid === "gpt-C");
    assert.equal(JSON.parse(await readFile(join(kept.credentialDir, "auth.json"), "utf-8")).openai.access, "cx-C");
  } finally {
    await r.cleanup();
  }
});

test("add-seat (codex): signing in as an account we already have → failed/duplicate-login, new directory deleted, live login untouched", async () => {
  const r = await rig({ codex: true, claude: false });
  try {
    const { seatId } = await ch(r, "accounts:add-seat", { provider: "codex" });
    await writeFile(r.paths.codexAuthPath, JSON.stringify({ openai: oauth("cx-A2", "gpt-A") })); // same ChatGPT account
    await r.mgr.onProviderLoginLanded({ id: "openai", epoch: 7 });
    assert.deepEqual(await ch(r, "accounts:seat-status", { seatId }), { state: "failed", error: "duplicate-login", message: accountsErrorMessage("duplicate-login") });
    assert.equal(await r.exists(join(r.paths.seatsRoot, "codex", seatId)), false);
    assert.equal(allSeats((await r.accounts.getStore()).providers.codex).length, 1);
  } finally {
    await r.cleanup();
  }
});

test("add-seat (codex): cancel → the new directory never exists; a LATE approval is caught by the guard and the live login is put back", async () => {
  const r = await rig({ codex: true, claude: false });
  try {
    const { seatId } = await ch(r, "accounts:add-seat", { provider: "codex" });
    assert.deepEqual(await ch(r, "accounts:cancel-seat", { seatId }), { ok: true });
    assert.equal(await r.exists(join(r.paths.seatsRoot, "codex", seatId)), false);
    // The user approves the device code anyway, minutes later: opencode overwrites its slot.
    await writeFile(r.paths.codexAuthPath, JSON.stringify({ openai: oauth("cx-B", "gpt-B") }));
    await r.mgr.onProviderLoginLanded({ id: "openai", epoch: 7 });
    assert.equal(JSON.parse(await readFile(r.paths.codexAuthPath, "utf-8")).openai.access, "cx-A", "the live login is back");
    assert.equal(allSeats((await r.accounts.getStore()).providers.codex).length, 1, "no seat was created");
  } finally {
    await r.cleanup();
  }
});

test("add-seat (codex): a landing for another provider, or a stale epoch, is ignored", async () => {
  const r = await rig({ codex: true, claude: false });
  try {
    const { seatId } = await ch(r, "accounts:add-seat", { provider: "codex" });
    await writeFile(r.paths.codexAuthPath, JSON.stringify({ openai: oauth("cx-B", "gpt-B") }));
    await r.mgr.onProviderLoginLanded({ id: "anthropic" });
    await r.mgr.onProviderLoginLanded({ id: "openai", epoch: 3 });
    assert.deepEqual(await ch(r, "accounts:seat-status", { seatId }), { state: "pending" });
    await r.mgr.onProviderLoginLanded({ id: "openai", epoch: 7 });
    assert.equal((await ch(r, "accounts:seat-status", { seatId })).state, "ok");
  } finally {
    await r.cleanup();
  }
});

test("add-seat (codex): starting a second add supersedes the first (opencode has one wait per provider)", async () => {
  const r = await rig({ codex: true, claude: false });
  try {
    const a = await ch(r, "accounts:add-seat", { provider: "codex" });
    const b = await ch(r, "accounts:add-seat", { provider: "codex" });
    assert.notEqual(a.seatId, b.seatId);
    assert.deepEqual(await ch(r, "accounts:seat-status", { seatId: a.seatId }), { state: "failed", error: "login-failed", message: "The sign-in failed — the code may have been wrong or expired. Try again." });
    assert.deepEqual(await ch(r, "accounts:seat-status", { seatId: b.seatId }), { state: "pending" });
  } finally {
    await r.cleanup();
  }
});

// ---- add seat: Codex reliability (spec 2026-11-22-codex-seat-signin-reliability) ----

const until = async (cond) => {
  for (let i = 0; i < 200 && !(await cond()); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(await cond(), "condition was not met in time");
};

test("add-seat (codex) S1: two concurrent adds never overlap — distinct seats, one device wait each, the first superseded", async () => {
  const r = await rig({ codex: true, claude: false });
  try {
    r.state.mint = true;
    r.state.startDelayMs = 20;
    const [a, b] = await Promise.all([ch(r, "accounts:add-seat", { provider: "codex" }), ch(r, "accounts:add-seat", { provider: "codex" })]);
    assert.notEqual(a.seatId, b.seatId);
    assert.equal(r.calls.codexStart, 2);
    assert.equal(r.calls.maxConcurrentStarts, 1, "the starts were serialized");
    assert.equal((await ch(r, "accounts:seat-status", { seatId: a.seatId })).state, "failed", "the earlier add was superseded");
    assert.deepEqual(await ch(r, "accounts:seat-status", { seatId: b.seatId }), { state: "pending" });
    assert.equal(a.connect.epoch, undefined, "the epoch never reaches the client");
  } finally {
    await r.cleanup();
  }
});

test("add-seat (codex) S3: the same requestId twice is ONE sign-in (concurrent or later), a new one starts a new sign-in", async () => {
  const r = await rig({ codex: true, claude: false });
  try {
    r.state.mint = true;
    r.state.startDelayMs = 10;
    const [a, b] = await Promise.all([
      ch(r, "accounts:add-seat", { provider: "codex", requestId: "req-1" }),
      ch(r, "accounts:add-seat", { provider: "codex", requestId: "req-1" }),
    ]);
    assert.deepEqual(a, b);
    assert.equal(r.calls.codexStart, 1);
    assert.deepEqual(await ch(r, "accounts:add-seat", { provider: "codex", requestId: "req-1" }), a, "still pending → same answer");
    assert.equal(r.calls.codexStart, 1);
    const c = await ch(r, "accounts:add-seat", { provider: "codex", requestId: "req-2" });
    assert.notEqual(c.seatId, a.seatId);
    assert.equal(r.calls.codexStart, 2);
    // a cancelled flow's id can be used again for a fresh sign-in
    await ch(r, "accounts:cancel-seat", { seatId: c.seatId });
    await ch(r, "accounts:add-seat", { provider: "codex", requestId: "req-2" });
    assert.equal(r.calls.codexStart, 3);
  } finally {
    await r.cleanup();
  }
});

test("add-seat (codex) S2: the record owns the epoch ITS start minted, whatever starts after it", async () => {
  const r = await rig({ codex: true, claude: false });
  try {
    r.state.mint = true;
    const { seatId } = await ch(r, "accounts:add-seat", { provider: "codex" });
    assert.equal(r.mgr._pending().get(seatId).epoch, 11);
    r.state.minted = 20; // another start (the connect card, a retry) moved the provider's newest attempt on
    await writeFile(r.paths.codexAuthPath, JSON.stringify({ openai: oauth("cx-B", "gpt-B") }));
    await r.mgr.onProviderLoginLanded({ id: "openai", epoch: 11 });
    assert.equal((await ch(r, "accounts:seat-status", { seatId })).state, "ok");
  } finally {
    await r.cleanup();
  }
});

test("add-seat (codex) S4: an approved code of a superseded add is used for the newer pending add — and that add's own late approval is guarded", async () => {
  const r = await rig({ codex: true, claude: false });
  try {
    r.state.mint = true;
    const a = await ch(r, "accounts:add-seat", { provider: "codex" }); // epoch 11
    const b = await ch(r, "accounts:add-seat", { provider: "codex" }); // epoch 12 supersedes 11
    await writeFile(r.paths.codexAuthPath, JSON.stringify({ openai: oauth("cx-B", "gpt-B") }));
    await r.mgr.onProviderLoginLanded({ id: "openai", epoch: 11 });
    const st = await ch(r, "accounts:seat-status", { seatId: b.seatId });
    assert.equal(st.state, "ok", "the newer add got the login");
    assert.equal((await ch(r, "accounts:seat-status", { seatId: a.seatId })).state, "failed");
    assert.equal(JSON.parse(await readFile(r.paths.codexAuthPath, "utf-8")).openai.access, "cx-A", "the previous live login is back");
    const saved = JSON.parse(await readFile(join(r.paths.seatsRoot, "codex", b.seatId, "auth.json"), "utf-8"));
    assert.equal(saved.openai.access, "cx-B");
    // The newer add's own device wait is abandoned now: approving it must not swap the live login.
    await writeFile(r.paths.codexAuthPath, JSON.stringify({ openai: oauth("cx-C", "gpt-C") }));
    await r.mgr.onProviderLoginLanded({ id: "openai", epoch: 12 });
    assert.equal(JSON.parse(await readFile(r.paths.codexAuthPath, "utf-8")).openai.access, "cx-A");
    assert.equal(allSeats((await r.accounts.getStore()).providers.codex).length, 2);
  } finally {
    await r.cleanup();
  }
});

test("add-seat (codex) S5/S7: a cancel during a slow placement deletes nothing — the seat ends ok with its credentials, and the status says 'finishing'", async () => {
  const r = await rig({ codex: true, claude: false });
  try {
    const { seatId } = await ch(r, "accounts:add-seat", { provider: "codex" });
    let release;
    r.state.gate = new Promise((res) => (release = res));
    await writeFile(r.paths.codexAuthPath, JSON.stringify({ openai: oauth("cx-B", "gpt-B") }));
    const landing = r.mgr.onProviderLoginLanded({ id: "openai", epoch: 7 });
    await until(() => r.calls.restore.length === 1); // inside giveBackLive
    assert.deepEqual(await ch(r, "accounts:seat-status", { seatId }), { state: "pending", phase: "finishing" });
    assert.deepEqual(await ch(r, "accounts:cancel-seat", { seatId }), { ok: true });
    await r.mgr.tick(); // the sweep stands back from a flow being placed too
    assert.equal(await r.exists(join(r.paths.seatsRoot, "codex", seatId, "auth.json")), true, "the directory survived the cancel");
    release();
    await landing;
    const st = await ch(r, "accounts:seat-status", { seatId });
    assert.equal(st.state, "ok");
    assert.equal(JSON.parse(await readFile(join(r.paths.seatsRoot, "codex", seatId, "auth.json"), "utf-8")).openai.access, "cx-B");
    assert.ok(allSeats((await r.accounts.getStore()).providers.codex).some((s) => s.id === seatId));
  } finally {
    await r.cleanup();
  }
});

test("add-seat (codex) S5: a new add during a slow placement waits for it — the placing flow is not superseded and its directory stays", async () => {
  const r = await rig({ codex: true, claude: false });
  try {
    r.state.mint = true;
    const a = await ch(r, "accounts:add-seat", { provider: "codex" }); // epoch 11
    let release;
    r.state.gate = new Promise((res) => (release = res));
    await writeFile(r.paths.codexAuthPath, JSON.stringify({ openai: oauth("cx-B", "gpt-B") }));
    const landing = r.mgr.onProviderLoginLanded({ id: "openai", epoch: 11 });
    await until(() => r.calls.restore.length === 1);
    const second = ch(r, "accounts:add-seat", { provider: "codex" });
    await new Promise((res) => setTimeout(res, 30));
    assert.equal(r.calls.codexStart, 1, "the second add has not started its sign-in yet");
    release();
    await landing;
    const b = await second;
    assert.equal((await ch(r, "accounts:seat-status", { seatId: a.seatId })).state, "ok");
    assert.notEqual(b.seatId, a.seatId);
    assert.equal(r.mgr._pending().get(b.seatId).prev.access, "cx-A", "the new add borrowed the slot AFTER the previous login was given back");
  } finally {
    await r.cleanup();
  }
});

test("add-seat (codex) S5/S6: a placement whose credential file is gone lists nothing, and a cancel made meanwhile is then honoured", async () => {
  const r = await rig({ codex: true, claude: false, managerExtra: { fileExists: async () => false } });
  try {
    const { seatId } = await ch(r, "accounts:add-seat", { provider: "codex" });
    let release;
    r.state.gate = new Promise((res) => (release = res));
    await writeFile(r.paths.codexAuthPath, JSON.stringify({ openai: oauth("cx-B", "gpt-B") }));
    const landing = r.mgr.onProviderLoginLanded({ id: "openai", epoch: 7 });
    await until(() => r.calls.restore.length === 1);
    await ch(r, "accounts:cancel-seat", { seatId });
    release();
    await landing;
    assert.equal(allSeats((await r.accounts.getStore()).providers.codex).length, 1, "no seat without credentials was listed");
    assert.equal(r.mgr._pending().has(seatId), false, "the cancel was honoured once the placement failed");
    assert.equal((await ch(r, "accounts:seat-status", { seatId })).state, "failed");
    assert.equal(await r.exists(join(r.paths.seatsRoot, "codex", seatId)), false);
  } finally {
    await r.cleanup();
  }
});

test("add-seat (codex): when opencode offers no OAuth (api-key shape) the add fails cleanly", async () => {
  const r = await rig({ codex: true, claude: false });
  try {
    r.state.codexShape = "api-key";
    assert.deepEqual(await ch(r, "accounts:add-seat", { provider: "codex" }), { error: "login-failed", message: accountsErrorMessage("login-failed") });
    assert.equal((await readdirSafe(join(r.paths.seatsRoot, "codex"))).length, 1);
  } finally {
    await r.cleanup();
  }
});

// ---- a sign-in is resolved by its credentials file, not by a client polling ------
//
// The incident: "Login successful" was printed on the box, but the panel had
// stopped polling (or the 5-minute client limit cancelled the seat), so the new
// login was never placed and its directory was deleted. These drive the real
// flow in-process with a fake `claude auth login` (an injected starter that only
// records the call; the "login" is the test writing the credentials file).

async function timedManager(r, clock) {
  const calls = { cancel: [] };
  const mgr = createAccountsManager({
    accounts: r.accounts,
    seatAssigner: r.seatAssigner,
    routingActive: () => true,
    now: () => clock.t,
    claudeLogin: {
      start: async (dir, seatId) => ({ action: "start", shape: "claude-login", sessionKey: `k-${seatId}`, cwd: "/home" }),
      cancel: (k) => calls.cancel.push(k),
    },
    codex: {},
    fetchProfile: async (token) => identityFromProfile(r.profiles[token]),
    log: quiet,
  });
  return { mgr, calls };
}

test("(a) credentials appear AFTER the client stopped polling: the background pass places the seat, the directory is kept", async () => {
  const r = await rig();
  try {
    const clock = { t: 1_000 };
    const { mgr } = await timedManager(r, clock);
    r.profiles["tok-C"] = profileOf("u-C", "c@example.com");
    const { seatId } = await mgr.channels["accounts:add-seat"]({ provider: "claude" });
    const dir = join(r.paths.seatsRoot, "claude", seatId);
    await mgr.tick(); // nothing yet: still waiting
    assert.equal(mgr._pending().get(seatId).state, "pending");

    // The panel is gone (no seat-status call from here on). The login finishes.
    clock.t += 7 * 60_000; // longer than the old 5-minute client limit
    await writeFile(join(dir, ".credentials.json"), credsJson("tok-C"));
    await mgr.tick();

    assert.equal(await r.exists(dir), true, "directory kept");
    const seat = allSeats((await r.accounts.getStore()).providers.claude).find((s) => s.id === seatId);
    assert.ok(seat, "placed as a seat");
    assert.equal(seat.email, "c@example.com");
    assert.equal(seat.credentialDir, dir);
    // The client that comes back later simply sees the result.
    assert.equal((await mgr.channels["accounts:seat-status"]({ seatId })).state, "ok");
  } finally {
    await r.cleanup();
  }
});

test("(b) credentials written during the wait are placed even when the first look comes after the 15-minute limit", async () => {
  const r = await rig();
  try {
    const clock = { t: 1_000 };
    const { mgr } = await timedManager(r, clock);
    r.profiles["tok-C"] = profileOf("u-C", "c@example.com");
    const { seatId } = await mgr.channels["accounts:add-seat"]({ provider: "claude" });
    const dir = join(r.paths.seatsRoot, "claude", seatId);
    await writeFile(join(dir, ".credentials.json"), credsJson("tok-C")); // finished…
    clock.t += 16 * 60_000; // …and nobody looked until after the deadline
    await mgr.tick();
    assert.equal(await r.exists(dir), true);
    assert.ok(allSeats((await r.accounts.getStore()).providers.claude).some((s) => s.id === seatId), "placed, not timed out");
  } finally {
    await r.cleanup();
  }
});

test("(b2) the same through seat-status, and through the client's call after the deadline", async () => {
  const r = await rig();
  try {
    const clock = { t: 1_000 };
    const { mgr } = await timedManager(r, clock);
    r.profiles["tok-C"] = profileOf("u-C", "c@example.com");
    const { seatId } = await mgr.channels["accounts:add-seat"]({ provider: "claude" });
    await writeFile(join(r.paths.seatsRoot, "claude", seatId, ".credentials.json"), credsJson("tok-C"));
    clock.t += 20 * 60_000;
    assert.equal((await mgr.channels["accounts:seat-status"]({ seatId })).state, "ok");
  } finally {
    await r.cleanup();
  }
});

test("(c) no credentials at the timeout: the flow is dropped, its directory deleted, the login stopped", async () => {
  const r = await rig();
  try {
    const clock = { t: 1_000 };
    const { mgr, calls } = await timedManager(r, clock);
    const { seatId, connect } = await mgr.channels["accounts:add-seat"]({ provider: "claude" });
    const dir = join(r.paths.seatsRoot, "claude", seatId);
    clock.t += 14 * 60_000;
    await mgr.tick();
    assert.equal(await r.exists(dir), true, "not before 15 minutes");
    assert.equal(mgr._pending().get(seatId).state, "pending");
    clock.t += 2 * 60_000; // 16 minutes
    await mgr.tick();
    assert.equal(await r.exists(dir), false);
    assert.deepEqual(calls.cancel, [connect.sessionKey]);
    assert.deepEqual(await mgr.channels["accounts:seat-status"]({ seatId }), { state: "failed", error: "login-failed", message: `The sign-in wasn't finished within 15 minutes, so the box stopped waiting. Try again and finish it in the browser.` });
  } finally {
    await r.cleanup();
  }
});

test("cancel (the panel closing) after the login already finished places the seat instead of deleting its credentials", async () => {
  const r = await rig();
  try {
    const clock = { t: 1_000 };
    const { mgr, calls } = await timedManager(r, clock);
    r.profiles["tok-C"] = profileOf("u-C", "c@example.com");
    const { seatId } = await mgr.channels["accounts:add-seat"]({ provider: "claude" });
    const dir = join(r.paths.seatsRoot, "claude", seatId);
    await writeFile(join(dir, ".credentials.json"), credsJson("tok-C"));
    assert.deepEqual(await mgr.channels["accounts:cancel-seat"]({ seatId }), { ok: true });
    assert.equal(await r.exists(dir), true);
    assert.deepEqual(calls.cancel, [], "the login process is not killed for a finished seat");
    assert.ok(allSeats((await r.accounts.getStore()).providers.claude).some((s) => s.id === seatId));
  } finally {
    await r.cleanup();
  }
});

test("cancel with no credentials still deletes the directory (unchanged)", async () => {
  const r = await rig();
  try {
    const clock = { t: 1_000 };
    const { mgr } = await timedManager(r, clock);
    const { seatId } = await mgr.channels["accounts:add-seat"]({ provider: "claude" });
    const dir = join(r.paths.seatsRoot, "claude", seatId);
    await mgr.channels["accounts:cancel-seat"]({ seatId });
    assert.equal(await r.exists(dir), false);
  } finally {
    await r.cleanup();
  }
});

test("a background pass and a client poll landing together place the seat once", async () => {
  const r = await rig();
  try {
    const clock = { t: 1_000 };
    const { mgr } = await timedManager(r, clock);
    r.profiles["tok-C"] = profileOf("u-C", "c@example.com");
    const { seatId } = await mgr.channels["accounts:add-seat"]({ provider: "claude" });
    await writeFile(join(r.paths.seatsRoot, "claude", seatId, ".credentials.json"), credsJson("tok-C"));
    await Promise.all([mgr.tick(), mgr.channels["accounts:seat-status"]({ seatId }), mgr.tick()]);
    assert.equal(allSeats((await r.accounts.getStore()).providers.claude).filter((s) => s.id === seatId).length, 1);
  } finally {
    await r.cleanup();
  }
});

test("a different-org login finished while nobody watched waits for the user's answer (parked, directory kept)", async () => {
  const r = await rig();
  try {
    const clock = { t: 1_000 };
    const { mgr } = await timedManager(r, clock);
    r.profiles["tok-Z"] = profileOf("u-Z", "z@example.com", orgZ);
    const { seatId } = await mgr.channels["accounts:add-seat"]({ provider: "claude", accountId: "acct-1" });
    const dir = join(r.paths.seatsRoot, "claude", seatId);
    await writeFile(join(dir, ".credentials.json"), credsJson("tok-Z"));
    await mgr.tick();
    assert.equal(await r.exists(dir), true, "kept for the confirmation");
    const st = await mgr.channels["accounts:seat-status"]({ seatId });
    assert.deepEqual(st, { state: "failed", error: "different-org", message: accountsErrorMessage("different-org"), orgName: "Zeta" });
  } finally {
    await r.cleanup();
  }
});

// ---- re-signing an existing seat (accounts:resign-*) -----------------------------
//
// Seat-1 (a@example.com, directory seat) is the one signed out; seat-2 is live.
// The "login" is the test writing the credentials file into the temp directory the
// launcher was handed; the fake profile endpoint says whose login it is.

const seatDirOf = (r, id) => join(r.paths.seatsRoot, "claude", id);
const seatCredsFile = (r, id = "seat-1") => join(seatDirOf(r, id), ".credentials.json");
const mode = async (p) => ((await stat(p)).mode & 0o777).toString(8);
const dirEntries = async (p) => (await readdirSafe(p)).sort();
const claudeStored = async (r, id = "seat-1") => allSeats((await r.accounts.getStore()).providers.claude).find((s) => s.id === id);

async function startResign(r, seatId = "seat-1") {
  const out = await ch(r, "accounts:resign-seat", { provider: "claude", seatId });
  assert.equal(out.error, undefined);
  const start = r.calls.claudeStart.at(-1);
  return { ...out, tempDir: start.dir };
}

test("resign-seat (claude): the login runs in a temp directory BESIDE the seat (0700); the seat itself is untouched while pending", async () => {
  const r = await rig();
  try {
    const before = await readFile(seatCredsFile(r), "utf-8");
    const { flowId, connect, tempDir } = await startResign(r);
    assert.equal(typeof flowId, "string");
    assert.equal(connect.shape, "claude-login");
    assert.equal(connect.sessionKey, "claude-login-seat-1");
    assert.equal(tempDir, join(r.paths.seatsRoot, "claude", `.resign-${flowId}`));
    assert.equal(await mode(tempDir), "700");
    assert.equal(await readFile(seatCredsFile(r), "utf-8"), before);
    assert.deepEqual(await ch(r, "accounts:resign-status", { flowId }), { state: "pending" });
    // discovery never adopts the in-progress login as a seat of its own
    await writeFile(join(tempDir, ".credentials.json"), credsJson("tok-A"));
    await r.accounts.discover({ force: true });
    assert.deepEqual(allSeats((await r.accounts.getStore()).providers.claude).map((s) => s.id), ["seat-1", "seat-2"]);
    assert.equal((await r.accounts.takenSeatIds("claude")).some((id) => id.startsWith(".")), false);
  } finally {
    await r.cleanup();
  }
});

test("resign-seat (claude): same account → credentials replaced atomically (0600), status ok, temp dir deleted, login stopped, usage polled; no secret in the answer", async () => {
  const r = await rig();
  try {
    await r.accounts.markSeatSignedOut("claude", "seat-1");
    assert.equal((await claudeStored(r)).status, "signed-out");
    const { flowId, tempDir } = await startResign(r);
    r.profiles["tok-A2"] = profileOf("u-A", "a@example.com");
    const fresh = credsJson("tok-A2");
    await writeFile(join(tempDir, ".credentials.json"), fresh);

    const st = await ch(r, "accounts:resign-status", { flowId });
    assert.equal(st.state, "ok");
    assert.equal(st.seat.id, "seat-1");
    assert.equal(st.seat.status, "ok");
    assert.equal(await readFile(seatCredsFile(r), "utf-8"), fresh);
    assert.equal(await mode(seatCredsFile(r)), "600");
    assert.equal(await mode(seatDirOf(r, "seat-1")), "700");
    assert.equal(await r.exists(tempDir), false, "temp directory deleted");
    assert.deepEqual(r.calls.claudeCancel, ["claude-login-seat-1"], "the login session is stopped");
    assert.equal((await claudeStored(r)).status, "ok");
    assert.equal((await claudeStored(r)).accountUuid, "u-A");
    assert.equal(r.calls.usage, 1, "an immediate usage poll");
    assert.doesNotMatch(JSON.stringify(st), /tok-|accessToken|refreshToken|credentialDir|u-A/);
    // the seat is usable again for the router
    assert.equal((await r.accounts.seatStates("claude")).seats.find((s) => s.seatId === "seat-1").usable, true);
    // answering again stays ok
    assert.equal((await ch(r, "accounts:resign-status", { flowId })).state, "ok");
    assert.equal(r.calls.usage, 1, "not polled again");
  } finally {
    await r.cleanup();
  }
});

test("resign-seat (claude): the background pass lands a login nobody polled for", async () => {
  const r = await rig();
  try {
    const { flowId, tempDir } = await startResign(r);
    r.profiles["tok-A2"] = profileOf("u-A", "a@example.com");
    await writeFile(join(tempDir, ".credentials.json"), credsJson("tok-A2"));
    await r.mgr.tick();
    assert.equal(r.mgr._resigns().get(flowId).state, "ok");
    assert.equal(JSON.parse(await readFile(seatCredsFile(r), "utf-8")).claudeAiOauth.accessToken, "tok-A2");
    assert.equal(r.calls.usage, 1);
  } finally {
    await r.cleanup();
  }
});

test("resign-seat (claude): a DIFFERENT account → failed/different-account with both emails; the seat directory is byte-identical; nothing polled", async () => {
  const r = await rig();
  try {
    await r.accounts.markSeatSignedOut("claude", "seat-1");
    const snapshot = async () => {
      const dir = seatDirOf(r, "seat-1");
      const files = await dirEntries(dir);
      const out = { files, dirMode: await mode(dir) };
      for (const f of files) out[f] = [await readFile(join(dir, f), "utf-8"), await mode(join(dir, f))];
      return out;
    };
    const seatBefore = JSON.stringify(await claudeStored(r));
    const before = await snapshot();
    const { flowId, tempDir } = await startResign(r);
    r.profiles["tok-X"] = profileOf("u-X", "x@example.com");
    await writeFile(join(tempDir, ".credentials.json"), credsJson("tok-X"));

    assert.deepEqual(await ch(r, "accounts:resign-status", { flowId }), {
      state: "failed",
      error: "different-account", message: "You signed in as x@example.com, but this seat is a@example.com. Sign in with a@example.com.",
      expectedEmail: "a@example.com",
      gotEmail: "x@example.com",
    });
    assert.deepEqual(await snapshot(), before, "seat directory byte-identical (content, modes, file list)");
    assert.equal(JSON.stringify(await claudeStored(r)), seatBefore, "the seat's record is unchanged too (still signed out)");
    assert.equal(await r.exists(tempDir), false, "temp directory deleted");
    assert.deepEqual(r.calls.claudeCancel, ["claude-login-seat-1"]);
    assert.equal(r.calls.usage, 0);
    // asking again gives the same answer
    assert.equal((await ch(r, "accounts:resign-status", { flowId })).error, "different-account");
  } finally {
    await r.cleanup();
  }
});

test("resign-seat (claude): a seat with no account uuid is matched by email; with neither it cannot be verified → login-failed, seat untouched", async () => {
  const r = await rig();
  try {
    await r.accounts.mutate("claude", (st) => {
      st.accounts[0].seats.find((s) => s.id === "seat-1").accountUuid = null;
      return st;
    });
    const before = await readFile(seatCredsFile(r), "utf-8");
    // same email, new uuid (profile lookups differ) → accepted, uuid recorded
    r.profiles["tok-A3"] = profileOf("u-A-new", "A@Example.com");
    const a = await startResign(r);
    await writeFile(join(a.tempDir, ".credentials.json"), credsJson("tok-A3"));
    assert.equal((await ch(r, "accounts:resign-status", { flowId: a.flowId })).state, "ok");
    assert.equal((await claudeStored(r)).accountUuid, "u-A-new");

    // a different email on a uuid-less seat → different-account
    await r.accounts.mutate("claude", (st) => {
      st.accounts[0].seats.find((s) => s.id === "seat-1").accountUuid = null;
      return st;
    });
    r.profiles["tok-Q"] = profileOf("u-Q", "q@example.com");
    const b = await startResign(r);
    await writeFile(join(b.tempDir, ".credentials.json"), credsJson("tok-Q"));
    assert.equal((await ch(r, "accounts:resign-status", { flowId: b.flowId })).error, "different-account");

    // neither uuid nor email on the seat → nothing to compare → refused
    await r.accounts.mutate("claude", (st) => {
      const seat = st.accounts[0].seats.find((s) => s.id === "seat-1");
      seat.accountUuid = null;
      seat.email = null;
      return st;
    });
    const keep = await readFile(seatCredsFile(r), "utf-8");
    const c = await startResign(r);
    await writeFile(join(c.tempDir, ".credentials.json"), credsJson("tok-Q"));
    assert.deepEqual(await ch(r, "accounts:resign-status", { flowId: c.flowId }), { state: "failed", error: "login-failed", message: `Sign-in didn't complete. Seat 1 was not changed — try again.` });
    assert.equal(await readFile(seatCredsFile(r), "utf-8"), keep);
    assert.notEqual(before, keep);
  } finally {
    await r.cleanup();
  }
});

test("resign-cancel: stops the login and deletes ONLY the temp directory — even if the new login already landed, the seat is never rewritten; then the flow is unknown", async () => {
  const r = await rig();
  try {
    const before = await readFile(seatCredsFile(r), "utf-8");
    const storeBefore = JSON.stringify(await claudeStored(r));
    const { flowId, tempDir } = await startResign(r);
    r.profiles["tok-A2"] = profileOf("u-A", "a@example.com");
    await writeFile(join(tempDir, ".credentials.json"), credsJson("tok-A2")); // landed, but nobody applied it yet
    assert.deepEqual(await ch(r, "accounts:resign-cancel", { flowId }), { ok: true });
    assert.equal(await r.exists(tempDir), false);
    assert.equal(await r.exists(seatDirOf(r, "seat-1")), true, "the seat directory is never deleted");
    assert.equal(await readFile(seatCredsFile(r), "utf-8"), before, "…nor rewritten");
    assert.equal(JSON.stringify(await claudeStored(r)), storeBefore);
    assert.deepEqual(r.calls.claudeCancel, ["claude-login-seat-1"]);
    assert.equal(r.calls.usage, 0);
    assert.deepEqual(await ch(r, "accounts:resign-status", { flowId }), { state: "failed", error: "unknown-flow", message: accountsErrorMessage("unknown-flow") });
    // unknown / repeated / malformed cancel is still ok
    assert.deepEqual(await ch(r, "accounts:resign-cancel", { flowId }), { ok: true });
    assert.deepEqual(await ch(r, "accounts:resign-cancel", {}), { ok: true });
    assert.deepEqual(await ch(r, "accounts:resign-cancel", { flowId: "nope" }), { ok: true });
  } finally {
    await r.cleanup();
  }
});

test("resign-seat: a second flow for the same seat ends the first one; another seat's flow is left alone", async () => {
  const r = await rig();
  try {
    await r.accounts.mutate("claude", (st) => {
      st.accounts[0].seats.push({ id: "seat-3", label: "Seat 3", email: "c@example.com", accountUuid: "u-C", credentialDir: seatDirOf(r, "seat-3"), status: "ok" });
      return st;
    });
    await mkdir(seatDirOf(r, "seat-3"), { recursive: true });
    await writeFile(seatCredsFile(r, "seat-3"), credsJson("tok-C"));
    const first = await startResign(r, "seat-1");
    const other = await startResign(r, "seat-3");
    const second = await startResign(r, "seat-1");
    assert.notEqual(first.flowId, second.flowId);
    assert.deepEqual(await ch(r, "accounts:resign-status", { flowId: first.flowId }), { state: "failed", error: "login-failed", message: `Sign-in didn't complete. Seat 1 was not changed — try again.` });
    assert.equal(await r.exists(first.tempDir), false, "the old temp directory is gone");
    assert.equal(r.calls.claudeCancel.filter((k) => k === "claude-login-seat-1").length, 1, "the old login is stopped");
    assert.deepEqual(await ch(r, "accounts:resign-status", { flowId: second.flowId }), { state: "pending" });
    assert.deepEqual(await ch(r, "accounts:resign-status", { flowId: other.flowId }), { state: "pending" });
    assert.equal(await r.exists(other.tempDir), true);
    // the first flow's late credentials are never applied
    r.profiles["tok-A2"] = profileOf("u-A", "a@example.com");
    await writeFile(join(second.tempDir, ".credentials.json"), credsJson("tok-A2"));
    assert.equal((await ch(r, "accounts:resign-status", { flowId: second.flowId })).state, "ok");
  } finally {
    await r.cleanup();
  }
});

test("resign-seat: validation — unknown provider / seat, the live seat, a launcher that fails; nothing left behind", async () => {
  const r = await rig();
  try {
    assert.deepEqual(await ch(r, "accounts:resign-seat", { provider: "zzz", seatId: "seat-1" }), { error: "unknown-provider", message: accountsErrorMessage("unknown-provider") });
    assert.deepEqual(await ch(r, "accounts:resign-seat", { provider: "claude", seatId: "seat-99" }), { error: "unknown-seat", message: accountsErrorMessage("unknown-seat") });
    assert.deepEqual(await ch(r, "accounts:resign-seat", { provider: "claude" }), { error: "unknown-seat", message: accountsErrorMessage("unknown-seat") });
    assert.deepEqual(await ch(r, "accounts:resign-seat", { provider: "claude", seatId: "seat-2" }), { error: "live-seat", message: accountsErrorMessage("live-seat") });
    assert.equal(r.calls.claudeStart.length, 0);
    assert.deepEqual(await dirEntries(join(r.paths.seatsRoot, "claude")), ["seat-1", "seat-2"]);
    assert.deepEqual(await ch(r, "accounts:resign-status", {}), { state: "failed", error: "unknown-flow", message: accountsErrorMessage("unknown-flow") });
    assert.deepEqual(await ch(r, "accounts:resign-status", { flowId: "nope" }), { state: "failed", error: "unknown-flow", message: accountsErrorMessage("unknown-flow") });

    const broken = await rig();
    try {
      const mgr = createAccountsManager({
        accounts: broken.accounts,
        seatAssigner: broken.seatAssigner,
        claudeLogin: { start: async () => { throw new Error("/secret/path ENOENT"); }, cancel() {} },
        codex: {},
        log: quiet,
      });
      assert.deepEqual(await mgr.channels["accounts:resign-seat"]({ provider: "claude", seatId: "seat-1" }), { error: "login-failed", message: accountsErrorMessage("login-failed") });
      assert.deepEqual(await dirEntries(join(broken.paths.seatsRoot, "claude")), ["seat-1", "seat-2"], "the temp directory was removed");
    } finally {
      await broken.cleanup();
    }
  } finally {
    await r.cleanup();
  }
});

test("resign-seat: a login that never produces credentials times out — flow failed, temp dir deleted, seat untouched", async () => {
  const r = await rig();
  try {
    const clock = { t: 1_000 };
    const { mgr, calls } = await timedManager(r, clock);
    const before = await readFile(seatCredsFile(r), "utf-8");
    const { flowId } = await mgr.channels["accounts:resign-seat"]({ provider: "claude", seatId: "seat-1" });
    const tempDir = join(r.paths.seatsRoot, "claude", `.resign-${flowId}`);
    await mgr.tick();
    assert.equal(mgr._resigns().get(flowId).state, "pending");
    clock.t += 16 * 60_000;
    await mgr.tick();
    assert.deepEqual(await mgr.channels["accounts:resign-status"]({ flowId }), { state: "failed", error: "login-failed", message: `The sign-in wasn't finished within 15 minutes, so the box stopped waiting. Seat 1 was not changed — try again.` });
    assert.equal(await r.exists(tempDir), false);
    assert.deepEqual(calls.cancel, ["k-seat-1"]);
    assert.equal(await readFile(seatCredsFile(r), "utf-8"), before);
    // a finished flow is forgotten after its time-to-live
    clock.t += 11 * 60_000;
    await mgr.tick();
    assert.equal(mgr._resigns().size, 0);
  } finally {
    await r.cleanup();
  }
});

test("resign-seat: credentials but the profile never answers → login-failed after the grace, seat untouched", async () => {
  const r = await rig();
  try {
    const clock = { t: 1_000 };
    const { mgr } = await timedManager(r, clock);
    const before = await readFile(seatCredsFile(r), "utf-8");
    const { flowId } = await mgr.channels["accounts:resign-seat"]({ provider: "claude", seatId: "seat-1" });
    const tempDir = join(r.paths.seatsRoot, "claude", `.resign-${flowId}`);
    await writeFile(join(tempDir, ".credentials.json"), credsJson("tok-unknown")); // no profile for it
    await mgr.tick();
    assert.equal(mgr._resigns().get(flowId).state, "pending");
    clock.t += 61_000;
    await mgr.tick();
    assert.equal(mgr._resigns().get(flowId).state, "failed");
    assert.equal(await readFile(seatCredsFile(r), "utf-8"), before);
    assert.equal(await r.exists(tempDir), false);
  } finally {
    await r.cleanup();
  }
});

test("usage poll after a sign-in: also after add-seat; a failing poll never fails the flow", async () => {
  const r = await rig();
  try {
    r.profiles["tok-C"] = profileOf("u-C", "c@example.com");
    const { seatId } = await ch(r, "accounts:add-seat", { provider: "claude" });
    assert.equal(r.calls.usage, 0, "nothing until the seat lands");
    await writeFile(join(seatDirOf(r, seatId), ".credentials.json"), credsJson("tok-C"));
    assert.equal((await ch(r, "accounts:seat-status", { seatId })).state, "ok");
    assert.equal(r.calls.usage, 1);

    r.state.usageThrows = true;
    const { flowId, tempDir } = await startResign(r);
    r.profiles["tok-A2"] = profileOf("u-A", "a@example.com");
    await writeFile(join(tempDir, ".credentials.json"), credsJson("tok-A2"));
    assert.equal((await ch(r, "accounts:resign-status", { flowId })).state, "ok", "the flow still succeeds");
    assert.equal(r.calls.usage, 2);
  } finally {
    await r.cleanup();
  }
});

test("resign-seat (codex): a login for the SAME account lands on the seat, the borrowed live login is put back", async () => {
  const r = await rig({ codex: true, claude: false });
  try {
    const dir = join(r.paths.seatsRoot, "codex", "seat-2");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "auth.json"), JSON.stringify({ openai: oauth("cx-B", "gpt-B") }));
    await r.accounts.mutate("codex", (st) => {
      st.accounts[0].seats.push({ id: "seat-2", label: "Seat 2", email: null, accountUuid: "gpt-B", credentialDir: dir, status: "signed-out" });
      return st;
    });
    const out = await ch(r, "accounts:resign-seat", { provider: "codex", seatId: "seat-2" });
    assert.equal(out.connect.shape, "oauth-auto");
    assert.equal(r.calls.codexStart, 1);
    assert.deepEqual(await ch(r, "accounts:resign-status", { flowId: out.flowId }), { state: "pending" });

    await writeFile(r.paths.codexAuthPath, JSON.stringify({ openai: oauth("cx-B2", "gpt-B") }));
    await r.mgr.onProviderLoginLanded({ id: "openai", epoch: 7 });

    const st = await ch(r, "accounts:resign-status", { flowId: out.flowId });
    assert.equal(st.state, "ok");
    assert.equal(st.seat.status, "ok");
    assert.equal(JSON.parse(await readFile(join(dir, "auth.json"), "utf-8")).openai.access, "cx-B2");
    assert.equal(await mode(join(dir, "auth.json")), "600");
    assert.equal(JSON.parse(await readFile(r.paths.codexAuthPath, "utf-8")).openai.access, "cx-A", "the previous live login is back");
    assert.deepEqual(r.calls.restore, ["cx-A"]);
    assert.equal(r.calls.usage, 1);
    assert.doesNotMatch(JSON.stringify(st), /cx-|gpt-B/);
  } finally {
    await r.cleanup();
  }
});

test("resign-seat (codex): a DIFFERENT account → failed/different-account, the seat's file is untouched, the live login is put back", async () => {
  const r = await rig({ codex: true, claude: false });
  try {
    const dir = join(r.paths.seatsRoot, "codex", "seat-2");
    await mkdir(dir, { recursive: true });
    const original = JSON.stringify({ openai: oauth("cx-B", "gpt-B") });
    await writeFile(join(dir, "auth.json"), original);
    await r.accounts.mutate("codex", (st) => {
      st.accounts[0].seats.push({ id: "seat-2", label: "Seat 2", email: null, accountUuid: "gpt-B", credentialDir: dir, status: "signed-out" });
      return st;
    });
    const { flowId } = await ch(r, "accounts:resign-seat", { provider: "codex", seatId: "seat-2" });
    await writeFile(r.paths.codexAuthPath, JSON.stringify({ openai: oauth("cx-C", "gpt-C") }));
    await r.mgr.onProviderLoginLanded({ id: "openai", epoch: 7 });

    assert.deepEqual(await ch(r, "accounts:resign-status", { flowId }), {
      state: "failed",
      error: "different-account", message: "You signed in as a different account, but that isn't the account Seat 2 belongs to. Sign in with the same account.",
      expectedEmail: null,
      gotEmail: null,
    });
    assert.equal(await readFile(join(dir, "auth.json"), "utf-8"), original);
    assert.equal(JSON.parse(await readFile(r.paths.codexAuthPath, "utf-8")).openai.access, "cx-A");
    assert.equal(allSeats((await r.accounts.getStore()).providers.codex).find((s) => s.id === "seat-2").status, "signed-out");
    assert.equal(r.calls.usage, 0);
  } finally {
    await r.cleanup();
  }
});

test("resign-seat (codex): cancel restores nothing it did not take — and a LATE approval is caught by the guard, the live login is put back, the seat untouched", async () => {
  const r = await rig({ codex: true, claude: false });
  try {
    const dir = join(r.paths.seatsRoot, "codex", "seat-2");
    await mkdir(dir, { recursive: true });
    const original = JSON.stringify({ openai: oauth("cx-B", "gpt-B") });
    await writeFile(join(dir, "auth.json"), original);
    await r.accounts.mutate("codex", (st) => {
      st.accounts[0].seats.push({ id: "seat-2", label: "Seat 2", email: null, accountUuid: "gpt-B", credentialDir: dir, status: "signed-out" });
      return st;
    });
    const { flowId } = await ch(r, "accounts:resign-seat", { provider: "codex", seatId: "seat-2" });
    assert.deepEqual(await ch(r, "accounts:resign-cancel", { flowId }), { ok: true });
    assert.equal(await r.exists(dir), true);
    // the user approves the device code anyway: opencode overwrites its slot
    await writeFile(r.paths.codexAuthPath, JSON.stringify({ openai: oauth("cx-B2", "gpt-B") }));
    await r.mgr.onProviderLoginLanded({ id: "openai", epoch: 7 });
    assert.equal(JSON.parse(await readFile(r.paths.codexAuthPath, "utf-8")).openai.access, "cx-A", "the live login is back");
    assert.equal(await readFile(join(dir, "auth.json"), "utf-8"), original, "the seat was never rewritten");
  } finally {
    await r.cleanup();
  }
});

test("resign-seat (codex): one OAuth wait per provider — a second flow (or an add-seat) supersedes the first", async () => {
  const r = await rig({ codex: true, claude: false });
  try {
    const dir = join(r.paths.seatsRoot, "codex", "seat-2");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "auth.json"), JSON.stringify({ openai: oauth("cx-B", "gpt-B") }));
    await r.accounts.mutate("codex", (st) => {
      st.accounts[0].seats.push({ id: "seat-2", label: "Seat 2", email: null, accountUuid: "gpt-B", credentialDir: dir, status: "signed-out" });
      return st;
    });
    const first = await ch(r, "accounts:resign-seat", { provider: "codex", seatId: "seat-2" });
    const second = await ch(r, "accounts:resign-seat", { provider: "codex", seatId: "seat-2" });
    assert.deepEqual(await ch(r, "accounts:resign-status", { flowId: first.flowId }), { state: "failed", error: "login-failed", message: `Sign-in didn't complete. Seat 2 was not changed — try again.` });
    assert.deepEqual(await ch(r, "accounts:resign-status", { flowId: second.flowId }), { state: "pending" });
    const add = await ch(r, "accounts:add-seat", { provider: "codex" });
    assert.ok(add.seatId);
    assert.deepEqual(await ch(r, "accounts:resign-status", { flowId: second.flowId }), { state: "failed", error: "login-failed", message: `Sign-in didn't complete. Seat 2 was not changed — try again.` });
    // the live (borrowed) codex seat is refused
    assert.deepEqual(await ch(r, "accounts:resign-seat", { provider: "codex", seatId: "seat-1" }), { error: "live-seat", message: accountsErrorMessage("live-seat") });
  } finally {
    await r.cleanup();
  }
});

test("the resign channels are registered next to the other accounts channels", async () => {
  const r = await rig();
  try {
    for (const name of ["accounts:resign-seat", "accounts:resign-status", "accounts:resign-cancel"]) {
      assert.equal(typeof r.mgr.channels[name], "function", name);
    }
  } finally {
    await r.cleanup();
  }
});

// ---- the seat list reads the in-memory seat table, not disk + opencode (#76) ----

/**
 * A manager wired like index.mjs: seat states come from a snapshot taken now (the "table"),
 * `refreshSeatStates` re-takes it (one table rebuild). `r.accounts.seatStates` is the direct,
 * slow read — the tests count it or make it hang.
 */
async function tableRig(opts) {
  const probe = { refreshes: 0, directCalls: 0, directHangs: false };
  let table = {};
  let real;
  let rigged;
  const fill = async () => {
    for (const p of ["claude", "codex"]) table[p] = await real(p);
  };
  // What the MANAGER sees as `accounts`: the real service, except that `seatStates` (the direct read) can be made to hang.
  // (The assigner's own table rebuilds keep using the real one.)
  const managerAccounts = new Proxy(
    {},
    {
      get: (_, k) =>
        k === "seatStates"
          ? (p) => (probe.directCalls++, probe.directHangs ? hangs() : real(p))
          : typeof rigged.accounts[k] === "function"
            ? rigged.accounts[k].bind(rigged.accounts)
            : rigged.accounts[k],
    },
  );
  const r = await rig({
    ...opts,
    managerExtra: {
      accounts: managerAccounts,
      readSeatStates: async (p) => table[p] ?? null,
      refreshSeatStates: async () => {
        probe.refreshes++;
        await fill();
      },
    },
  });
  rigged = r;
  real = r.accounts.seatStates.bind(r.accounts);
  await fill();
  return { r, probe, fill };
}
const hangs = () => new Promise(() => {});
const within = (p, ms = 1500) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("did not answer: still waiting on a direct seat read")), ms))]);

test("list, set-mode, set-active, rename and session-seat answer from the table: the direct seat read is never called", async () => {
  const { r, probe } = await tableRig();
  try {
    await r.seatAssigner.resolve("claude", "ses_1");
    probe.directHangs = true;
    const l = await within(ch(r, "accounts:list", {}));
    assert.deepEqual(allViewSeats(l.providers[0]).map((s) => [s.id, s.live, s.status]), [["seat-1", false, "ok"], ["seat-2", true, "ok"]]);
    assert.equal((await within(ch(r, "accounts:set-mode", { provider: "claude", mode: "manual" }))).mode, "manual");
    assert.equal((await within(ch(r, "accounts:set-active", { provider: "claude", seatId: "seat-1" }))).activeSeatId, "seat-1");
    const renamed = await within(ch(r, "accounts:rename", { provider: "claude", kind: "seat", id: "seat-1", label: "Boss" }));
    assert.equal(allViewSeats(renamed).find((s) => s.id === "seat-1").label, "Boss");
    const ss = await within(ch(r, "accounts:session-seat", { sessionId: "ses_1" }));
    assert.equal(ss.seatId, "seat-1", "manual mode: the active seat");
    assert.equal(probe.directCalls, 0);
  } finally {
    await r.cleanup();
  }
});

test("remove-seat (live): the view it returns waits for one table rebuild — the promoted seat reads live", async () => {
  const { r, probe } = await tableRig();
  try {
    await ch(r, "accounts:set-active", { provider: "claude", seatId: "seat-1" });
    const before = probe.refreshes;
    const v = await ch(r, "accounts:remove-seat", { provider: "claude", seatId: "seat-2" });
    assert.deepEqual(allViewSeats(v).map((s) => [s.id, s.live]), [["seat-1", true]], "a table from before the removal would say seat-1 is not live");
    assert.equal(probe.refreshes - before, 1);
  } finally {
    await r.cleanup();
  }
});

test("add-seat (claude): the seat-status that reports ok carries the new seat as ok, never signed-out; a poll of a pending flow rebuilds nothing", async () => {
  const { r, probe } = await tableRig();
  try {
    r.profiles["tok-C"] = profileOf("u-C", "c@example.com");
    const { seatId } = await ch(r, "accounts:add-seat", { provider: "claude" });
    const before = probe.refreshes;
    assert.equal((await ch(r, "accounts:seat-status", { seatId })).state, "pending");
    assert.equal(probe.refreshes, before, "pending: nothing changed, no rebuild");
    await writeFile(join(r.paths.seatsRoot, "claude", seatId, ".credentials.json"), credsJson("tok-C"));
    const st = await ch(r, "accounts:seat-status", { seatId });
    assert.equal(st.state, "ok");
    assert.equal(st.seat.status, "ok");
    assert.ok(probe.refreshes > before);
    const l = (await ch(r, "accounts:list", {})).providers[0];
    assert.equal(allViewSeats(l).find((s) => s.id === seatId).status, "ok");
  } finally {
    await r.cleanup();
  }
});

test("add-seat-confirm: the returned view has the confirmed seat as ok", async () => {
  const { r } = await tableRig();
  try {
    r.profiles["tok-Z"] = profileOf("u-Z", "z@example.com", orgZ);
    const { seatId } = await ch(r, "accounts:add-seat", { provider: "claude", accountId: "acct-1" });
    await writeFile(join(r.paths.seatsRoot, "claude", seatId, ".credentials.json"), credsJson("tok-Z"));
    await ch(r, "accounts:seat-status", { seatId });
    const v = await ch(r, "accounts:add-seat-confirm", { seatId, newAccount: false });
    assert.equal(allViewSeats(v).find((s) => s.id === seatId).status, "ok");
  } finally {
    await r.cleanup();
  }
});

test("resign-status (claude): the seat that was signed out reads ok in the same answer", async () => {
  const { r, fill } = await tableRig();
  try {
    await r.accounts.markSeatSignedOut("claude", "seat-1");
    await fill(); // the table was last built while the seat was signed out
    const { flowId, tempDir } = await startResign(r);
    r.profiles["tok-A2"] = profileOf("u-A", "a@example.com");
    await writeFile(join(tempDir, ".credentials.json"), credsJson("tok-A2"));
    const st = await ch(r, "accounts:resign-status", { flowId });
    assert.equal(st.state, "ok");
    assert.equal(st.seat.status, "ok", "a table built while the seat was signed out would still say signed-out");
  } finally {
    await r.cleanup();
  }
});
