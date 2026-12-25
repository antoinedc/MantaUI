// accountsManager.mjs — the `accounts:*` RPC surface (multi-account spec §8,
// "Contract v2", phase 3): list, mode, active seat, rename, remove, and the
// add-a-seat sign-in flows.
//
// It owns NO storage: the seat store is accounts.mjs, conversation assignments
// are seatAssignment.mjs, usage readings are the usage poller's. This module
// composes them behind one contract the desktop (`httpApi`) and iOS
// (`MantaAPIClient`) both call over `/rpc`. Everything that touches the world
// (the sign-in launchers, opencode's auth store, the filesystem, the clock) is
// injected, so the flows are tested end to end on plain objects.
//
// ERRORS. A refusal the user can act on is a RESULT — `{error: "<code>"}` with a
// code from the contract's closed list — never a throw. Anything unexpected is
// logged server-side and surfaces as ONE safe literal (BET-1460 class 1): these
// channels answer to a person's screen, so a raw fs path or errno never goes out.
//
// THE ADD-SEAT FLOWS
//   Claude: a new directory under the seats root, `claude auth login` run with
//     CLAUDE_CONFIG_DIR pointing at it (the live ~/.claude login is never
//     touched). Progress = that directory's credentials file appearing. The new
//     login is identified (profile call) and placed — or refused as a duplicate,
//     or parked when it belongs to a different org than the account the user
//     chose (they confirm or cancel).
//   Codex: opencode has ONE slot per provider, so the new login BORROWS the live
//     one: when opencode reports the login landed, the new entry is copied into
//     the seat's directory FIRST (it is never lost), then the previous live entry
//     is written back through opencode's own auth API and verified. If that
//     restore fails the new login simply stays live and the previous one is kept
//     as its own seat — a login is never dropped.
//
// A seat is never listed until it is identified and placed; until then it lives
// only in memory (`pending`), its id held back from discovery.
//
// RE-SIGNING AN EXISTING SEAT (`accounts:resign-seat` / `-status` / `-cancel`)
//   The same sign-in machinery, pointed at a seat that already exists and whose
//   login died. The seat is NEVER touched until the new login is proven to be the
//   SAME account:
//     Claude: the login runs against a temp directory beside the seat
//       (`<seatsRoot>/claude/.resign-<flowId>`); on landing, the account must
//       match (uuid, else email) — then the seat's credentials are replaced
//       atomically and its status set ok; otherwise the temp directory is deleted
//       and the seat is byte-identical to before.
//     Codex: the same borrow-the-live-slot mechanics as add-seat; the new login is
//       written to the seat only after the same account-id check, and the previous
//       live login is put back either way.
//   Flows live in memory (`resigns`, by flow id), one per seat, swept and timed
//   out like add-seat flows. Cancel deletes only the temp directory / gives the
//   borrowed live login back — it never removes or rewrites the seat.

import { withErrorMessage, seatSignInFailureMessage, resignFailureMessage } from "./accountsCopy.mjs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { Mutex } from "async-mutex";
import { leastLoadedSeat } from "../shared/seatChoice.mjs";
import {
  ACCOUNT_PROVIDERS,
  addSeatToState,
  allSeats,
  cleanLabel,
  defaultSeatLabel,
  fetchClaudeProfile,
  findSeat,
  nextId,
  perConversationRoutingActive,
  planSeatPlacement,
  readClaudeCredentialsFile,
  readCodexEntryFile,
  removeSeatInState,
  renameInState,
} from "./accounts.mjs";
import { buildProviderView, buildSessionSeat, findSeatView } from "./accountsViews.mjs";

/** The closed list of refusals the contract names (§8). */
// `live-seat` is kept for compatibility but is no longer returned: the live
// seat can be removed (another login is promoted first). `last-seat` = the only
// login of that provider; `no-replacement` = other seats exist but none can
// take over as the live login right now.
export const ACCOUNTS_ERRORS = ["unknown-seat", "invalid-label", "live-seat", "unknown-provider", "login-failed", "last-seat", "no-replacement"];

/** What a person sees when something unexpected breaks (class-1 safe literal). */
export const ACCOUNTS_SAFE_ERROR_MESSAGE = "The box couldn't complete that accounts request.";

export class AccountsError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const LOGIN_TIMEOUT_MS = 15 * 60_000; // a sign-in nobody finished
const PROFILE_GRACE_MS = 60_000; // credentials appeared but the profile call keeps failing
const FINISHED_TTL_MS = 10 * 60_000; // how long an ok/failed result stays answerable
const PARKED_TTL_MS = 30 * 60_000; // how long a different-org login waits for confirmation
const GUARD_TTL_MS = 30 * 60_000; // how long an abandoned Codex wait is still watched

const isProvider = (p) => ACCOUNT_PROVIDERS.includes(p);
const isObj = (v) => v !== null && typeof v === "object";
const isNonEmptyString = (v) => typeof v === "string" && v.length > 0;

/**
 * @param {object} deps
 * @param {ReturnType<import("./accounts.mjs").createAccountsService>} deps.accounts
 * @param {ReturnType<import("./seatAssignment.mjs").createSeatAssigner>} deps.seatAssigner
 * @param {() => Array<object>} [deps.listSeatSnapshots]
 * @param {(provider: string) => Promise<object|null>} [deps.readSeatStates]  where the views read each seat's state:
 *   default is the direct (disk + opencode) `accounts.seatStates`; index.mjs hands it the in-memory seat table (#76)
 * @param {() => Promise<void>} [deps.refreshSeatStates]  one rebuild of what `readSeatStates` reads; awaited before a
 *   view that must show a seat change (a seat landed, was removed, was re-signed). Default: nothing to rebuild.
 * @param {() => number} [deps.now]
 * @param {(nowMs: number) => boolean} [deps.routingActive]
 * @param {(provider: string) => ((kind: string) => number|null)} [deps.kFor]
 * @param {{
 *   start: (configDir: string, seatId: string) => Promise<object>,
 *   cancel: (sessionKey: string) => void,
 * }} deps.claudeLogin  the existing claude-login flow, pointed at a seat directory
 * @param {{
 *   startConnect: () => Promise<object>,  the connect answer; for an `oauth-auto` wait it also carries `epoch`,
 *     the attempt id of the device wait THIS call started (never read afterwards from a global)
 *   readLive: () => Promise<object|null>,  the LIVE login as a V1-shaped entry (active credential)
 *   restoreEntry: (entry: object) => Promise<{ok: boolean}>,
 * }} deps.codex  opencode's OpenAI OAuth flow + its auth store
 */
export function createAccountsManager({
  accounts,
  seatAssigner,
  listSeatSnapshots = () => [],
  readSeatStates = (provider) => accounts.seatStates(provider),
  refreshSeatStates = async () => {},
  now = () => Date.now(),
  routingActive = perConversationRoutingActive,
  // `kFor(provider)` → the provider-bound short-windows-per-long-window reader the
  // seat view's slack reads (absent ⇒ slack unknown; deadlines still show).
  kFor = () => () => null,
  claudeLogin,
  codex,
  fetchProfile = async (token) => (await fetchClaudeProfile(token)).identity ?? null,
  readClaudeCreds = readClaudeCredentialsFile,
  readCodexEntry = readCodexEntryFile,
  fsOps = { mkdir, chmod, writeFile },
  readFileText = (path) => readFile(path, "utf-8"),
  fileExists = (path) => stat(path).then(() => true, () => false),
  newFlowId = () => randomUUID(),
  // Run one usage poll now (the usage poller's tick). Fired after a seat landed
  // or was re-signed so its bars appear without waiting for the next interval.
  refreshUsage = null,
  timings = {},
  log = console,
}) {
  const t = {
    loginTimeoutMs: LOGIN_TIMEOUT_MS,
    profileGraceMs: PROFILE_GRACE_MS,
    finishedTtlMs: FINISHED_TTL_MS,
    parkedTtlMs: PARKED_TTL_MS,
    guardTtlMs: GUARD_TTL_MS,
    ...timings,
  };

  /**
   * In-flight and recently finished add-seat flows, by seat id. Memory only: a
   * restart forgets them (a half-done login simply never becomes a seat).
   * @type {Map<string, {
   *   seatId: string, provider: "claude"|"codex", dir: string, accountId: string|null,
   *   label: string|null, startedAt: number, state: "pending"|"ok"|"failed",
   *   error?: string, orgName?: string|null, identity?: object|null, parked?: boolean,
   *   finishedAt?: number, sessionKey?: string, credsSeenAt?: number,
   *   epoch?: number, prev?: object|null, processing?: boolean, landing?: Promise<void>|null,
   *   cancelRequested?: boolean, requestId?: string, connect?: object
   * }>}
   */
  const pending = new Map();
  /** Abandoned Codex waits still watched, so a late approval cannot swap the live login. */
  const guards = [];
  /** seatId → in-flight status resolution (single-flight, so two polls cannot place twice). */
  const resolving = new Map();
  /**
   * In-flight and recently finished re-sign flows, by flow id. Memory only.
   * @type {Map<string, {
   *   flowId: string, provider: "claude"|"codex", seatId: string, dir: string|null,
   *   startedAt: number, state: "pending"|"ok"|"failed", error?: string,
   *   expectedEmail?: string|null, gotEmail?: string|null, finishedAt?: number,
   *   sessionKey?: string, credsSeenAt?: number, epoch?: number, prev?: object|null,
   *   processing?: boolean, landing?: Promise<void>|null
   * }>}
   */
  const resigns = new Map();
  /** One add / re-sign at a time per provider: seat ids and device waits must never interleave. */
  const providerLocks = { claude: new Mutex(), codex: new Mutex() };
  /** flowId → in-flight Claude re-sign resolution (single-flight, like `resolving`). */
  const resignResolving = new Map();

  /** Poll the usage now, in the background: errors are logged, never thrown, and
   *  never fail the flow that asked. */
  function kickUsage() {
    if (typeof refreshUsage !== "function") return;
    try {
      Promise.resolve(refreshUsage()).catch((e) => log.warn?.("[accounts] the usage refresh after a sign-in failed:", e?.message ?? e));
    } catch (e) {
      log.warn?.("[accounts] the usage refresh after a sign-in failed:", e?.message ?? e);
    }
  }

  // -------------------------------------------------------------------------
  // helpers
  // -------------------------------------------------------------------------

  function requireProvider(provider) {
    if (!isProvider(provider)) throw new AccountsError("unknown-provider");
    return provider;
  }

  async function providerView(provider, { fresh = false } = {}) {
    if (fresh) await refreshSeatStates();
    const states = await readSeatStates(provider);
    if (!states || states.seats.length === 0) return null;
    const store = await accounts.getStore();
    return buildProviderView({
      provider,
      state: store.providers[provider],
      states,
      seatSnapshots: listSeatSnapshots().filter((x) => x?.provider === provider),
      assignments: seatAssigner.assignments(provider),
      routingActive: routingActive(now()),
      nowMs: now(),
      kFor: kFor(provider),
    });
  }

  /** A provider view that must exist (after a change that left it with seats). */
  async function requireView(provider, opts) {
    const view = await providerView(provider, opts);
    if (!view) throw new AccountsError("unknown-provider");
    return view;
  }

  async function makeSeatDir(dir) {
    await fsOps.mkdir(dir, { recursive: true, mode: 0o700 });
    await fsOps.chmod(dir, 0o700);
  }

  async function dropDir(dir) {
    try {
      await accounts.deleteSeatDir(dir);
    } catch (e) {
      log.warn?.("[accounts] deleting a seat directory failed:", e?.message ?? e);
    }
  }

  function seatLabelFor(rec, state) {
    return rec.label ?? defaultSeatLabel(rec.seatId, allSeats(state).length + 1);
  }

  // -------------------------------------------------------------------------
  // flow bookkeeping
  // -------------------------------------------------------------------------

  /** End a flow as failed: abort its login, delete its directory (unless it is
   *  parked awaiting confirmation), let discovery see the id again. */
  async function failFlow(rec, error, { park = false, orgName = null } = {}) {
    rec.state = "failed";
    rec.error = error;
    rec.finishedAt = now();
    if (orgName !== null) rec.orgName = orgName;
    if (park) {
      rec.parked = true;
      return;
    }
    if (rec.provider === "claude" && rec.sessionKey) {
      try {
        claudeLogin.cancel(rec.sessionKey);
      } catch {
        // already gone
      }
    }
    accounts.releaseSeat(rec.provider, rec.seatId);
    await dropDir(rec.dir);
  }

  function finishOk(rec) {
    rec.state = "ok";
    rec.error = undefined;
    rec.parked = false;
    rec.finishedAt = now();
    accounts.releaseSeat(rec.provider, rec.seatId);
    kickUsage();
  }

  /**
   * Resolve a pending Claude sign-in ONCE, single-flight (two callers — the
   * client's poll and the background sweep — must never place the same seat
   * twice). Codex has nothing to poll: opencode's own login event drives it.
   */
  async function resolveFlow(rec) {
    if (rec.state !== "pending") return;
    let run = resolving.get(rec.seatId);
    if (!run) {
      run = (rec.provider === "claude" ? resolveClaude(rec) : Promise.resolve())
        .catch((e) => {
          log.warn?.("[accounts] checking a seat sign-in failed:", e?.message ?? e);
        })
        .finally(() => resolving.delete(rec.seatId));
      resolving.set(rec.seatId, run);
    }
    await run;
  }

  /**
   * The background pass over the flows (run on a short timer by index.mjs, and
   * at the start of every add / status call). A sign-in is resolved by looking
   * at its credentials file, NOT by a client asking: the login can finish after
   * the panel stopped polling, and "Login successful" on the box must end with
   * a seat, not a deleted directory.
   *
   * ORDER IS THE POINT. A pending Claude flow is always resolved FIRST; the
   * timeout only ever applies to a flow that still has no credentials (that
   * rule lives in resolveClaude), so a login that completed just before the
   * deadline — or while nobody was looking — is placed, never dropped.
   */
  async function sweep() {
    const at = now();
    for (const rec of [...pending.values()]) {
      if (rec.state === "pending") {
        if (rec.provider === "claude") {
          await resolveFlow(rec);
        } else if (at - rec.startedAt > t.loginTimeoutMs && !rec.processing) {
          rememberCodexGuard(rec);
          await failFlow(rec, "login-failed");
        }
      }
      if (rec.state !== "pending" && rec.finishedAt !== undefined) {
        const ttl = rec.parked ? t.parkedTtlMs : t.finishedTtlMs;
        if (at - rec.finishedAt > ttl) {
          if (rec.parked) await failFlow(rec, "login-failed");
          pending.delete(rec.seatId);
        }
      }
    }
    for (const rec of [...resigns.values()]) {
      if (rec.state === "pending") {
        if (rec.provider === "claude") {
          await resolveResign(rec);
        } else if (at - rec.startedAt > t.loginTimeoutMs && !rec.processing) {
          rememberCodexGuard(rec);
          await failResign(rec, "login-failed");
        }
      }
      if (rec.state !== "pending" && rec.finishedAt !== undefined && at - rec.finishedAt > t.finishedTtlMs) {
        resigns.delete(rec.flowId);
      }
    }
    for (let i = guards.length - 1; i >= 0; i--) if (guards[i].until <= at) guards.splice(i, 1);
  }

  /** Place an identified login. Resolves the flow to ok / failed(duplicate) /
   *  failed(different-org, parked). */
  async function placeFlow(rec, identity, { skipOrgCheck = false, accountId = rec.accountId } = {}) {
    let planned = null;
    let credentialsMissing = false;
    const defaultAccountLabel = rec.provider === "claude" ? "Claude" : "ChatGPT";
    const credentialFile = join(rec.dir, rec.provider === "claude" ? ".credentials.json" : "auth.json");
    const res = await accounts.mutate(rec.provider, async (state) => {
      const plan = planSeatPlacement({
        state,
        provider: rec.provider,
        identity,
        accountId: skipOrgCheck ? null : accountId,
      });
      if (plan.kind !== "place") {
        planned = plan;
        return null;
      }
      // A seat is never listed without its login: checked inside the store lock,
      // right before the write, so nothing can delete the file in between.
      if (!(await fileExists(credentialFile))) {
        credentialsMissing = true;
        return null;
      }
      const seat = {
        id: rec.seatId,
        label: seatLabelFor(rec, state),
        email: identity?.email ?? null,
        accountUuid: identity?.accountUuid ?? null,
        credentialDir: rec.dir,
        status: "ok",
      };
      return addSeatToState(state, { provider: rec.provider, seat, identity, accountId, defaultAccountLabel });
    });
    if (res.ok) {
      finishOk(rec);
      return;
    }
    if (credentialsMissing) {
      log.warn?.(`[accounts] not listing ${rec.seatId}: its credential file is gone`);
      await failFlow(rec, "login-failed");
    } else if (planned?.kind === "duplicate") {
      await failFlow(rec, "duplicate-login");
    } else if (planned?.kind === "different-org") {
      rec.identity = identity;
      await failFlow(rec, "different-org", { park: true, orgName: planned.orgName });
    } else {
      await failFlow(rec, "login-failed");
    }
  }

  // -------------------------------------------------------------------------
  // Claude status
  // -------------------------------------------------------------------------

  async function resolveClaude(rec) {
    const creds = await readClaudeCreds(join(rec.dir, ".credentials.json"));
    if (!creds?.accessToken) {
      if (now() - rec.startedAt > t.loginTimeoutMs) {
        await failFlow(rec, "login-failed");
      }
      return;
    }
    rec.credsSeenAt ??= now();
    const identity = await fetchProfile(creds.accessToken);
    if (!identity) {
      // The credentials are there but Anthropic did not answer (yet). Give it a
      // minute before calling the sign-in failed.
      if (now() - rec.credsSeenAt > t.profileGraceMs) await failFlow(rec, "login-failed");
      return;
    }
    await placeFlow(rec, identity);
  }

  // -------------------------------------------------------------------------
  // Codex: borrow the live slot, then give it back
  // -------------------------------------------------------------------------

  async function writeSeatAuth(dir, entry) {
    await makeSeatDir(dir);
    const file = join(dir, "auth.json");
    await fsOps.writeFile(file, JSON.stringify({ openai: entry }), { mode: 0o600 });
    await fsOps.chmod(file, 0o600);
  }

  /** The previous login to put back: the snapshot taken at the start, unless its
   *  seat's directory copy is newer (opencode may have refreshed it meanwhile —
   *  restoring a rotated-out refresh token would sign the live login out). */
  async function freshestPrevious(prev) {
    if (!prev) return null;
    try {
      const store = await accounts.getStore();
      const seat = prev.accountId ? findSeat(store.providers.codex, (s) => s.accountUuid === prev.accountId)?.seat : null;
      if (seat?.credentialDir) {
        const copy = await readCodexEntry(join(seat.credentialDir, "auth.json"));
        if (copy && copy.accountId === prev.accountId && (copy.expires ?? 0) > (prev.expires ?? 0)) return copy;
      }
    } catch {
      // the snapshot is still a good answer
    }
    return prev;
  }

  /** Write `entry` back as opencode's live login and VERIFY it took. */
  async function restoreLive(entry) {
    try {
      const r = await codex.restoreEntry(entry);
      if (!r?.ok) return false;
      const now_ = await codex.readLive();
      return Boolean(now_) && now_.access === entry.access;
    } catch {
      return false;
    }
  }

  /** The previous login could not be put back, so the NEW one stays live: make
   *  sure the previous one is its own seat (it usually already is — it was seat 1
   *  — but a login opencode held that the store never saw must not be lost). */
  async function preservePrevious(prev) {
    const store = await accounts.getStore();
    if (findSeat(store.providers.codex, (s) => s.accountUuid === (prev.accountId ?? null))) return;
    const seatId = nextId("seat", [...(await accounts.takenSeatIds("codex")), ...pending.keys()]);
    const dir = accounts.seatDir("codex", seatId);
    await writeSeatAuth(dir, prev);
    const identity = { accountUuid: prev.accountId ?? null, email: null, orgId: null, orgName: null, plan: null };
    await accounts.mutate("codex", (state) =>
      addSeatToState(state, {
        provider: "codex",
        seat: {
          id: seatId,
          label: defaultSeatLabel(seatId, allSeats(state).length + 1),
          email: null,
          accountUuid: identity.accountUuid,
          credentialDir: dir,
          status: "ok",
        },
        identity,
        defaultAccountLabel: "ChatGPT",
      }),
    );
  }

  /** Put the login that was live BEFORE a borrowed-slot sign-in back — unless the
   *  new login is the SAME account (then the fresh entry is the better one to keep
   *  live, and the old tokens may even have been rotated out). If the restore
   *  fails the new login stays live and the previous one is kept as its own seat. */
  async function giveBackLive(prev, newAccountId) {
    const sameAccount = Boolean(newAccountId) && prev?.accountId === newAccountId;
    if (!prev || sameAccount) return;
    const freshest = await freshestPrevious(prev);
    if (!(await restoreLive(freshest))) {
      log.warn?.("[accounts] could not restore the previous Codex login; the new one stays live and the old one becomes its own seat");
      await preservePrevious(freshest);
    }
  }

  /**
   * The Codex login opencode just stored, when it is a NEW one (not the login that was
   * live when the flow began), with the identity it carries; null when there is none.
   */
  async function readLandedCodexLogin(rec) {
    const entry = await codex.readLive();
    const isNew = Boolean(entry) && (!rec.prev || entry.access !== rec.prev.access || entry.refresh !== rec.prev.refresh);
    if (!isNew) return null;
    const identity = {
      accountUuid: typeof entry.accountId === "string" && entry.accountId ? entry.accountId : null,
      email: null,
      orgId: null,
      orgName: null,
      plan: null,
    };
    return { entry, identity };
  }

  /**
   * opencode stored a new login while a Codex add-seat was waiting. While it runs
   * the record is `processing`: nothing may delete its directory (cancel, supersede
   * and the timeout sweep all stand back), and the status reports "finishing". A
   * placement that succeeds wins — the user approved the login — and a cancel that
   * arrived meanwhile only counts if the placement then fails.
   * `landedEpoch` differs from the record's own when the login belongs to an
   * older add the user abandoned (S4): it is used here, and the record's own wait
   * is then watched like any abandoned one.
   */
  function processCodexLanding(rec, { landedEpoch } = {}) {
    if (rec.state !== "pending" || rec.processing) return Promise.resolve();
    rec.processing = true;
    const run = (async () => {
      try {
        const t0 = Date.now();
        const login = await readLandedCodexLogin(rec);
        if (!login) {
          await failFlow(rec, "login-failed");
          return;
        }
        const { entry, identity } = login;
        // 1. The new login is kept in its seat directory BEFORE anything else.
        await writeSeatAuth(rec.dir, entry);
        const t1 = Date.now();
        // 2. The previous live login goes back — unless the "new" login is the
        //    SAME account (a duplicate): then the fresh entry is the better one to
        //    keep live, and the old tokens may even have been rotated out.
        await giveBackLive(rec.prev, identity.accountUuid);
        const t2 = Date.now();
        // 3. The new login becomes a seat (or is refused as a duplicate).
        await placeFlow(rec, identity);
        // Step timings, so a slow placement shows WHERE it was slow.
        log.log?.(`[accounts] codex placement ${rec.seatId}: ${rec.state} — read+save ${t1 - t0}ms, give back live ${t2 - t1}ms, place ${Date.now() - t2}ms`);
        if (landedEpoch !== undefined && rec.epoch !== undefined && landedEpoch !== rec.epoch) {
          guards.push({ prev: rec.prev, epoch: rec.epoch, addSeat: true, until: now() + t.guardTtlMs });
        }
      } catch (e) {
        log.warn?.("[accounts] finishing a Codex sign-in failed:", e?.message ?? e);
        await failFlow(rec, "login-failed");
      } finally {
        rec.processing = false;
        rec.landing = null;
        if (rec.cancelRequested && rec.state !== "ok") pending.delete(rec.seatId);
      }
    })();
    rec.landing = run;
    return run;
  }

  /** Let every Codex landing under way finish (a new sign-in must read the live
   *  login AFTER the previous one was given back, never in the middle of it). */
  async function settleCodexLandings() {
    const runs = [...pending.values(), ...resigns.values()].filter((r) => r.provider === "codex" && r.landing).map((r) => r.landing);
    await Promise.allSettled(runs);
  }

  function rememberCodexGuard(rec) {
    if (rec.provider !== "codex" || !rec.prev) return;
    guards.push({ prev: rec.prev, epoch: rec.epoch, addSeat: !rec.flowId, until: now() + t.guardTtlMs });
  }

  /** An ABANDONED wait landed after all: put the live login back if it changed hands. */
  async function processGuard(g) {
    const entry = await codex.readLive();
    if (!entry || entry.accountId === g.prev.accountId) return;
    const prev = await freshestPrevious(g.prev);
    if (!(await restoreLive(prev))) log.warn?.("[accounts] an abandoned Codex sign-in replaced the live login and it could not be restored");
  }

  /**
   * opencode stored a login for `id` (from rpc.mjs). Only the Codex provider
   * ("openai") matters here.
   * @param {{id: string, epoch?: number}} evt
   */
  async function onProviderLoginLanded({ id, epoch }) {
    if (id !== "openai") return;
    const waiting = (r) => r.provider === "codex" && r.state === "pending" && (epoch === undefined || r.epoch === undefined || r.epoch === epoch);
    const rec = [...pending.values()].find(waiting);
    if (rec) {
      await processCodexLanding(rec);
      return;
    }
    const resign = [...resigns.values()].find(waiting);
    if (resign) {
      await processCodexResignLanding(resign);
      return;
    }
    const at = now();
    // The code approved belongs to an add the user abandoned (superseded by a
    // newer one, or cancelled), while a newer add is still waiting: the intent is
    // "add a seat", so that login is the newer add's. With no successor the
    // guard below puts the previous login back as before.
    if (epoch !== undefined) {
      const gi = guards.findIndex((x) => x.addSeat && x.until > at && x.epoch === epoch);
      const successor = [...pending.values()].find((r) => r.provider === "codex" && r.state === "pending" && !r.processing);
      if (gi >= 0 && successor) {
        guards.splice(gi, 1);
        await processCodexLanding(successor, { landedEpoch: epoch });
        return;
      }
    }
    const g = guards.find((x) => x.until > at && (epoch === undefined || x.epoch === undefined || x.epoch === epoch));
    if (g) {
      guards.splice(guards.indexOf(g), 1);
      await processGuard(g);
    }
  }

  // -------------------------------------------------------------------------
  // re-signing an existing seat
  // -------------------------------------------------------------------------

  /** One OAuth wait per provider: a new Codex sign-in (add or re-sign) supersedes
   *  any older pending one. */
  async function supersedeCodexWaits() {
    for (const old of [...pending.values()]) {
      if (old.provider === "codex" && old.state === "pending" && !old.processing) {
        rememberCodexGuard(old);
        await failFlow(old, "login-failed");
      }
    }
    for (const old of [...resigns.values()]) {
      if (old.provider === "codex" && old.state === "pending" && !old.processing) {
        rememberCodexGuard(old);
        await failResign(old, "login-failed");
      }
    }
  }

  async function dropTempDir(dir) {
    try {
      await accounts.deleteResignDir(dir);
    } catch (e) {
      log.warn?.("[accounts] deleting a re-sign directory failed:", e?.message ?? e);
    }
  }

  /** End a re-sign as failed. The seat itself is never touched here: only the
   *  login process and the temp directory go. A finished (ok) flow stays ok. */
  async function failResign(rec, error, extra = {}) {
    if (rec.state === "ok") return;
    rec.state = "failed";
    rec.error = error;
    rec.finishedAt = now();
    Object.assign(rec, extra);
    await endResignLogin(rec);
  }

  async function endResignLogin(rec) {
    if (rec.provider !== "claude") return;
    if (rec.sessionKey) {
      try {
        claudeLogin.cancel(rec.sessionKey);
      } catch {
        // already gone
      }
    }
    if (rec.dir) await dropTempDir(rec.dir);
  }

  async function finishResignOk(rec) {
    rec.state = "ok";
    rec.error = undefined;
    rec.finishedAt = now();
    await endResignLogin(rec);
    kickUsage();
  }

  /** Is the login that landed the seat's own account? Claude: account uuid, else
   *  email. Codex: account id. "unverifiable" = the seat has nothing to compare. */
  function compareAccount(provider, seat, identity) {
    if (seat.accountUuid) {
      if (!identity?.accountUuid) return "unverifiable";
      return identity.accountUuid === seat.accountUuid ? "same" : "different";
    }
    if (provider === "claude" && seat.email && identity?.email) {
      return seat.email.toLowerCase() === identity.email.toLowerCase() ? "same" : "different";
    }
    return "unverifiable";
  }

  /** The proven-same-account step: replace the seat's credentials atomically, then
   *  mark it ok (and refresh what identification gave us). False = nothing changed
   *  in the store (the seat vanished, or the credential write failed). */
  async function applyResignLogin(rec, identity, content) {
    const wrote = await accounts.replaceSeatCredentials(rec.provider, rec.seatId, content);
    if (!wrote.ok) return false;
    const res = await accounts.mutate(rec.provider, (state) => {
      const found = findSeat(state, (x) => x.id === rec.seatId);
      if (!found) return null;
      found.seat.status = "ok";
      found.seat.credentialDir ??= wrote.dir;
      found.seat.accountUuid = identity?.accountUuid ?? found.seat.accountUuid;
      found.seat.email = identity?.email ?? found.seat.email;
      return state;
    });
    return res.ok;
  }

  /** A login landed for a re-sign: same account → replace; otherwise leave the seat as it was. */
  async function landResign(rec, identity, readContent) {
    const store = await accounts.getStore();
    const seat = findSeat(store.providers[rec.provider], (x) => x.id === rec.seatId)?.seat;
    if (!seat) {
      await failResign(rec, "login-failed"); // the seat was removed meanwhile
      return false;
    }
    const verdict = compareAccount(rec.provider, seat, identity);
    if (verdict === "different") {
      await failResign(rec, "different-account", { expectedEmail: seat.email ?? null, gotEmail: identity?.email ?? null });
      return false;
    }
    if (verdict === "unverifiable") {
      log.warn?.(`[accounts] cannot tell whether the new login is ${rec.seatId}'s account; refusing it`);
      await failResign(rec, "login-failed");
      return false;
    }
    if (!(await applyResignLogin(rec, identity, await readContent()))) {
      await failResign(rec, "login-failed");
      return false;
    }
    await finishResignOk(rec);
    return true;
  }

  async function resolveResignClaude(rec) {
    const file = join(rec.dir, ".credentials.json");
    const creds = await readClaudeCreds(file);
    if (!creds?.accessToken) {
      if (now() - rec.startedAt > t.loginTimeoutMs) await failResign(rec, "login-failed");
      return;
    }
    rec.credsSeenAt ??= now();
    const identity = await fetchProfile(creds.accessToken);
    if (!identity) {
      if (now() - rec.credsSeenAt > t.profileGraceMs) await failResign(rec, "login-failed");
      return;
    }
    await landResign(rec, identity, () => readFileText(file));
  }

  /** Resolve a pending Claude re-sign ONCE, single-flight (the client's poll and the
   *  background sweep must never land the same login twice). Codex is driven by
   *  opencode's login event instead. */
  async function resolveResign(rec) {
    if (rec.state !== "pending") return;
    let run = resignResolving.get(rec.flowId);
    if (!run) {
      run = (rec.provider === "claude" ? resolveResignClaude(rec) : Promise.resolve())
        .catch(async (e) => {
          log.warn?.("[accounts] checking a seat re-sign failed:", e?.message ?? e);
          await failResign(rec, "login-failed");
        })
        .finally(() => resignResolving.delete(rec.flowId));
      resignResolving.set(rec.flowId, run);
    }
    await run;
  }

  /** opencode stored a new login while a Codex re-sign was waiting. */
  function processCodexResignLanding(rec) {
    if (rec.state !== "pending" || rec.processing) return Promise.resolve();
    rec.processing = true;
    const run = (async () => {
      try {
        const login = await readLandedCodexLogin(rec);
        if (!login) {
          await failResign(rec, "login-failed");
          return;
        }
        const { entry, identity } = login;
        const store = await accounts.getStore();
        const seat = findSeat(store.providers.codex, (x) => x.id === rec.seatId)?.seat ?? null;
        const verdict = seat ? compareAccount("codex", seat, identity) : "missing";
        // The seat gets the new login ONLY when it is proven to be the same account
        // — and gets it BEFORE the borrowed slot is given back, so it is never lost.
        const landed = verdict === "same" && (await applyResignLogin(rec, identity, JSON.stringify({ openai: entry })));
        await giveBackLive(rec.prev, identity.accountUuid);
        if (landed) {
          await finishResignOk(rec);
        } else if (verdict === "different") {
          await failResign(rec, "different-account", { expectedEmail: seat.email ?? null, gotEmail: null });
        } else {
          await failResign(rec, "login-failed");
        }
      } catch (e) {
        log.warn?.("[accounts] finishing a Codex re-sign failed:", e?.message ?? e);
        await failResign(rec, "login-failed");
      } finally {
        rec.processing = false;
        rec.landing = null;
      }
    })();
    rec.landing = run;
    return run;
  }

  // -------------------------------------------------------------------------
  // channels
  // -------------------------------------------------------------------------

  async function list() {
    const providers = [];
    for (const provider of ACCOUNT_PROVIDERS) {
      const view = await providerView(provider);
      if (view) providers.push(view);
    }
    return { providers };
  }

  async function setMode({ provider, mode } = {}) {
    requireProvider(provider);
    if (mode !== "auto" && mode !== "manual") throw new AccountsError("unknown-provider");
    const res = await accounts.mutate(provider, (state) => (allSeats(state).length === 0 ? null : { ...state, mode }));
    if (!res.ok) throw new AccountsError("unknown-provider");
    return requireView(provider);
  }

  async function setActive({ provider, seatId } = {}) {
    requireProvider(provider);
    const res = await accounts.mutate(provider, (state) =>
      findSeat(state, (s) => s.id === seatId) ? { ...state, activeSeatId: seatId } : null,
    );
    if (!res.ok) throw new AccountsError("unknown-seat");
    // The stored assignments are not touched: in manual mode the resolver
    // ignores them, and in auto mode the active seat is only a tie-break.
    return requireView(provider);
  }

  async function rename({ provider, kind, id, label } = {}) {
    requireProvider(provider);
    const clean = cleanLabel(label);
    if (!clean) throw new AccountsError("invalid-label");
    if (kind !== "account" && kind !== "seat") throw new AccountsError("unknown-seat");
    const res = await accounts.mutate(provider, (state) => renameInState(state, { kind, id, label: clean }));
    if (!res.ok) throw new AccountsError("unknown-seat");
    return requireView(provider);
  }

  /**
   * The seat that takes over as the box's live login when the live one goes: the
   * provider's active seat if it is another usable seat, else the least-loaded
   * usable one (same ranking as seat assignment). Needs its own directory — only
   * a directory seat has a login to promote. Null when there is none.
   */
  function pickReplacement(provider, states, seatId) {
    const candidates = states.seats.filter((s) => s.seatId !== seatId && !s.live && s.usable && s.dir);
    if (candidates.length === 0) return null;
    if (candidates.some((s) => s.seatId === states.activeSeatId)) return states.activeSeatId;
    const snaps = listSeatSnapshots().filter((x) => x?.provider === provider);
    const bySeat = new Map(snaps.filter((x) => x?.seatId).map((x) => [x.seatId, x]));
    const ranked = candidates.map((s) => bySeat.get(s.seatId) ?? { seatId: s.seatId });
    return leastLoadedSeat(ranked, { activeSeatId: states.activeSeatId })?.seatId ?? candidates[0].seatId;
  }

  async function removeSeat({ provider, seatId } = {}) {
    requireProvider(provider);
    const states = await accounts.seatStates(provider);
    const entry = states?.seats.find((s) => s.seatId === seatId);
    if (!entry) throw new AccountsError("unknown-seat");
    let liveSeatId = states.seats.find((s) => s.live)?.seatId ?? null;
    // The only login of a provider is never removed here (the provider would be
    // left with no seat and no live login) — Disconnect is the way to drop it.
    if (states.seats.length < 2) throw new AccountsError("last-seat");
    if (entry.live) {
      // The live login is about to disappear: make another seat the live one
      // FIRST (otherwise discovery would re-adopt whatever the live slot still
      // holds, straight after the removal). Any failure aborts with nothing
      // changed — the live slot is only overwritten once the replacement's
      // credentials were read successfully.
      const replacement = pickReplacement(provider, states, seatId);
      if (!replacement) throw new AccountsError("no-replacement");
      const made = await accounts.makeSeatLive(provider, replacement, {
        writeCodexEntry: provider === "codex" ? (e) => codex.restoreEntry(e) : undefined,
      });
      if (!made?.ok) throw new Error("promoting a replacement login failed");
      liveSeatId = replacement;
    }
    let removed = null;
    const res = await accounts.mutate(provider, (state) => {
      const out = removeSeatInState(state, seatId, liveSeatId);
      removed = out.seat;
      return out.seat ? out.state : null;
    });
    if (!res.ok || !removed) throw new AccountsError("unknown-seat");
    // The store no longer lists it; now its credentials and its conversations.
    if (removed.credentialDir) await dropDir(removed.credentialDir);
    await seatAssigner.forgetSeat(provider, seatId);
    return requireView(provider, { fresh: true });
  }

  async function addSeat({ provider, accountId, label, requestId } = {}) {
    requireProvider(provider);
    return providerLocks[provider].runExclusive(async () => {
      await sweep();
      // The same request twice (a double-invoked effect, a retried call) is ONE sign-in.
      const key = typeof requestId === "string" && requestId.length > 0 && requestId.length <= 64 ? requestId : null;
      if (key) {
        const same = [...pending.values()].find(
          (r) => r.requestId === key && r.provider === provider && (r.state === "pending" || r.state === "ok"),
        );
        if (same) return { seatId: same.seatId, connect: same.connect };
      }
      let cleanedLabel = null;
      if (label !== undefined && label !== null && label !== "") {
        cleanedLabel = cleanLabel(label);
        if (!cleanedLabel) throw new AccountsError("invalid-label");
      }
      const store = await accounts.getStore();
      if (accountId !== undefined && accountId !== null) {
        if (!store.providers[provider].accounts.some((a) => a.id === accountId)) throw new AccountsError("unknown-seat");
      }
      const args = { accountId: accountId ?? null, label: cleanedLabel, requestId: key ?? undefined };
      return provider === "claude" ? addClaudeSeat(args) : addCodexSeat(args);
    });
  }

  async function addClaudeSeat({ accountId, label, requestId }) {
    const seatId = nextId("seat", [...(await accounts.takenSeatIds("claude")), ...pending.keys()]);
    const dir = accounts.seatDir("claude", seatId);
    accounts.reserveSeat("claude", seatId);
    let connect;
    try {
      await makeSeatDir(dir);
      connect = await claudeLogin.start(dir, seatId);
    } catch (e) {
      log.warn?.("[accounts] starting a Claude seat sign-in failed:", e?.message ?? e);
      accounts.releaseSeat("claude", seatId);
      await dropDir(dir);
      throw new AccountsError("login-failed");
    }
    pending.set(seatId, {
      seatId,
      provider: "claude",
      dir,
      accountId,
      label,
      startedAt: now(),
      state: "pending",
      sessionKey: connect?.sessionKey,
      requestId,
      connect,
    });
    return { seatId, connect };
  }

  async function addCodexSeat({ accountId, label, requestId }) {
    // A login being placed must be given back BEFORE the live slot is read again.
    await settleCodexLandings();
    // Make sure the live login's own seat copy is fresh BEFORE we borrow the slot.
    await accounts.seatStates("codex");
    const prev = await codex.readLive();
    // One OAuth wait per provider: a new add supersedes an older pending one.
    await supersedeCodexWaits();
    const seatId = nextId("seat", [...(await accounts.takenSeatIds("codex")), ...pending.keys()]);
    const dir = accounts.seatDir("codex", seatId);
    accounts.reserveSeat("codex", seatId);
    let started;
    try {
      started = await codex.startConnect();
    } catch (e) {
      log.warn?.("[accounts] starting a Codex seat sign-in failed:", e?.message ?? e);
    }
    if (!isObj(started) || started.shape === "api-key" || !started.shape) {
      accounts.releaseSeat("codex", seatId);
      throw new AccountsError("login-failed");
    }
    // The epoch belongs to the wait THIS call started; it never reaches the client.
    const { epoch, ...connect } = started;
    pending.set(seatId, {
      seatId,
      provider: "codex",
      dir,
      accountId,
      label,
      startedAt: now(),
      state: "pending",
      prev,
      epoch: connect.shape === "oauth-auto" ? epoch : undefined,
      requestId,
      connect,
    });
    return { seatId, connect };
  }

  async function seatStatus({ seatId } = {}) {
    if (!isNonEmptyString(seatId)) throw new AccountsError("unknown-seat");
    await sweep();
    const rec = pending.get(seatId);
    if (!rec) {
      // Not a flow we know — but a seat that already exists is an answer.
      for (const provider of ACCOUNT_PROVIDERS) {
        const view = await providerView(provider);
        const seat = findSeatView(view, seatId);
        if (seat) return { state: "ok", seat };
      }
      return { state: "failed", error: "login-failed" };
    }
    await resolveFlow(rec);
    if (rec.state === "pending") return rec.processing ? { state: "pending", phase: "finishing" } : { state: "pending" };
    if (rec.state === "ok") {
      const seat = findSeatView(await providerView(rec.provider, { fresh: true }), seatId);
      return seat ? { state: "ok", seat } : { state: "failed", error: "login-failed" };
    }
    const error = rec.error ?? "login-failed";
    const out = {
      state: "failed",
      error,
      message: seatSignInFailureMessage({ error, timedOut: now() - rec.startedAt >= t.loginTimeoutMs }),
    };
    if (rec.error === "different-org" && rec.orgName) out.orgName = rec.orgName;
    return out;
  }

  async function confirmSeat({ seatId, newAccount } = {}) {
    const rec = isNonEmptyString(seatId) ? pending.get(seatId) : null;
    if (!rec || !rec.parked || rec.state !== "failed" || !rec.identity) throw new AccountsError("unknown-seat");
    rec.parked = false;
    rec.state = "pending";
    try {
      // "new account": the seat goes where its own org says (a new account, or
      // an existing one for that org). "no": into the account the user chose,
      // org mismatch notwithstanding — they said it belongs there.
      await placeFlow(rec, rec.identity, newAccount === true ? { accountId: null } : { skipOrgCheck: true });
    } catch (e) {
      log.warn?.("[accounts] confirming a seat failed:", e?.message ?? e);
      await failFlow(rec, "login-failed");
      throw new AccountsError("login-failed");
    }
    if (rec.state !== "ok") throw new AccountsError("login-failed");
    return requireView(rec.provider, { fresh: true });
  }

  async function cancelSeat({ seatId } = {}) {
    const rec = isNonEmptyString(seatId) ? pending.get(seatId) : null;
    if (!rec) return { ok: true }; // nothing in flight: already as cancelled as it gets
    if (rec.state === "ok") {
      pending.delete(seatId); // a finished seat is a real seat — leave it be
      return { ok: true };
    }
    // A login that already finished (its credentials are on disk) is placed
    // before anything is dropped: closing the panel must not throw one away.
    if (rec.state === "pending" && rec.provider === "claude") await resolveFlow(rec);
    if (rec.state === "ok") {
      pending.delete(seatId);
      return { ok: true };
    }
    // A login being placed is never torn down: the user approved it. The cancel is
    // remembered and only counts if the placement then fails.
    if (rec.state === "pending" && rec.provider === "codex" && rec.processing) {
      rec.cancelRequested = true;
      return { ok: true };
    }
    if (rec.state === "pending" && rec.provider === "codex") rememberCodexGuard(rec);
    rec.parked = false;
    await failFlow(rec, "login-failed");
    pending.delete(seatId);
    return { ok: true };
  }

  async function resignSeat({ provider, seatId } = {}) {
    requireProvider(provider);
    if (!isNonEmptyString(seatId)) throw new AccountsError("unknown-seat");
    return providerLocks[provider].runExclusive(async () => {
      await sweep();
      const states = await accounts.seatStates(provider);
      const entry = states?.seats.find((x) => x.seatId === seatId);
      if (!entry) throw new AccountsError("unknown-seat");
      // The box's own live login is refreshed by opencode / the CLI itself; signing
      // it in again is out of scope here (a directory copy would just be re-mirrored).
      if (entry.live) throw new AccountsError("live-seat");
      // One flow per seat: an earlier one is ended first.
      for (const old of [...resigns.values()]) {
        if (old.provider === provider && old.seatId === seatId && old.state === "pending") {
          if (provider === "codex") rememberCodexGuard(old);
          await failResign(old, "login-failed");
        }
      }
      return provider === "claude" ? resignClaudeSeat(seatId) : resignCodexSeat(seatId);
    });
  }

  async function resignClaudeSeat(seatId) {
    const flowId = newFlowId();
    // Beside the seats, never inside the seat's own directory: the existing login
    // stays exactly as it is until the new one is proven to be the same account.
    const dir = accounts.seatDir("claude", `.resign-${flowId}`);
    let connect;
    try {
      await makeSeatDir(dir);
      connect = await claudeLogin.start(dir, seatId);
    } catch (e) {
      log.warn?.("[accounts] starting a Claude seat re-sign failed:", e?.message ?? e);
      await dropTempDir(dir);
      throw new AccountsError("login-failed");
    }
    resigns.set(flowId, {
      flowId,
      provider: "claude",
      seatId,
      dir,
      startedAt: now(),
      state: "pending",
      sessionKey: connect?.sessionKey,
    });
    return { flowId, connect };
  }

  async function resignCodexSeat(seatId) {
    await settleCodexLandings();
    // Make sure the live login's own seat copy is fresh BEFORE we borrow the slot.
    await accounts.seatStates("codex");
    const prev = await codex.readLive();
    await supersedeCodexWaits();
    let started;
    try {
      started = await codex.startConnect();
    } catch (e) {
      log.warn?.("[accounts] starting a Codex seat re-sign failed:", e?.message ?? e);
    }
    if (!isObj(started) || started.shape === "api-key" || !started.shape) throw new AccountsError("login-failed");
    const { epoch, ...connect } = started;
    const flowId = newFlowId();
    resigns.set(flowId, {
      flowId,
      provider: "codex",
      seatId,
      dir: null,
      startedAt: now(),
      state: "pending",
      prev,
      epoch: connect.shape === "oauth-auto" ? epoch : undefined,
    });
    return { flowId, connect };
  }

  async function resignStatus({ flowId } = {}) {
    if (!isNonEmptyString(flowId)) return { state: "failed", error: "unknown-flow" };
    await sweep();
    const rec = resigns.get(flowId);
    if (!rec) return { state: "failed", error: "unknown-flow" };
    await resolveResign(rec);
    if (rec.state === "pending") return { state: "pending" };
    if (rec.state === "ok") {
      const seat = findSeatView(await providerView(rec.provider, { fresh: true }), rec.seatId);
      return seat ? { state: "ok", seat } : { state: "failed", error: "login-failed" };
    }
    const error = rec.error ?? "login-failed";
    const seat = findSeatView(await providerView(rec.provider), rec.seatId);
    const out = {
      state: "failed",
      error,
      message: resignFailureMessage({
        error,
        timedOut: now() - rec.startedAt >= t.loginTimeoutMs,
        expectedEmail: rec.expectedEmail ?? null,
        gotEmail: rec.gotEmail ?? null,
        seatLabel: seat?.label,
        email: seat?.email ?? null,
      }),
    };
    if (rec.error === "different-account") {
      out.expectedEmail = rec.expectedEmail ?? null;
      out.gotEmail = rec.gotEmail ?? null;
    }
    return out;
  }

  async function resignCancel({ flowId } = {}) {
    const rec = isNonEmptyString(flowId) ? resigns.get(flowId) : null;
    if (!rec) return { ok: true };
    // A landing already under way finishes first: cancelling never leaves a
    // half-applied seat. (If it succeeded the seat is simply re-signed.)
    const landing = resignResolving.get(flowId) ?? rec.landing;
    if (landing) await landing;
    if (rec.state === "pending") {
      if (rec.provider === "codex") rememberCodexGuard(rec);
      await failResign(rec, "login-failed");
    }
    resigns.delete(flowId);
    return { ok: true };
  }

  async function sessionSeat({ sessionId } = {}) {
    if (!isNonEmptyString(sessionId)) return null;
    const found = seatAssigner.sessionAssignment(sessionId);
    if (!found) return null;
    const provider = found.provider;
    const states = await readSeatStates(provider);
    if (!states) return null;
    const store = await accounts.getStore();
    return buildSessionSeat({
      found,
      state: store.providers[provider],
      states,
      seatSnapshots: listSeatSnapshots().filter((x) => x?.provider === provider),
    });
  }

  // -------------------------------------------------------------------------
  // wiring
  // -------------------------------------------------------------------------

  /** Wrap a channel: contract refusals are results, anything else is one safe literal. */
  function channel(name, fn) {
    return async (input) => {
      try {
        // WS11 D4 (K7): a `{error: code}` result gains the sentence for that code.
        return withErrorMessage(await fn(isObj(input) ? input : {}));
      } catch (e) {
        if (e instanceof AccountsError) return withErrorMessage({ error: e.code });
        log.warn?.(`[accounts] ${name} failed:`, e?.message ?? e);
        throw new Error(ACCOUNTS_SAFE_ERROR_MESSAGE);
      }
    };
  }

  const channels = {
    "accounts:list": channel("accounts:list", list),
    "accounts:set-mode": channel("accounts:set-mode", setMode),
    "accounts:set-active": channel("accounts:set-active", setActive),
    "accounts:rename": channel("accounts:rename", rename),
    "accounts:add-seat": channel("accounts:add-seat", addSeat),
    "accounts:seat-status": channel("accounts:seat-status", seatStatus),
    "accounts:add-seat-confirm": channel("accounts:add-seat-confirm", confirmSeat),
    "accounts:cancel-seat": channel("accounts:cancel-seat", cancelSeat),
    "accounts:remove-seat": channel("accounts:remove-seat", removeSeat),
    "accounts:resign-seat": channel("accounts:resign-seat", resignSeat),
    "accounts:resign-status": channel("accounts:resign-status", resignStatus),
    "accounts:resign-cancel": channel("accounts:resign-cancel", resignCancel),
    "accounts:session-seat": channel("accounts:session-seat", sessionSeat),
  };

  return {
    channels,
    onProviderLoginLanded,
    /** One background pass over the in-flight sign-ins (see `sweep`). */
    tick: sweep,
    // exposed for tests and the wiring in index.mjs
    list,
    setMode,
    setActive,
    rename,
    removeSeat,
    addSeat,
    seatStatus,
    confirmSeat,
    cancelSeat,
    resignSeat,
    resignStatus,
    resignCancel,
    sessionSeat,
    _pending: () => pending,
    _resigns: () => resigns,
    _guards: () => guards,
  };
}
