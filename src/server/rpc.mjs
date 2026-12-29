// Channel -> handler dispatch. Handlers are async (...args) => result.
// Mirrors Electron ipcMain.handle semantics.

import { BOX_CAPABILITIES } from "./boxCapabilities.mjs";
import { buildRequestHandlers } from "./requests/routes.mjs";
import { clientSentVoiceCall, CONFIRM_REQUIRED, unconfirmedSpoken } from "./tracker/settle.mjs";
import { buildArtifactHandlers } from "./work/artifactRpc.mjs";
import { createPageChanges } from "./work/pageChanges.mjs";
import { createPageFeedback } from "./work/pageFeedback.mjs";
import { buildFeedHandlers } from "./work/feedRpc.mjs";
import { buildFailedActionHandlers } from "./work/failedActions.mjs";
import { buildContextHandlers } from "./work/contextRpc.mjs";
import { buildWorkStatusHandlers } from "./work/statusRpc.mjs";
import { RequestError } from "./requests/errors.mjs";
import { buildTopicChannels } from "./topics/channels.mjs";
import { respondSafe500 } from "./safeApiError.mjs";
import { buildKnowledgeChannels } from "./knowledge/routes.mjs";
import { describeInboxCancel, describeInboxSetDelivery } from "./inboxCopy.mjs";
import { settingsOf as autonomySettingsOf, validateAutonomyInput, SETTINGS_UNREADABLE } from "./autonomy.mjs";
import { backgroundCommandNames as defaultBackgroundCommandNames } from "./commandBackground.mjs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { existsSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { latency } from "./latencyStats.mjs";
import { isInteractiveCall, runInteractive } from "./ocLane.mjs";
import { runAsOcSource, BACKGROUND_RPC_CAP } from "./ocSource.mjs";
import { transcribeAudio } from "../shared/groq.mjs";
import { expandTilde } from "../shared/paths.mjs";
import { conversationKindOf, effectiveCacheTtl, explicitCacheTtl, sessionHasPaused } from "../shared/cacheTtlPolicy.mjs";
import {
  selectLatestTokenUsage,
  selectLastAssistantCompletion,
  selectCacheTtlMs,
  computeStaleCache,
} from "../shared/streamInterpretation.mjs";
import { buildContextPayload } from "./sessionContext.mjs";
import { readRecentOrAll } from "./recentMessages.mjs";
import { forgeCredentialSecondary, updateTargetsView } from "./settingsViews.mjs";
import { previewClose, closeSession } from "./sessionClose.mjs";
import { materializeSession, promoteViewWindows } from "./sessionMaterialize.mjs";
import { createSessionUnderAllocator, listChildDirNames, proposeProjectName, proposeScratchName, sharedNameAllocator, validateSessionName, tmuxSafeName, nameTaken } from "./sessionNaming.mjs";
import { formatEndpointStateLine, formatNoHealthyEndpointCopy, providerLinesFor } from "./accountsCopy.mjs";
import { buildAccountRowStates } from "./accountsRowState.mjs";
import { createLauncherFlagWriter, launchersView, resolveLauncherForSpawn } from "./launchersConfig.mjs";
import { listJobs as scheduleListJobs, deleteJob as scheduleDeleteJob, createJob as scheduleCreateJob } from "./schedule.mjs";
import { listSnapshots as usageListSnapshots, listSeatSnapshots as usageListSeatSnapshots, getUsageAlerts as getUsageAlertsImpl, providerIDForAdapter as usageProviderIDForAdapter } from "./usage.mjs";
import {
  listStopped as usageStoppedList,
  armStopped as usageStoppedArm,
  disarmStopped as usageStoppedDisarm,
  stampStoppedLastLooked as usageStoppedStampLastLooked,
  markStoppedRan as usageStoppedMarkRan,
} from "./stoppedStore.mjs";
import { getModelPrefs as modelPrefsGetStore, setModelPrefs as modelPrefsSetStore, seedModelPrefs as modelPrefsSeedStore } from "./modelPrefs.mjs";
import { listHooks as webhookListHooks, deleteHook as webhookDeleteHook } from "./webhooks.mjs";
import { listPages as servePageListStore } from "./servePage.mjs";
import { listOutbox } from "./outbox.mjs";import { publicBaseUrl } from "./gatewayRegister.mjs";
import { createArtifactsService } from "./artifacts.mjs";
import {
  updateSecret as secretsUpdateStore,
  sessionInfoFor as secretsSessionInfoStore,
  deleteSecret as secretsDeleteStore,
} from "./secrets.mjs";
import * as providers from "./providers.mjs";
import * as launchers from "./launchers.mjs";
import * as subscriptionProviders from "./subscriptionProviders.mjs";
import { connectKimiKey, disconnectKimi, KIMI_ROW_ID } from "./kimiRegion.mjs";
import { toDeliverModel } from "./delegate.mjs";
import { shipPush } from "./shipPush.mjs";
import { buildRoutingServices } from "./routingServices.mjs";
import { restartOpencode, runServerSelfUpdate } from "./opencodeAdmin.mjs";
import { pollClaudeLogin, claudeCliStatus, listRoutableModels } from "./opencode.mjs";
import { chooseModel, incumbentStillEligible, describeDecision } from "../shared/modelRouter.mjs";
import { endpointKey } from "../shared/endpointKey.mjs";
import { CACHE_WRITE_MULTIPLIER } from "../shared/routingBoundary.mjs";
import {
  applyRoutingOverrides,
  resolveNowOverride,
  resolveHealthOverride,
} from "../shared/routingOverrides.mjs";
import { backupClaudeCredentials, CREDENTIALS_PATH } from "./claudeAuth.mjs";
import { addApnsToken } from "./push.mjs";
import { getRegistry as pluginsGetRegistry } from "./plugins.mjs";
import { searchMessages, projectsFromSyncState } from "./messageSearch.mjs";
import { stampThreadIds } from "./handoff/thread.mjs";
import { ledgerSummary } from "./modelLedger.mjs";
import { getDb } from "./opencodeDb.mjs";
import { ERROR_STATUS as HANDOFF_ERROR_STATUS } from "./handoff/engine.mjs";
import { loadTopology, planRestore, executeRestore, describeRestore } from "./topology.mjs";
import { createOptimizerSummary } from "./optimizer/summary.mjs";
import { createOptimizerSeries } from "./optimizer/series.mjs";
import { createOptimizerPrices, PRICES_PATH } from "./optimizer/prices.mjs";
import { readJsonSync } from "./jsonStore.mjs";
import { allModels as catalogAllModels, lookupModel as catalogLookupModel, matchModel as catalogMatchModel } from "./modelCatalog.mjs";
import { createModelsTable } from "./modelsTable.mjs";
import { createSessionModelResolver } from "./defaultModel.mjs";
import { goneModel } from "./modelGone.mjs";
import { AGENT_PACKAGE_PREFIX } from "../shared/subagentSync.mjs";
import { createModelsUnidentified } from "./modelsUnidentified.mjs";
import { withLedgerView } from "./ledgerView.mjs";
import { withSummaryView, withSeriesView } from "./optimizer/view.mjs";
import { createModelsPricing, withUnpricedGroups } from "./modelsPricing.mjs";
import { createUsageResumeView } from "./usageResumeView.mjs";
import { MIN_CLIENT } from "./version.mjs";
import { loadChangelog } from "./changelog.mjs";
import { loadAuth } from "./auth.mjs";
import { forgeDiffForCwd, forgeStatus, pullRequestForCwd, shipPullRequest, shipPreview, mergePullRequest, draftGetForCwd, draftCommentForCwd, draftSubmitForCwd, replyThreadForCwd, forgeInbox, forgeDeviceStart, forgeDevicePoll, forgeDeviceCancel, forgeListRepos, forgeCloneStart, forgeCloneStatus, forgeCloneCancel } from "./forge/index.mjs";
import { listRules as forgeListRules, formatIssueRef, parseIssueRef } from "./forgeRules.mjs";
import { clearSignIn } from "./forge/auth.mjs";
import { parseRules as parseForgeRules } from "../shared/forgeRules.mjs";
import { resolveProjectCwd as sharedResolveProjectCwd } from "./projectCwd.mjs";
import { createFiles } from "./files.mjs";
import { validateAndMergeBackgroundWork } from "./backgroundBudget.mjs";
import { createReplyOnce } from "./replyOnce.mjs";
import { keepNamedFiles } from "./promptAttachments.mjs";

// the renderer sends `{id}`; a bare id string is accepted too
const changeIdOf = (input) => (input && typeof input === "object" ? input.id : input);
const slugOf = (input) => (input && typeof input === "object" ? input.slug : input);

// The number of rules (event entries) in a repo's rules YAML — shown in
// Settings [G1] so a valid repo reads "3 rules".
function countForgeRules(yaml) {
  try {
    const parsed = parseForgeRules(String(yaml ?? ""));
    if (!parsed.ok || !parsed.rules?.on) return 0;
    return Object.keys(parsed.rules.on).length;
  } catch {
    return 0;
  }
}

// Same dirname derivation as src/server/index.mjs (line 83) so the script
// path resolves identically. The script lives at <repoRoot>/scripts/
// self-update.sh — `restartOpencode` invokes an absolute binary on PATH;
// this one is repo-local so we resolve it explicitly. Mirrors how the
// server already passes an absolute cwd to tmux/opencode spawning.
//
// Exported (BET-366 reviewer return) so the regression guard in
// src/server/rpc.test.mjs can match the channel routing against the
// exact path the production wiring passes to `runServerSelfUpdate`.
// Without this, a future path-rename here would silently slip past
// the spawn test in opencodeAdmin.test.mjs (which only checks the
// function — it can't see what the IPC channel passes in).
const __dirname = dirname(fileURLToPath(import.meta.url));
export const SELF_UPDATE_SCRIPT = join(
  __dirname,
  "..",
  "..",
  "scripts",
  "self-update.sh",
);

// ---------------------------------------------------------------------------
// BET-354: Claude connect session registry
// ---------------------------------------------------------------------------
//
// One pty per in-flight `claude auth login`. The sessionKey is generated
// by `startClaudeLogin` (uuid), returned to the renderer, and used by
// `pty:spawn`/`pty:write`/`pty:kill` on the existing pty bus — those
// channels operate on whatever sessionKey the renderer holds, the new
// registry just owns the metadata the connect card needs (startedAt for
// the file-mtime progress check, the spawn cwd, and a way to look up the
// session from the claude-status RPC handler).
//
// We DO NOT spawn a second IPty here — the renderer drives that via
// `pty:spawn({launcher:{id:"claude-auth-login"}, sessionKey})` so the
// data/exit events flow through the same bus everything else does.
// `startClaudeLogin` only stamps the metadata; cancelClaudeLogin tears
// it down.
const _claudeLoginSessions = new Map();

/** Test-only: peek the in-flight Claude connect sessions. */
export function _getClaudeLoginSessions() {
  return new Map(_claudeLoginSessions);
}

/** Test-only: clear between scenarios. */
export function _resetClaudeLoginSessions() {
  _claudeLoginSessions.clear();
}

// Device-flow (oauth-auto) callbacks in flight, keyed by provider id.
// opencode's POST /oauth/callback BLOCKS until the user approves on the
// provider's device page, so it is fired detached and its outcome is read
// back by the `oauth-status` action. One entry per provider: a restarted
// flow calls authorize again, which replaces opencode's own pending entry,
// so overwriting here is correct.
const _oauthCallbacks = new Map();

// Monotonic attempt id. EVERY start mints a new one, and a settling callback
// may only write its result if it still owns the provider's slot.
//
// This is load-bearing, not defensive coding. opencode binds each device wait
// to ONE specific user_code: a wait started for code A polls for code A
// forever and can never observe that code B was approved. So the moment a
// second code is minted (a retry, a remount, a double click), the first wait
// is DEAD — it just doesn't know it. Without this guard that dead wait still
// races to write into the same slot, so a stale "failed" can land on top of
// the live attempt's "ok", or vice versa, and the UI reports the wrong
// outcome for the code the user is actually looking at.
let _oauthEpoch = 0;

// Listeners told that opencode STORED a new login for a provider id (a device
// wait that approved, or a typed code that was accepted). The multi-account
// "add a Codex seat" flow borrows opencode's live slot for the new login and
// must act the moment it lands. `epoch` identifies WHICH device wait finished
// (undefined for the typed-code flow). Never fires on failure.
const _oauthLandedListeners = new Set();

/** Subscribe to "a login landed in opencode's store"; returns the unsubscribe. */
export function onProviderOauthLanded(fn) {
  _oauthLandedListeners.add(fn);
  return () => _oauthLandedListeners.delete(fn);
}

function notifyOauthLanded(evt) {
  for (const fn of [..._oauthLandedListeners]) {
    try {
      const r = fn(evt);
      if (r && typeof r.catch === "function") r.catch((e) => console.warn("[provider-auth] landed listener failed:", e?.message ?? e));
    } catch (e) {
      console.warn("[provider-auth] landed listener failed:", e?.message ?? e);
    }
  }
}

/** Test-only: peek the in-flight device-flow callbacks. */
export function _getOauthCallbacks() {
  return new Map(_oauthCallbacks);
}

/** Test-only: clear between scenarios. */
export function _resetOauthCallbacks() {
  _oauthCallbacks.clear();
  _oauthEpoch = 0;
}

/**
 * Fire an oauth-auto (Codex headless) callback DETACHED and record its
 * outcome for the `oauth-status` action to read back. opencode's callback
 * is a blocking device-token poll that settles minutes later — long after
 * the `start` response has gone back to the renderer — so we must not
 * await it here. It can never reject: an unhandled rejection would take
 * the server down, so both settle paths record into the map instead.
 */
function startOauthCallback(oc, id, methodIndex) {
  const epoch = ++_oauthEpoch;
  const startedAt = Date.now();
  _oauthCallbacks.set(id, { startedAt, state: "pending", epoch });
  // Log the START, not just the failures. A wait that HANGS is the failure
  // mode that actually bit us: opencode's device poll has no expiry, so an
  // orphaned wait spins against the provider forever, never settles, and
  // therefore never reaches either branch below. With only failure logging
  // that produced a completely silent, undiagnosable hang.
  console.log(`[provider-auth] ${id}: oauth wait started (attempt ${epoch})`);
  // Only the attempt that still owns the slot may publish its result — see
  // the _oauthEpoch comment. A superseded wait settles into the void.
  const settle = (entry, note) => {
    const current = _oauthCallbacks.get(id);
    if (current?.epoch !== epoch) {
      console.warn(`[provider-auth] ${id}: ignoring superseded attempt ${epoch} (${note})`);
      return;
    }
    _oauthCallbacks.set(id, { ...entry, startedAt, epoch });
  };
  // Detached ON PURPOSE: this promise settles minutes later, long after the
  // `start` response has gone back to the renderer.
  oc.completeProviderOauth(id, methodIndex, "")
    .then((r) => {
      settle(
        r?.ok ? { state: "ok" } : { state: "error", error: r?.error ?? "failed" },
        r?.ok ? "ok" : (r?.error ?? "failed"),
      );
      if (r?.ok) {
        console.log(`[provider-auth] ${id}: oauth wait succeeded (attempt ${epoch})`);
        // Regardless of slot ownership: opencode DID store a login. A wait whose
        // card was abandoned still lands if the user approves later.
        notifyOauthLanded({ id, epoch });
      } else console.warn(`[provider-auth] ${id}: oauth callback failed (${r?.error ?? "failed"})`);
    })
    .catch((e) => {
      settle({ state: "error", error: "unreachable" }, "unreachable");
      console.warn(`[provider-auth] ${id}: oauth callback threw:`, e?.message ?? e);
    });
  return epoch;
}

/**
 * Spawn-side metadata registrar for a Claude login flow. Called by the
 * `opencode:provider-auth start` action when `describeConnectShape` returns
 * `claude-login`. Returns `{action:"start", shape:"claude-login", sessionKey,
 * startedAt, cwd}` to the renderer — the renderer then calls
 * `pty:spawn({sessionKey, launcher:{id:"claude-auth-login"}, cwd})` itself,
 * using the SAME pty bus every terminal/CLI uses. Splitting the metadata
 * stamp from the actual pty.spawn lets the renderer mount a Terminal pane
 * with its normal `useEffect`-driven spawn flow (so the pty is sized to
 * the terminal component's actual rendered cols/rows, not a fixed 80x24).
 *
 * BET-359 fold-in: takes a snapshot of the existing credentials file
 * BEFORE returning the sessionKey, so that if `claude auth login` later
 * overwrites it with garbage we can roll back. The backup path is stored
 * on the session entry and plumbed into `pollClaudeLogin` via the
 * `claude-status` RPC handler. A backup failure (e.g. EACCES on the
 * credentials file) does NOT block the connect flow — the metadata is
 * still stamped and the renderer can still attempt OAuth — but the
 * failure is logged so a future operator can see the safety net wasn't
 * in place.
 */
export async function startClaudeLogin(id, { configDir = null, seatId = null } = {}) {
  const sessionKey = `claude-login-${randomUUID()}`;
  const startedAt = Date.now();
  const cwd = homedir();
  // MULTI-ACCOUNT SEAT SIGN-IN: the login runs with CLAUDE_CONFIG_DIR set to the
  // new seat's own directory (applied by the `pty:spawn` handler below, from
  // this registry — never from anything the renderer sends), so it writes ITS
  // credentials there and never touches the live ~/.claude login. Nothing to
  // back up or roll back, hence no backup here.
  if (configDir) {
    _claudeLoginSessions.set(sessionKey, { id, startedAt, cwd, killed: false, backupPath: null, configDir, seatId });
    return { action: "start", shape: "claude-login", sessionKey, startedAt, cwd };
  }
  // Backup first — strictly BEFORE the renderer can spawn `claude auth
  // login` via the pty bus. If this throws the connect flow dies (we'd
  // rather crash loudly here than silently leave an unprotected file
  // behind); the helper itself is non-throwing, so the only realistic
  // throw is a programmer error (no credentialsFile / no now).
  let backupPath = null;
  let backupResult = null;
  try {
    backupResult = await backupClaudeCredentials({
      credentialsFile: CREDENTIALS_PATH,
      now: startedAt,
    });
    if (backupResult.backedUp) {
      backupPath = backupResult.backupPath;
    } else if (backupResult.reason === "copy-failed") {
      // A real IO error — log so an operator sees the safety net is
      // down, but DO NOT block the connect flow. The renderer's
      // pre-OAuth warning UX lives elsewhere (the connect card already
      // shows the existing login when one's present).
      console.warn(
        "[claude-auth] startClaudeLogin: backup copy failed (%s) — connect flow will proceed without a rollback target",
        backupResult.error,
      );
    }
  } catch (e) {
    // Defensive: backupClaudeCredentials is contractually non-throwing.
    // A throw here is a programmer error in the helper; log + continue
    // so a stale `now` arg or a future code change doesn't take down
    // the whole connect flow.
    console.warn("[claude-auth] startClaudeLogin: backup helper threw:", e?.message ?? e);
  }
  _claudeLoginSessions.set(sessionKey, {
    id,
    startedAt,
    cwd,
    killed: false,
    backupPath,
  });
  return {
    action: "start",
    shape: "claude-login",
    sessionKey,
    startedAt,
    cwd,
  };
}

export function cancelClaudeLogin(sessionKey, { force = false } = {}) {
  const entry = _claudeLoginSessions.get(sessionKey);
  if (!entry) return;
  // A SEAT sign-in (configDir set) belongs to the accounts manager, which ends
  // it through accounts:cancel-seat (force). A client-side card teardown must
  // not drop it: without its record a later spawn of the same session would
  // have no seat directory to write into (see pty:spawn).
  if (entry.configDir && !force) return;
  // The renderer's claude:login-cancel is paired with pty:kill(same
  // sessionKey) — pty.kill handles the IPty teardown; here we just drop
  // the metadata so a fresh start can register under the SAME name.
  _claudeLoginSessions.delete(sessionKey);
}

/**
 * Start a subscription provider's connect flow (the `opencode:provider-auth`
 * "start" action): resolve the auth method, start opencode's OAuth, and answer
 * with the connect SHAPE the renderer drives (`claude-login`, `oauth-auto`,
 * `oauth-code`, `api-key`). Extracted so the multi-account "add a Codex seat"
 * flow starts the SAME flow rather than a copy of it. `onOauthEpoch(epoch)` is
 * told the attempt id of the device wait THIS call started (so a caller can own
 * it without reading the provider's newest attempt afterwards).
 */
export async function providerAuthStart(oc, id, { onOauthEpoch } = {}) {
  const entry = subscriptionProviders.findSubscriptionProvider(id);
  if (!entry) {
    console.warn(
      `[provider-auth] ${id}: not a known subscription provider — falling back to the API-key form`,
    );
    return { action: "start", shape: "api-key" };
  }
  // A row that stands for several opencode providers (Kimi) is key-only by
  // construction: there is no single integration to ask for methods.
  if (entry.regions) return { action: "start", shape: "api-key" };
  const auth = await oc.listProviderAuthMethods();
  const methods =
    auth?.ok && auth.methods && typeof auth.methods === "object"
      ? auth.methods[id]
      : null;
  const resolved = subscriptionProviders.resolveAuthMethod(entry, methods);
  if (!resolved) {
    // No OAuth / no usable method → the renderer switches to the
    // API-key form (Kimi path). Mirrors the "use the generic API-key
    // path" contract in resolveAuthMethod's docstring.
    //
    // For anthropic this almost always means the Claude auth plugin
    // (manta-claude-max) did not load, so say so — this branch used to be
    // silent and the resulting API-key prompt was undiagnosable.
    console.warn(
      `[provider-auth] ${id}: no auth method resolved from ${
        methods ? `${methods.length} advertised method(s)` : "no /provider/auth entry"
      } — falling back to the API-key form`,
    );
    return { action: "start", shape: "api-key" };
  }
  // A key method has no OAuth to start: answer the API-key form directly
  // (starting OAuth on it would fail and log a "falling back" warning every time).
  if (resolved.method?.type === "api") return { action: "start", shape: "api-key" };
  const oauth = await oc.startProviderOauth(id, resolved.index);
  // A FRESH box has no ~/.claude/.credentials.json yet, and the Claude
  // auth plugin's authorize() throws when it has no account to switch
  // to (it indexes accounts[0] on an empty list). That is EXACTLY the
  // state the claude-login flow exists to resolve — it runs
  // `claude auth login` ON the box to CREATE those credentials — so
  // returning the API-key form here was a catch-22: the only path that
  // can connect a Claude subscription was unreachable until you were
  // already connected. Every fresh box hit it.
  //
  // So do not bail on a failed authorize. Ask describeConnectShape with
  // a null authorize response: for anthropic + a resolved oauth method
  // it yields "claude-login" (pinned by
  // `describeConnectShape(r, null, "anthropic")` in
  // subscriptionProviders.test.mjs). A provider that genuinely has no
  // OAuth to offer still falls through to the key form below.
  const authorize = oauth?.ok ? oauth : null;
  const shape = subscriptionProviders.describeConnectShape(
    resolved,
    authorize,
    id,
  );
  if (!authorize && shape !== "claude-login") {
    console.warn(
      `[provider-auth] ${id}: authorize failed (${
        oauth?.error ?? "no response"
      }) and shape=${shape} — falling back to the API-key form`,
    );
    return { action: "start", shape: "api-key" };
  }
  // BET-354: when describeConnectShape returns "claude-login", we
  // also need to spawn `claude auth login` on the box. The renderer
  // will drive it via the existing pty bus + the new
  // `claude:login-status` channel. We return the sessionKey + the
  // generated startedAt so the renderer can show a live terminal
  // pane and the poller can detect completion via file mtime.
  if (shape === "claude-login") {
    return await startClaudeLogin(id);
  }
  // oauth-auto (Codex headless): opencode's callback blocks until the
  // user approves on the device page. Fire it detached and let the
  // renderer poll the outcome via `oauth-status`.
  if (shape === "oauth-auto") {
    const epoch = startOauthCallback(oc, id, resolved.index);
    onOauthEpoch?.(epoch);
  }
  return {
    action: "start",
    shape,
    url: authorize?.url || undefined,
    instructions: authorize?.instructions || undefined,
    methodIndex: resolved.index,
  };
}

export async function dispatch(handlers, channel, args) {
  const fn = handlers[channel];
  if (!fn) throw new Error(`unknown rpc channel: ${channel}`);
  // A person's send, answer, Stop or pending-ask read takes the interactive lane to opencode, never the main pool's queue (ocLane.mjs).
  if (isInteractiveCall(channel, args)) return runAsOcSource(`rpc:${channel}`, () => runInteractive(() => fn(...args)));
  // Every other rpc is counted under its channel (`[latency] oc-req`). The app's start-up fan-out over every chat session
  // (`{ background: true }`) is its OWN source, capped at a few reads in flight, so it can never fill the main pool for the reads a person is
  // waiting on, and a person's read of the same channel is never held behind it (ocSource.mjs).
  const background = (channel === "opencode:permissions" || channel === "opencode:questions") && args?.[1]?.background === true;
  if (background) return runAsOcSource(`rpc:${channel}:background`, () => fn(...args), { cap: BACKGROUND_RPC_CAP });
  return runAsOcSource(`rpc:${channel}`, () => fn(...args));
}

// Build the full handler map. Accepts { tmux, oc, pty, bus, local, authPair, push, serverVersion, runServerSelfUpdate } where:
//   tmux                — src/server/tmux.mjs namespace
//   oc                  — src/server/opencode.mjs namespace
//   pty                 — src/server/pty.mjs namespace
//   bus                 — event bus created by createBus() in events.mjs
//   local               — src/server/local.mjs namespace (git/fs/config/clipboard stubs)
//   authPair            — () => authEngine.pair(); the `auth:pair` channel wraps it.
//   push                — src/server/push.mjs namespace (BET-181: APNs token registration dispatch).
//   serverVersion       — string, package.json `version` read once at startup (same
//                         value `GET /api/version` returns). The `server:version`
//                         channel returns it in-process so the renderer avoids an
//                         HTTP round-trip on every Settings mount.
//   opencodeVersion     — string, the pinned OpenCode version this release ships
//                         (BET-428). Surfaced in the same `server:version`
//                         response so Settings → About can render it without a new
//                         IPC channel.
//   runServerSelfUpdate — the box's self-update spawner (BET-366 reviewer return).
//                         Injected so the regression guard in rpc.test.mjs can
//                         stub the spawn and assert the `server:update-apply`
//                         IPC channel routes to it with the right script path.
//                         Production callers (src/server/index.mjs) pass the
//                         real `runServerSelfUpdate` from opencodeAdmin.mjs.
//                         `restartOpencode` is still module-imported (no IPC
//                         regression guard is pinned to it today).
// Channel key strings MUST match IPC.* values in src/shared/types.ts.
// Arg shapes MUST match what src/preload/index.ts packs per channel.

// Hard cap on the CLI probe inside `server:update-check`. The detector's own
// per-probe timeouts bound version reads, but `fetchLatest` has no AbortSignal
// — a wedged network call could hang the whole click. Matches the renderer's
// 15s server-leg timeout so the two can't disagree about what "a check that
// just didn't answer" means.
const CLI_PROBE_TIMEOUT_MS = 15_000;

/**
 * Bound a CLI-probe promise with a hard timeout. On expiry it REJECTS, which
 * the `server:update-check` handler treats as "return without targets" — a CLI
 * probe must never be able to break the box-update check.
 */
function withCliProbeTimeout(promise, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("cli probe timeout")), timeoutMs);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

// BET-1453: the opencode session ids that actually exist on the box, for
// planRestore's gone-session filter. The `null` is LOAD-BEARING: returning an
// EMPTY SET for an unreachable opencode would make planRestore discard the
// user's entire restore. Unknown must mean "do not filter", never "nothing
// survives".
async function knownOpencodeSessionIds(oc) {
  try {
    const sessions = await oc.listSessions();
    if (!Array.isArray(sessions)) return null;
    return new Set(sessions.map((s) => s?.id).filter(Boolean));
  } catch { return null; }
}

// File explorer channels (fs:resolve-paths / fs:list / fs:git-status); real fs + git.
const explorerFiles = createFiles();

// Retired settings: a config write of these is ignored (an older desktop may still send them), and any stored copy is
// dropped on the next config write of any kind.
//   - the per-subsystem budget caps, retired by the single background budget (spec 2026-11-17 §9);
//   - the retired CTO feature's settings (spec 2026-12-04-remove-cto): the `cto` block, the top-level `cto*` keys and
//     `openaiApiKey` (the key of the CTO's voice call; nothing else read it).
const RETIRED_CONFIG_KEYS = [
  "ctoAmbientCap",
  "ctoAmbientCapUsd",
  "ctoNightCapUsd",
  "cto",
  "ctoEnabled",
  "ctoTier",
  "ctoDigestPush",
  "ctoAutonomyThreshold",
  "ctoStyle",
  "ctoHouseRules",
  "ctoOvernight",
  "openaiApiKey",
];
// A dotted write into the retired `cto` block (e.g. "cto.enabled") is retired with it.
const isRetiredConfigKey = (k) => RETIRED_CONFIG_KEYS.includes(k) || k.startsWith("cto.");

const NO_SERVERS = { ok: false, code: "failed", message: "This box can't manage servers." };

export function buildHandlers({
  projectStart,
  tmux,
  oc,
  pty,
  bus,
  local,
  syncState,
  authPair,
  push,
  serverVersion,
  opencodeVersion,
  // "What's new" window: the parsed CHANGELOG.md and the box identity the desktop
  // keys its acknowledgements on. Injectable so tests never read the real
  // CHANGELOG.md or ~/.manta/auth.json.
  loadChangelog: loadChangelogImpl = loadChangelog,
  loadBoxAuth = () => loadAuth(),
  // The history store's reader (dbOffload.runDbTask). Injected: absent, nothing here opens the box's opencode.db.
  runDbTask,
  runServerSelfUpdate,
  // BET-1319: injectable so the disconnect restart is testable without a live
  // systemd unit. Defaults to the real module import (the `opencode:restart`
  // channel and claude-login path use the import directly; this is DISCONNECT
  // only). Production index.mjs does not pass it → the default is used,
  // identical to before.
  restartOpencode: restartOpencodeImpl = restartOpencode,
  // injectable so a test can see what forge:ship hands the forge (its push must be `shipPush`)
  shipPullRequest: shipPullRequestImpl = shipPullRequest,
  // The Kimi key check calls Kimi's own API (src/server/kimiRegion.mjs); injectable so tests never touch the network.
  kimiFetch = fetch,
  checkServerUpdate = () => Promise.resolve({ available: false }),
  // Box-side CLI update detector (BET-1096). Null when not wired — the
  // `server:update-check` handler then returns the box verdict WITHOUT
  // `targets`, exactly as an older box would.
  cliDetector = null,
  // Hard bound on the CLI probe, injectable for tests (defaults to 15s).
  cliProbeTimeoutMs = CLI_PROBE_TIMEOUT_MS,
  // Single-CLI upgrade (BET-1162): upgrades exactly ONE installed CLI by catalog
  // id, reusing the shared cliDetector + runUpgrade spawn. Injected via
  // buildHandlers deps (like runServerSelfUpdate / cliDetector) so the routing
  // test can stub it; production wiring passes src/server/cliUpdates.mjs's
  // upgradeCli. Null when not wired → the channel answers `{ok:false,
  // error:"no upgrade path"}` rather than throwing.
  upgradeCli = null,
  delegate,
  // Routines engine (src/server/routines.mjs). Null when not wired (tests): every
  // `routines:*` channel then answers a plain sentence instead of throwing a TypeError.
  routines = null,
  // The name of a model a chat holds that can't be used any more, else null (modelGone.unavailable). Null when not wired (tests).
  modelUnavailable = null,
  // Shared-knowledge engine (src/server/knowledge/engine.mjs). Null when not wired (tests): every
  // `knowledge:*` channel then answers 503.
  knowledge = null,
  // WS02 (SF-4): the box's reading of background-job records (read-only refusal,
  // job view, list labels, approve rule check). Null when not wired (tests).
  delegateView = null,
  // The chat supervisor's record of the USER's Stop (src/server/chatSupervisor.mjs): told BEFORE the interrupt is sent, so the end that follows is known
  // to be theirs and is never woken. Null when not wired (tests).
  noteUserStop = null,
  // Agents engine (src/server/agents.mjs). Null when not wired (tests): the `agents:*` channels then answer a sentence.
  agents = null,
  requests = null,
  // The work-modes artifact record (src/server/work/artifactBook.mjs). Null when not wired (tests): its channels then answer 503.
  artifactBook = null,
  // (slugs) => { slug: name }: the projects' names as the sidebar shows them, for the artifact lists. Null when not wired (tests): the rows then keep the slug.
  artifactProjectNames = null,
  // Share link of a page (work/pageShare.mjs). Null when not wired (tests): `artifacts:share-page` then answers 503.
  pageShare = null,
  // The registry slug of the project a session belongs to (work/wiring.mjs `projectOfSession`), or null. Not wired (tests): `artifacts:list` then says nothing about it, as an older box does.
  projectOfSession = null,
  // Which project's secrets a conversation gets (secretAccess.mjs): the secrets:list and secrets:set channels.
  secretAccess = null,
  // The work-modes context text engine (src/server/work/contextText.mjs): `needs:context` reads what it wrote. Null when not wired (tests): the channel answers 503.
  contextText = null,
  failureContext = null,
  // The work-modes project feed (src/server/work/feed.mjs): `work:project`, `work:activity`, `work:item`. Null when not wired (tests): they answer 503.
  workFeed = null,
  // What the person can do about a failed task (src/server/work/failedActions.mjs): `work:run-again`, `work:drop`. `{ engine, handle }`; null when not wired (tests): they answer 503.
  workActions = null,
  // The work-modes status reads (src/server/work/statusRpc.mjs). Null when not wired (tests): its channels then answer 503.
  workStatus = null,
  // The lock screen card's tokens (src/server/activityPush.mjs). Null when not wired (tests): its channels then answer 503.
  activityCards = null,
  // The box's shared Needs-you read (one computation per window, shared with the summaries and the status counts). Without it the engine's own is called.
  readNeedsYou = null,
  spokenNotes = null, // one prompt per spoken noteId (spokenNotes.mjs)
  voice = null, // voice mode (voice/wiring.mjs); null when not wired (tests): voice:status then says off
  // The box's keyed single-flight memo (src/server/work/needsMemo.mjs `createReadMemos`): `agents:conversations` and `agents:tasks` are read through it. Without it they are read directly.
  agentReads = null,
  // The topic planner (src/server/topics/wiring.mjs). Null when not wired (tests): `topics:migration` answers 503.
  topics = null,
  // The list of asks (src/server/asks/read.mjs): `asks:list`, `asks:find`, `asks:seen`. Null when not wired (tests): the list is off.
  asksRead = null,
  // `/clear` replaced a chat with a new one (asks/work.mjs `noteCleared`): a side chat's replacement stays a side chat.
  noteCleared = null,
  // The box-wide research sources store (src/server/researchSources.mjs). Null when not wired (tests): the `research:sources-*` channels answer 503.
  researchSources = null,
  // The user's own servers (serversApi.mjs). Null when not wired (tests): `servers:*` then answers that it failed.
  servers = null,
  progress,
  voiceNotes,
  contextLimitFor = () => null,
  // BET-1252: the routing-services readers. Null/absent → the assembly degrades
  // to absent services and the router returns the incumbent (routing inert).
  routingCatalogIndex = null,
  routingProviderHealthState = () => null,
  // W4/BET-1536: the endpoint register's routing snapshot (() => ({key: state})).
  // Null → no endpoint-health context (routing inert on that axis).
  routingEndpointHealthSnapshot = () => null,
  routingEndpointSummary = () => null,
  // Optimizer P2.3 (BET-1345): the optimizer pacing state
  // (src/server/optimizer/pacing.mjs). Plugged into buildRoutingServices so the
  // router's cost stage sees the pacing shadow price when the optimizer switch
  // is on. Null/absent → pressure absent → route exactly as today.
  routingPacing = null,
  // BET-1244: the filtered catalogue for routing:choose — listRoutableModels
  // (S1c) is the ONE place routing consent is computed; routing:choose gets the
  // filtered catalogue from it, never a second filter. Injectable for tests.
  routingListRoutableModels = listRoutableModels,
  // BET-1244: the provider-health engine (createProviderHealth) exposing
  // `retry` for the Accounts "Try again" action. Null when not wired → the
  // accounts:retry channel answers a non-empty failure message, never a throw.
  providerHealth = null,
  // #72: usage adapter id -> the opencode providerID holding its key (a region-split
  // adapter, Kimi, answers the region that holds the key; null when none does).
  // accounts:retry maps the Kimi row to it. Default: usage.mjs's own lookup.
  providerIDForAdapter = usageProviderIDForAdapter,
  // BET-1335: the observe-mode masking counterfactual store (optimizer/
  // counterfactual.mjs), created + wired in index.mjs. Null when not wired →
  // the optimizer:summary degrades to empty counterfactual fields.
  counterfactualStore = null,
  // BET-1336: the quota-window forecast-at-reset read sources. `usageSnapshots`
  // returns the current usage snapshot set (index.mjs wires usage.mjs
  // listSnapshots); `usageHistory` returns the observation history (index.mjs
  // wires usage.mjs getUsageHistory). Null/none when not wired → the summary's
  // `windows` is empty, matching the pre-P1.4 placeholder.
  usageSnapshots = () => [],
  usageHistory = () => ({}),
  // Seat-placement K calibration store (src/server/usageCalibration.mjs). Null
  // when not wired (tests) → `usage:calibration` answers an empty provider map.
  usageCalibration = null,
  // BET-1343: the shared memoized `optimizer:summary` read model, hoisted to
  // index.mjs. Null when not injected → this builds its own (tests / fallback).
  optimizerSummary = null,
  // BET-1369: the shared windowed `optimizer:series` read model, hoisted to
  // index.mjs. Null when not injected → this builds its own (tests / fallback).
  optimizerSeries = null,
  // Sticky-trims C1: the shared memoized price reader ({ get, invalidate },
  // createOptimizerPrices) hoisted to index.mjs so the RPC channel, the
  // GET /api/optimizer/prices route and the set-model-cost invalidation share
  // ONE memo. Null when not injected → this builds its own (tests / fallback).
  optimizerPrices = null,
  // Sticky-trims C6: the writer behind `opencode:set-model-cost`. Injectable so
  // tests never PATCH a live opencode (the default is the real PATCH /global/config
  // writer in providers.mjs).
  setModelCost = providers.setModelCost,
  // WS09 (models:* / usage:alerts): the outcome-aware writers and the running
  // alert engine are injectable so tests never touch a live opencode.jsonc.
  setModelCostDetailed = providers.setModelCostDetailed,
  syncSubagentsDetailed = providers.syncSubagentsDetailed,
  // The prompt-cache TTL reader / writer behind `config:get` / `config:update` (injectable for the same reason).
  readCacheTtl = providers.readCacheTtl,
  syncCacheTtl = providers.syncCacheTtl,
  // WS11 D4: the custom endpoints behind `opencode:get-providers` (injectable for tests).
  getProviderEndpoints = providers.getProviderEndpoints,
  // `opencode:set-providers` writer (injectable so a test never edits a live opencode.jsonc).
  setProviders = providers.setProviders,
  // WS11 D5: the one session-name allocator (injectable so a test gets a fresh one).
  nameAllocator = sharedNameAllocator,
  getUsageAlerts = getUsageAlertsImpl,
  // The background work budget (src/server/backgroundBudget.mjs). Null when not wired (tests) →
  // `background:status` answers 503.
  backgroundBudget = null,
  // Multi-account phase 3: the `accounts:list` / `accounts:set-mode` / … surface
  // (src/server/accountsManager.mjs). Null when not wired (tests that do not
  // exercise it) → those channels are simply absent.
  accountsManager = null,
  // K3/K4: the stream interpreter that owns the pending-user-message list.
  // Null when not wired (tests) → opencode:inbox* answer a clear error.
  streamInterp = null,
  // WS11 D10: adds `plan` to a plan_exit question (null in a bare test harness).
  questionsDecorator = null,
  // WS11 D7: the per-window status aggregator (null in a bare test harness).
  sessionStatus = null,
  // WS11 D6: (session, windowIndex) → is a terminal window mid-turn (the status poller's latest batch).
  terminalRunning = () => false,
  // WS11 D2: the shared "which model is this session measured against" resolver
  // (sessionContext.mjs). Null (tests) → the last reply's model, labelled so.
  contextModels = null,
  // N3: `backgroundCommandNames(directory) → Promise<Set<string>>` — the names
  // whose definitions provably run in the background (commandBackground.mjs).
  // Injectable for tests; the default reads the real definitions.
  backgroundCommandNames = defaultBackgroundCommandNames,
  // Auto-handoff (src/server/handoff/): the engine facade. Null when not wired
  // (tests) → admissions take the raw route and the handoff:* channels answer
  // an actionable error.
  handoff = null,
  // The Summary model setting (src/server/summaryModel.mjs `createSummaryModel`).
  // Null when not wired (tests) → the summary-model:* channels answer an
  // actionable error, titles are skipped (never an opencode-chosen model), and
  // provider connect/disconnect has no reconciler to nudge.
  summaryModel = null,
  // The user's provider order for hidden work (src/server/providerOrder.mjs). Null when not wired (tests): `providers:order-*` answer 503.
  providerOrder = null,
  // A provider connected or disconnected: the default model may now be settable (defaultModel.mjs, wired in index.mjs).
  onModelsChanged = null,
}) {
  function requireHandoff() {
    if (!handoff) throw Object.assign(new Error("auto-handoff isn't available on this box"), { code: "unavailable", name: "HandoffError" });
    return handoff;
  }
  function requireSummaryModel() {
    if (!summaryModel) throw Object.assign(new Error("The summary model setting isn't available on this box."), { rpcStatus: 503 });
    return summaryModel;
  }
  // A provider connected / disconnected: the Summary model may need a new pick.
  // Detached — the connect response must not wait on (or fail with) the reconciler.
  const nudgeSummaryModel = () => {
    onModelsChanged?.();
    void Promise.resolve(summaryModel?.reconcile?.()).catch((e) => console.warn("[summary-model] reconcile after a provider change failed:", e?.message ?? e));
  };
  // The project lists answered straight from tmux carry `threadId` like the session list does.
  // Takes a list, or a reply carrying one as `projects`.
  const withThreadIds = (reply) => {
    if (!handoff?.threadResolver) return reply;
    if (Array.isArray(reply)) return stampThreadIds(reply, handoff.threadResolver());
    return Array.isArray(reply?.projects) ? { ...reply, projects: stampThreadIds(reply.projects, handoff.threadResolver()) } : reply;
  };
  // The read options of a `view` read: which message holds the session's handoff text.
  const handoffViewOpts = (sessionId, opts) => (opts?.view === true && handoff?.handoffMessageOf ? { handoffMessage: handoff.handoffMessageOf(sessionId) } : {});
  function handoffExpired() {
    return Object.assign(new Error("This handoff has expired."), { code: "expired", name: "HandoffError" });
  }
  const sessionModels = createSessionModelResolver({
    listModels: () => oc.listModels({}, { strict: true }),
    configGet: () => local.configGet(),
    getModelPrefs: () => modelPrefsGetStore(),
    lastReplyModel: (sid) => oc.lastUsedModelStrict(sid),
    readSession: (sid) => oc.readSession(sid),
    agentModel: (directory, agent) => oc.getAgentModel(directory, agent),
  });
  const liveSessionOf = (sessionId) => handoff?.resolveAdmissionTarget?.(sessionId).target ?? sessionId;
  async function isAgentChat({ sessionId, agent }) {
    const runsAs = agent || (await oc.readSession(liveSessionOf(sessionId)))?.session?.agent;
    return typeof runsAs === "string" && runsAs.startsWith(AGENT_PACKAGE_PREFIX);
  }
  // A chat whose model is gone, unticked or signed out is refused by name (spec no-auto-model §3): never sent on another one.
  async function assertChatModel(input, model) {
    let name = model && modelUnavailable ? await modelUnavailable(model, "main") : null;
    // an agent's own chat runs on the agent's model, which was chosen from the background ticks
    if (name && (await isAgentChat(input))) name = await modelUnavailable(model, "sub");
    if (name) throw new Error(goneModel(name, "this chat"));
  }
  // After the message was accepted: a save that fails is logged, since failing the call would have the client send it again.
  async function saveFilledModel(sessionId, model) {
    try {
      // seed, not set: a model the user picked while the message was being sent stays
      await handlers["model-prefs:seed"]({ sessions: { [sessionId]: model } });
    } catch (e) {
      console.warn(`[default-model] couldn't save the model of ${sessionId}: ${e?.message ?? e}`);
    }
  }
  // K1: `delivery` is "steer" | "queue" or absent; anything else is refused
  // here rather than forwarded for V2 to reject with an opaque 400.
  function checkDelivery(input) {
    const d = input?.delivery;
    if (d === undefined || d === null) return;
    if (d !== "steer" && d !== "queue") throw new Error(`invalid delivery "${String(d)}" (expected "steer" or "queue")`);
  }
  // Shared knowledge §3.1/§9.2: pin the session to the project of the directory it has NOW. Fire-and-forget (the
  // caller never awaits it); `force` lets this authoritative pin win over a parent-/move-sourced mapping. The session
  // pinned is the one the message actually reached (`deliveredTo`, after handoff admission). A session that already
  // holds a forced pin from here is not asked again (in-memory, bounded): the mapping only changes while nothing is
  // captured, and every send would otherwise cost a session read.
  const knowledgePinned = new Set();
  function pinForKnowledge(sessionId) {
    if (!knowledge?.pinSession || typeof sessionId !== "string" || !sessionId || knowledgePinned.has(sessionId)) return;
    void (async () => {
      let directory = null;
      try {
        const r = await oc.readSession?.(sessionId);
        directory = r?.state === "found" ? (r.session?.directory ?? null) : null;
      } catch {
        directory = null;
      }
      directory ??= oc.cachedSessionDirectory?.(sessionId) ?? null;
      if (!directory) return;
      const mapped = await knowledge.pinSession({ sessionID: sessionId, directory, force: true });
      if (mapped) {
        knowledgePinned.add(sessionId);
        if (knowledgePinned.size > 2000) knowledgePinned.delete(knowledgePinned.values().next().value);
      }
    })().catch((e) => console.warn("[knowledge] pin at the first prompt failed:", e?.message ?? e));
  }
  // The user's own send into a session: a viewer window showing it (any member of its handoff chain) becomes
  // the user's, so the box never closes it. Awaited before the send goes out; never blocks it. Ordered like
  // sessions:materialize (chain exclusion, then the session lock, live window stamps).
  async function keepViewWindowsOpen(sessionId) {
    if (typeof sessionId !== "string" || !sessionId) return;
    if (typeof tmux?.listProjects !== "function" || typeof tmux?.stampOwner !== "function") return;
    try {
      const promoted = await promoteViewWindows(sessionId, {
        listProjects: () => tmux.listProjects(),
        stampOwner: (...a) => tmux.stampOwner(...a),
        chainOf: (sid) => handoff?.chainOf?.(sid) ?? [],
        canonicalSessionOf: (sid) => sessionStatus?.canonicalSessionOf?.(sid) ?? sid,
        withChainExclusive: handoff?.withChainExclusive ? (sid, fn) => handoff.withChainExclusive(sid, fn) : undefined,
        refresh: () => syncState?.refreshNow?.(),
      });
      if (promoted > 0) await Promise.resolve(syncState?.refreshNow?.()).catch(() => {});
    } catch (e) {
      console.warn("[sessions] viewer-window promotion before a send failed:", e?.message ?? e);
    }
  }
  function withoutBackground(input) {
    const { background: _dropped, ...rest } = input;
    return rest;
  }
  // The names N3 marks background for a directory. Never throws: an unreadable
  // source just means nothing is marked.
  async function safeBackgroundNames(directory) {
    try {
      const names = await backgroundCommandNames(directory);
      return names instanceof Set ? names : new Set();
    } catch (e) {
      console.warn("[rpc] background command names unavailable:", e?.message ?? e);
      return new Set();
    }
  }
  async function sessionDirectoryOrUndefined(sessionId) {
    try {
      return (await oc.getSessionDirectory(sessionId)) ?? undefined;
    } catch {
      return undefined;
    }
  }
  // N2: a command that always runs in the background makes its OWN child
  // session, so it runs on the parent as-is — and the parent's agent/model must
  // not be touched (no control sync), even mid-turn.
  async function isAlwaysBackground(sessionId, command) {
    const directory = await sessionDirectoryOrUndefined(sessionId);
    if (!(await safeBackgroundNames(directory)).has(command)) return false;
    const entry = (await oc.listCommands({ directory })).find((c) => c.name === command);
    return entry ? entry.source !== "skill" : true;
  }
  // N2 `background:true`.
  async function runBackgroundCommand(input) {
    if (!delegate) throw new Error("background runs aren't available on this box");
    const command = typeof input.command === "string" ? input.command.trim() : "";
    if (!command) throw new Error("a command name is required");
    const directory = await sessionDirectoryOrUndefined(input.sessionId);
    const entry = (await oc.listCommands({ directory, backgroundNames: safeBackgroundNames })).find((c) => c.name === command);
    if (!entry) throw new Error(`"/${command}" isn't an opencode command or skill, so it can't run in the background`);
    if (entry.background === true) {
      // Always-background: V2 makes the child itself; wrapping it again would make two.
      await oc.runCommand({ ...withoutBackground(input), noSync: true });
      return undefined;
    }
    const res = await delegate.startCommandJob({
      parentSessionID: input.sessionId,
      parentDirectory: directory,
      command,
      arguments: input.arguments,
      model: input.model,
      agent: input.agent,
      attachments: input.attachments,
    });
    if (!res.ok) throw new Error(res.error);
    return { jobId: res.job.id };
  }
  // K4: the pending-message list belongs to ordinary sessions only.
  /**
   * Run a clear or a delete of the chat `sessionId`: its handoff ends first, or the request is refused with nothing changed.
   * With `window`, the window is read again under that exclusion, and a handoff that has moved it on refuses too.
   */
  async function withoutHandoff(sessionId, run, { window, changed } = {}) {
    if (!sessionId || !handoff?.withoutHandoff) return run();
    let current = true;
    const stillCurrent = window && (async () => {
      const shown = (await tmux.listProjects()).find((p) => p.tmuxSession === window.sessionName)?.windows?.find((w) => w.index === window.windowIndex)?.opencodeSessionId;
      current = !shown || shown === sessionId || !(changed === "any" || handoff.chainOf(sessionId).includes(shown));
      return current;
    });
    return handoff.withoutHandoff(sessionId, { stillCurrent }, async () => {
      if (!current) throw new Error("This chat changed, so nothing was done. Try again");
      return run();
    });
  }

  async function requireInbox(sessionId) {
    if (!streamInterp) throw new Error("the pending-message list is not available on this box");
    if (typeof sessionId !== "string" || !sessionId) throw new Error("sessionId is required");
  }

  // The sole resolver for project cwd — no longer mirrored to a desktop-main
  // copy (the src/main/index.ts duplicate was retired in the HTTP-only
  // migration). Renderer-supplied cwd is preferred when it's a real path, but
  // falls through to the project's stored defaultCwd whenever the renderer
  // sends nothing or the literal "~".
  // opencode's session.create requires an absolute directory; per-pane
  // paneCurrentPath can drift (or be empty for fresh chat-holder panes), so
  // the workspace's defaultCwd is the canonical "where this project lives".
  // The SOLE cwd resolver, extracted verbatim to projectCwd.mjs so the §7
  // control-tool families share ONE implementation (never a reimplementation
  // in a second module). The injected local/tmux namespaces keep this
  // buildHandlers instance's I/O seams.
  async function resolveProjectCwd(sessionName, inputCwd) {
    return sharedResolveProjectCwd(sessionName, inputCwd, {
      configGet: local.configGet,
      listProjects: tmux.listProjects,
    });
  }

  // BET-1333: the memoized `optimizer:summary` read model. BET-1343 hoisted the
  // single production instance to index.mjs so the RPC channel and the GET
  // /api/optimizer/policy route share ONE 10 min memo + in-flight guard (no second
  // DB query). When not injected (tests / other buildHandlers callers) this
  // falls back to constructing the same instance here, identical to before.
  // `getDb` is the module-scope handle from opencodeDb.mjs; `counterfactualStore`
  // is injected (BET-1335) so the summary merges the observe-mode counterfactual
  // when one is wired. BET-1340: `readCacheTtl` feeds the summary's TTL
  // verifier — what opencode is configured to send, compared against the
  // measured effective TTL.
  const optimizerSummaryFn = optimizerSummary ?? createOptimizerSummary({
    getDb,
    counterfactualStore,
    usageSnapshots,
    usageHistory,
    readCacheTtl: () => providers.readCacheTtl(),
  });

  // BET-1369: the windowed `optimizer:series` read model. Like optimizerSummary,
  // the production instance is hoisted to index.mjs; when not injected (tests /
  // other buildHandlers callers) this constructs the same instance here. Each
  // range has its OWN 60s memo — a 7d call never returns a cached 24h value.
  const optimizerSeriesFn = optimizerSeries ?? createOptimizerSeries({
    getDb,
    counterfactualStore,
  });

  const optimizerPricesApi = optimizerPrices ?? createOptimizerPrices({
    listProviders: () => oc.getProviders(),
    readConfig: () => providers.readOpencodeConfig(),
    loadCatalog: () => readJsonSync(PRICES_PATH, null),
  });

  const artifacts = createArtifactsService({
    listMessages: (sid, o) => oc.listMessages(sid, o),
    listPages: () => servePageListStore({ baseUrl: publicBaseUrl() }),
    listOutbox: (sid) => listOutbox(undefined, { sessionID: sid }),
    sessionDirectory: (sid) => oc.getSessionDirectory(sid),
    baseUrl: () => publicBaseUrl(),
  });

  // ---- WS09: models / spend / usage views computed on the box (09-models-usage.md) ----
  const publish = (evt) => bus.publish(evt);
  // Same post-write step as the "config:update" handler: push the saved config
  // into syncState so every client's config mirror (desktop store.defaultModel
  // etc. via the `sync` frame) updates — not only the Models table.
  const configUpdateSynced = async (patch) => {
    const next = await local.configUpdate(patch);
    syncState.applyConfig(next);
    return next;
  };
  const setLauncherFlag = createLauncherFlagWriter({
    configGet: () => local.configGet(),
    configUpdate: configUpdateSynced,
  });
  const modelsTable = createModelsTable({
    listModels: (overrides) => oc.listModels(overrides, { strict: true }),
    configGet: () => local.configGet(),
    configUpdate: configUpdateSynced,
    syncSubagentsDetailed: (input) => syncSubagentsDetailed(input),
    getModelPrefs: () => modelPrefsGetStore(),
    publish,
  });
  const modelsUnidentified = createModelsUnidentified({
    listModels: (overrides) => oc.listModels(overrides, { strict: true }),
    configGet: () => local.configGet(),
    configUpdate: configUpdateSynced,
    catalog: { lookupModel: catalogLookupModel, matchModel: catalogMatchModel, allModels: catalogAllModels },
    publish,
  });
  const modelsPricing = createModelsPricing({
    setModelCostDetailed: (input) => setModelCostDetailed(input),
    invalidatePrices: () => optimizerPricesApi.invalidate(),
    getPrices: () => optimizerPricesApi.get(),
  });
  const usageResumeView = createUsageResumeView({
    listStopped: () => usageStoppedList(),
    listSnapshots: () => usageListSnapshots(),
    configGet: () => local.configGet(),
    listProjects: () => tmux.listProjects(),
    listMessages: (sid, opts) => oc.listMessages(sid, opts),
    arm: ({ conversation }) => usageStoppedArm({ conversation }, { publish }),
    disarm: ({ conversation }) => usageStoppedDisarm({ conversation }, { publish }),
    now: Date.now,
  });

  // WS11 D4 (K2): the subscription connection statuses — read here once so
  // `opencode:provider-auth {action:"status"}` and `accounts:row-states` share it.
  async function readSubscriptionStatuses() {
    // BET-1319: read connected-state from opencode's OWN auth store, not from
    // GET /provider (opencode keeps `connected[]` for the process lifetime).
    const connected = await oc.readAuthedProviderIds();
    // BET-1320: a provider whose detect path exists on disk has its credential
    // owned outside Manta (e.g. the Claude CLI).
    const externallyManaged = new Set(
      subscriptionProviders.SUBSCRIPTION_PROVIDERS.filter((p) =>
        (p.detect ?? []).some((d) => existsSync(expandTilde(d))),
      ).map((p) => p.id),
    );
    return subscriptionProviders.subscriptionStatuses(connected, externallyManaged);
  }

  // The context payload measured from the persisted transcript against the session's selected model (WS11 D2).
  async function measureContext(sessionId) {
    const messages = await readRecentOrAll(oc, sessionId, selectLatestTokenUsage);
    const found = selectLatestTokenUsage(messages);
    if (!found) return null;
    const lastUsed = found.providerID && found.modelID ? { providerID: found.providerID, modelID: found.modelID } : null;
    const resolved = contextModels
      ? contextModels.resolve({ sessionId, lastUsed })
      : lastUsed && { ...lastUsed, basis: "last-used" };
    const limit = resolved ? contextLimitFor(resolved.providerID, resolved.modelID) : null;
    return buildContextPayload(found.tokens, resolved ?? null, limit);
  }

  const needRoutines = () => {
    if (!routines) throw Object.assign(new Error("Routines aren't available on this box yet."), { rpcStatus: 503 });
    return routines;
  };

  // Has this session ever paused, from the box's history store. Null when it can't be read: the caller then judges it from the transcript.
  async function pausedFromStore(sessionId) {
    if (!runDbTask) return null;
    try {
      return (await runDbTask("sessionPaused", { sessionId }, { lane: "user", timeoutMs: 2_000 })).paused;
    } catch (e) {
      console.warn(`[cache] pause read failed for ${sessionId}, reading the transcript instead: ${e?.message ?? e}`);
      return null;
    }
  }

  // Agents: a refusal that already carries an HTTP status (an AgentError, a read-only job) passes through; anything
  // else is logged and answered with a safe sentence — an fs error here would put a file path on the user's screen.
  const needAgents = () => {
    if (!agents) throw Object.assign(new Error("Agents aren't available on this box yet."), { rpcStatus: 503 });
    return agents;
  };
  const agentsCall = async (route, fn) => {
    try {
      return await fn(needAgents());
    } catch (e) {
      if (typeof e?.rpcStatus === "number") throw e;
      console.warn(`[agents] ${route} failed:`, e?.message ?? e);
      throw Object.assign(new Error("Something went wrong on the box — try again."), { rpcStatus: 500 });
    }
  };

  // Research sources (research layer spec §6.6): a validation refusal is RETURNED as `{ ok:false, error }`; a store that can't be read carries
  // its own safe sentence and status; anything else is logged and answered with a safe literal (an fs error would put a path on the screen).
  const researchCall = async (route, fn) => {
    if (!researchSources) throw Object.assign(new Error("Research sources aren't available on this box yet."), { rpcStatus: 503 });
    try {
      return await fn(researchSources);
    } catch (e) {
      if (typeof e?.rpcStatus === "number") throw e;
      console.warn(`[research] sources ${route} failed:`, e?.message ?? e);
      throw Object.assign(new Error("Something went wrong on the box — try again."), { rpcStatus: 500 });
    }
  };

  const providerOrderCall = async (route, fn) => {
    if (!providerOrder) throw Object.assign(new Error("The provider order isn't available on this box."), { rpcStatus: 503 });
    try {
      return await fn(providerOrder);
    } catch (e) {
      console.warn(`[provider-order] ${route} failed:`, e?.message ?? e);
      throw Object.assign(new Error("Something went wrong on the box — try again."), { rpcStatus: 500 });
    }
  };

  // The list of asks (side chats). `off`: what a box without the list answers. A refusal keeps its own sentence and status; anything else is
  // logged and answered with a safe literal.
  const asksCall = async (failed, value, fn, off) => {
    if (typeof value !== "string" || !value) throw Object.assign(new Error(failed), { rpcStatus: 400 });
    if (!asksRead) {
      if (off !== undefined) return off;
      throw Object.assign(new Error("Side chats aren't available on this box."), { rpcStatus: 503 });
    }
    try {
      return await fn(asksRead, value);
    } catch (e) {
      if (e instanceof RequestError) throw Object.assign(new Error(e.message), { rpcStatus: e.status });
      console.warn("[asks] the list call failed:", e?.message ?? e);
      throw Object.assign(new Error(failed), { rpcStatus: 500 });
    }
  };

  // Autonomy settings (Agents Phase 3): the user's own answers, read strictly from disk and written through the one
  // config writer. A refusal with a status passes through; anything else is a safe sentence (no path on the screen).
  const autonomyCall = async (route, fn) => {
    try {
      return await fn();
    } catch (e) {
      if (typeof e?.rpcStatus === "number") throw e;
      console.warn(`[agents] autonomy ${route} failed:`, e?.message ?? e);
      throw Object.assign(new Error(SETTINGS_UNREADABLE), { rpcStatus: 500 });
    }
  };

  // `via: "voice-call"` is the box's own (voice mode §6): the call answers through the engines, never through here
  const notFromClient = (input) => {
    if (clientSentVoiceCall(input)) throw Object.assign(new Error("Only a call on the box can send that kind of answer."), { rpcStatus: 400 });
    return input;
  };

  // answering a question form twice is one answer (send-responsiveness spec §4.2)
  const replyQuestionOnce = createReplyOnce((input) => oc.replyQuestion(input));

  // The card token calls: a store that can't be written is said in one safe sentence (the raw error names a path).
  const onCards = async (call) => {
    if (!activityCards) throw Object.assign(new Error("The lock screen card isn't available on this box."), { rpcStatus: 503 });
    try {
      return await call(activityCards);
    } catch (e) {
      console.warn("[activity] couldn't keep the card:", e?.message ?? e);
      throw Object.assign(new Error("Couldn't save the lock screen card. Try again"), { rpcStatus: 500 });
    }
  };

  const handlers = {
    // ---- local channels (config/git/fs/clipboard/transport/tmux-config) ----

    // preload: ipcRenderer.invoke(IPC.configGet)  → no args
    //
    // cacheTtl is reconciled against opencode's OWN config on read, so the two
    // can never drift into Settings showing a TTL the box does not request.
    //
    // The direction rule matters. Manta's stored value is the user's INTENT;
    // opencode's config is the mechanism. So:
    //   - stored "1h", opencode has none → apply the intent (a config-file edit
    //     + live reload, no restart). This is what carries a user who chose 1h
    //     before the setting was wired through, without them re-picking it.
    //   - otherwise they disagree the other way (opencode says 1h, mirror says
    //     5m): a read must not silently rewrite opencode's config, so adopt
    //     opencode's value into the mirror; the user can change it explicitly.
    //
    // Non-fatal throughout: `readCacheTtl` returns null on any failure and the
    // stored mirror is used unchanged rather than showing the user a guess.
    "config:get": async () => {
      const cfg = await local.configGet();
      try {
        const live = await readCacheTtl();
        // opencode's unset state reads "5m" too, so a never-chosen mirror (absent) agrees with it: writing "5m" here would
        // turn "never chosen" into a choice and switch the per-kind default off (src/shared/cacheTtlPolicy.mjs).
        if (live && live !== (explicitCacheTtl(cfg) ?? "5m")) {
          if (cfg.cacheTtl === "1h") {
            const applied = await syncCacheTtl({ ttl: "1h" });
            if (applied.ok) {
              console.log("[config] applied stored cacheTtl=1h to opencode");
              return { ...cfg };
            }
            console.warn("[config] could not apply stored cacheTtl:", applied.error);
          }
          await local.configUpdate({ cacheTtl: live });
          return { ...cfg, cacheTtl: live };
        }
      } catch (e) {
        console.warn("[config] cacheTtl reconcile skipped:", e instanceof Error ? e.message : e);
      }
      return { ...cfg };
    },

    // preload: ipcRenderer.invoke(IPC.configUpdate, patch)  → args[0] = patch (Partial<AppConfig>)
    // BET-675: after a successful write, push the new config into syncState so
    // the materialized config delta is published for sync subscribers.
    //
    // BET-1031: skillRegistryUrls is the one Settings field that must ALSO be
    // applied to opencode itself (its `skills.urls`), not just persisted to
    // config.json. Written to opencode FIRST through the single endpoints
    // writer; only on success is config.json persisted, so a registry change
    // that can't reach opencode fails loudly (renderer reverts + errors)
    // instead of "appears to save but does nothing". opencode re-reads
    // `skills` at startup, like subagents.
    // BET-1336: cacheTtl is the SECOND field that must reach opencode itself,
    // and for the same reason as skillRegistryUrls — the setting is real, not
    // a display preference. "1h" writes `options.cacheControl` onto every
    // Anthropic-SDK model of the connected providers, which opencode turns
    // into a top-level `cache_control` on the request (verified on the wire);
    // "5m" removes it, restoring opencode's native breakpoint caching, which
    // Anthropic already defaults to 5 minutes.
    //
    // Written to opencode FIRST: only on success is config.json persisted, so
    // a TTL change that can't reach opencode fails loudly instead of leaving
    // the mirror claiming something the box does not do. Both directions are a
    // config-file edit + live reload (V2): nothing restarts, no turn ends.
    "config:update": async (rawPatch) => {
      // The Summary model's stored choice is written only by summaryModel.mjs
      // (summary-model:set / the reconciler): a generic config write can never
      // set or clobber it.
      let patch = rawPatch;
      if (patch && typeof patch === "object" && ("summaryModel" in patch || "summaryModelOptOut" in patch)) {
        const { summaryModel: _s, summaryModelOptOut: _o, ...rest } = patch;
        patch = rest;
      }
      // The provider order is written only by `providers:order-save` (providerOrder.mjs).
      if (patch && typeof patch === "object" && Object.keys(patch).some((k) => k === "providerOrder" || k.startsWith("providerOrder."))) {
        patch = Object.fromEntries(Object.entries(patch).filter(([k]) => k !== "providerOrder" && !k.startsWith("providerOrder.")));
      }
      // The Knowledge settings are written only by `knowledge:settings-set` (validated, sole
      // writer): a generic config write can never set them. Dotted `knowledge.*` keys too.
      if (patch && typeof patch === "object" && Object.keys(patch).some((k) => k === "knowledge" || k.startsWith("knowledge."))) {
        patch = Object.fromEntries(Object.entries(patch).filter(([k]) => k !== "knowledge" && !k.startsWith("knowledge.")));
      }
      // The old per-subsystem caps are retired (one background budget now): a write from an older desktop is
      // ignored, not an error — an error would fail that desktop's whole config save.
      if (patch && typeof patch === "object" && Object.keys(patch).some(isRetiredConfigKey)) {
        patch = Object.fromEntries(Object.entries(patch).filter(([k]) => !isRetiredConfigKey(k)));
      }
      // `backgroundWork` is validated and MERGED (a partial write — only `level`, or the dotted
      // `backgroundWork.level` — must not drop the stored `dailyCapUsd`, which configUpdate's shallow replace would).
      if (patch && typeof patch === "object" && Object.keys(patch).some((k) => k === "backgroundWork" || k.startsWith("backgroundWork."))) {
        const part = {};
        const rest = {};
        let bad = null;
        for (const [k, v] of Object.entries(patch)) {
          if (k === "backgroundWork") {
            if (v !== null && typeof v === "object" && !Array.isArray(v)) Object.assign(part, v);
            else bad = "Background work settings must be an object.";
          } else if (k.startsWith("backgroundWork.")) part[k.slice("backgroundWork.".length)] = v;
          else rest[k] = v;
        }
        const merged = bad ? { ok: false, error: bad } : validateAndMergeBackgroundWork((await local.configGet())?.backgroundWork, part);
        if (!merged.ok) throw Object.assign(new Error(merged.error), { rpcStatus: 400 });
        patch = { ...rest, backgroundWork: merged.value };
      }
      if (patch?.handoffMode !== undefined && !["auto", "suggest", "off"].includes(patch.handoffMode)) {
        throw new Error('handoffMode must be "auto", "suggest" or "off"');
      }
      if (Array.isArray(patch?.skillRegistryUrls)) {
        const applied = await providers.setSkillRegistryUrls(patch.skillRegistryUrls);
        if (!applied.ok) throw new Error(applied.error);
      }
      // `cacheTtl: null` = back to "never chosen" (Settings' reset): opencode's key is removed like for "5m".
      if (patch?.cacheTtl === "5m" || patch?.cacheTtl === "1h" || patch?.cacheTtl === null) {
        const applied = await syncCacheTtl({ ttl: patch.cacheTtl ?? "5m" });
        if (!applied.ok) throw new Error(applied.error);
      }
      // The default model can be changed, never cleared (spec 2026-12-29-no-auto-model §4): an older client's null is
      // ignored, and the reply shows the model that stays.
      if (patch && typeof patch === "object" && patch.defaultModel === null) {
        const { defaultModel: _d, ...rest } = patch;
        patch = rest;
      }
      // The retired settings are also dropped from the stored config here: the next write of any kind cleans them.
      const next = await local.configUpdate(patch, { remove: RETIRED_CONFIG_KEYS });
      // WS11 D2: a changed cache TTL / default model re-measures live sessions
      // without a restart.
      if (patch?.cacheTtl === "5m" || patch?.cacheTtl === "1h" || patch?.cacheTtl === null) streamInterp?.setCacheTtlLabel(patch.cacheTtl);
      if (patch && "defaultModel" in patch && contextModels?.setDefaultModel(next?.defaultModel)) {
        streamInterp?.reemitAllContext();
      }
      syncState.applyConfig(next);
      return next;
    },

    // preload: ipcRenderer.invoke(IPC.projectMetaDelete, tmuxSession)  → args[0] = tmuxSession (string)
    "project:meta:delete": (tmuxSession) => local.projectMetaDelete(tmuxSession),

    // preload: ipcRenderer.invoke(IPC.gitListWorktrees, cwd)  → args[0] = cwd (string)
    "git:list-worktrees": (cwd) => local.gitListWorktrees(cwd),

    // BET-246: auto-create a sibling git worktree for a new chat session.
    // preload: ipcRenderer.invoke(IPC.gitAddWorktree, { cwd, name })
    //   → args[0] = { cwd: string, name: string }
    "git:add-worktree": (i) => local.gitAddWorktree(i),

    // BET-246: safe/force remove of a worktree MantaUI created. Returns
    // { removed:false, reason:"dirty" } for the uncommitted-changes case
    // so the renderer can confirm before retrying with --force; throws on
    // any other failure.
    // preload: ipcRenderer.invoke(IPC.gitRemoveWorktree, { path, force })
    //   → args[0] = { path: string, force: boolean }
    "git:remove-worktree": (i) => local.gitRemoveWorktree(i),

    // preload: ipcRenderer.invoke(IPC.fsListDirs, partial)  → args[0] = partial (string)
    "fs:list-dirs": (partial) => local.fsListDirs(partial),

    // File explorer (docs/superpowers/specs/2026-11-02-file-explorer.md). All three
    // read through the shared file-access policy; expected outcomes are returned, not thrown.
    // preload: IPC.fsResolvePaths → args[0] = { base, paths }
    "fs:resolve-paths": (i) => explorerFiles.resolvePaths(i),
    // preload: IPC.fsList → args[0] = { dir, limit? }
    "fs:list": (i) => explorerFiles.listDir(i),
    // preload: IPC.fsGitStatus → args[0] = { root }
    "fs:git-status": (i) => explorerFiles.gitStatus(i),

    // BET-1091: create an empty, git-initialised scratch project directory.
    // Returns the real absolute path for stage 4 to feed into the existing
    // session-creation call. Creates a directory and nothing else.
    // preload: ipcRenderer.invoke(IPC.projectCreateScratch, { root, name })
    //   → args[0] = { root: string, name: string }
    "project:create-scratch": (i) => local.createScratchProject(i),

    // BET-786: probe the box for git repos + read origins + detect the gh CLI.
    // Server-side only; no renderer-supplied depth/caps (a renderer-supplied
    // depth would be a DoS on the user's own box).
    // preload: ipcRenderer.invoke(IPC.forgeProbe)  → no args
    // `project` (which of your projects a repository already is) is added per call: the scan itself is kept 60 s.
    "forge:probe": async () => (projectStart ? projectStart.withProjects(await local.forgeProbe()) : local.forgeProbe()),
    "projects:start-target": (input) => {
      if (!projectStart) throw Object.assign(new Error("This box can't check projects yet."), { rpcStatus: 503 });
      return projectStart.startTarget(input);
    },

    // BET-788: forge read path. Both box-side only — the renderer stays
    // ignorant of forge identity. forge:status reports connected/login without
    // ever crossing a token; forge:pull-request takes a session cwd and the
    // server resolves cwd → origin → repo.
    // preload: ipcRenderer.invoke(IPC.forgeStatus)             → no args
    // preload: ipcRenderer.invoke(IPC.forgePullRequest, {cwd}) → args[0] = { cwd }
    // WS11 D3 (X9): `secondary` is the Settings row's second line, worded here.
    "forge:status": async (input) => {
      const status = await forgeStatus({ validate: input?.validate === true });
      return status?.connected === true ? { ...status, secondary: forgeCredentialSecondary(status) } : status;
    },
    "forge:pull-request": (input) =>
      pullRequestForCwd(typeof input === "object" && input !== null ? input.cwd : input),
    // A forge ref is either the session cwd ({ cwd }) — resolved box-side to
    // the open PR — or an explicit cross-repo inbox target ({ repoKey, number },
    // BET-850). Pass the whole input so the server reads whichever addressing
    // mode the caller supplied.
    "forge:diff": (input) => forgeDiffForCwd(input),

    // BET-798: box-side rules registry reads + disconnect (the Settings [G1]
    // surface). A forge token never reaches the renderer — list returns rule
    // source + validity only, disconnect clears the box-side credential cache.
    // preload: ipcRenderer.invoke(IPC.forgeRulesList)  → no args
    "forge:rules-list": async () => {
      const rows = await forgeListRules();
      return rows.map((r) => ({
        repoKey: r.repoKey,
        valid: r.valid,
        ...(r.valid && r.yaml ? { ruleCount: countForgeRules(r.yaml) } : {}),
        ...(r.error ? { error: r.error } : {}),
      }));
    },
    // preload: ipcRenderer.invoke(IPC.forgeDisconnect) → no args
    // BET-942: Disconnect is now a PERSISTED opt-out, not a 60s-cache clear.
    // While the flag is set the credential ladder (auth.mjs resolveToken)
    // resolves nothing regardless of env/CLI/sign-in/secret — so the gh CLI is NOT
    // logged out (not ours to touch) but the box ignores it. We also delete
    // Manta's own device sign-in (a missing one is not an error); a shared
    // secret the owner stored is never deleted. A successful device sign-in
    // clears the flag.
    "forge:disconnect": async () => {
      await local.configUpdate({ forgeDisconnected: true });
      await clearSignIn();
      return { ok: true };
    },

    // BET-795: forge:inbox — the aggregated work inbox. Box-side read; three
    // cross-repo SEARCH queries (assigned, review-requested, my red PRs),
    // cached a full 60s on the search bucket. No per-repo iteration.
    "forge:inbox": () => forgeInbox({ probeRepos: () => local.forgeProbe() }),

    // BET-794: forge write path. Both box-side — a forge token never reaches
    // the renderer; the server resolves it. forge:ship previews/creates a PR
    // (push then create) ONLY after the renderer's human confirm card.
    // forge:merge merges with the head SHA the user approved, surfacing the
    // distinguished failure kind (sha_mismatch / cannot_merge / permission).
    "forge:ship": async (input) => {
      const cwd = typeof input === "object" && input !== null ? input.cwd : "";
      // the push runs from a Manta-owned copy, never with the checkout's own network settings (an agent may have written them)
      const res = await shipPullRequestImpl(
        cwd,
        typeof input === "object" && input !== null ? input : {},
        { gitPush: shipPush },
      );
      return res;
    },
    "forge:ship-preview": async (input) => {
      const cwd = typeof input === "object" && input !== null ? input.cwd : "";
      const model = typeof input === "object" && input !== null ? input.model : undefined;
      const sessionId = typeof input === "object" && input !== null ? input.sessionId : undefined;
      // Seed the PR body with a "Closes #N" line from the originating issue
      // (BET-871): resolve the session's window from the shipping cwd and read
      // the `@manta-forge-issue` user-option the inbox's Start-a-session flow
      // stamped. parseIssueRef returns null for a missing/malformed option, so
      // a session started any other way (or from an inbox PR) keeps today's
      // byte-identical body. No second session-link store — the tmux window IS
      // the app session.
      return shipPreview(cwd, {
        model,
        sessionId,
        createSession: oc.createSession,
        sendPrompt: oc.sendPrompt,
        listMessages: oc.listMessages,
        deleteSessionRaw: oc.deleteSessionRaw,
        linkedIssue: async () => {
          if (!cwd) return null;
          const win = await tmux.findWindowForCwd(cwd);
          if (!win) return null;
          const raw = await tmux.getWindowOption(win.sessionName, win.windowIndex, "@manta-forge-issue");
          return raw ? parseIssueRef(raw) : null;
        },
      });
    },
    "forge:merge": (input) =>
      mergePullRequest(
        typeof input === "object" && input !== null ? input.cwd : "",
        typeof input === "object" && input !== null ? input : {},
      ),

    // BET-793: box-buffered draft review. The box owns the draft (§3.4①) —
    // comments accumulate in durable box state and "submit" flushes them as ONE
    // review. All three channels are box-side only (a forge token never reaches
    // the renderer). forge:draft-get reads the current draft (reconciling head
    // movement → stale); forge:draft-comment mutates a comment or sets the
    // verdict; forge:draft-submit flushes and clears only on success.
    "forge:draft-get": (input) => draftGetForCwd(input),
    "forge:draft-comment": (input) =>
      draftCommentForCwd(
        typeof input === "object" && input !== null ? input : "",
        typeof input === "object" && input !== null ? input : {},
      ),
    "forge:draft-submit": (input) =>
      draftSubmitForCwd(
        typeof input === "object" && input !== null ? input : "",
        typeof input === "object" && input !== null ? input : {},
      ),
    "forge:thread-reply": (input) =>
      replyThreadForCwd(
        typeof input === "object" && input !== null ? input : "",
        typeof input === "object" && input !== null ? input : {},
      ),

    // BET-796: fresh-box clone flow. All box-side — a token never reaches the
    // renderer. forge:device-start mints the GitHub device grant (returns a
    // renderer-safe shape, NEVER device_code); forge:device-poll drives the
    // countdown (returns {status:"pending"|"done"|"expired"}); forge:device-
    // cancel backs out to [S4] with nothing changed. forge:repos lists the
    // clone picker's push-to repos; forge:clone-{start,status,cancel} run a
    // clone on the box with real progress.
    "forge:device-start": () => forgeDeviceStart(),
    "forge:device-poll": (input) => forgeDevicePoll(typeof input === "object" && input !== null ? input.grantId : input),
    "forge:device-cancel": (input) => forgeDeviceCancel(typeof input === "object" && input !== null ? input.grantId : input),
    "forge:repos": () => forgeListRepos(),
    "forge:clone-start": (input) =>
      forgeCloneStart(typeof input === "object" && input !== null ? input : {}),
    "forge:clone-status": (input) => forgeCloneStatus(typeof input === "object" && input !== null ? input.id : input),
    "forge:clone-cancel": (input) => forgeCloneCancel(typeof input === "object" && input !== null ? input.id : input),

    // preload: ipcRenderer.invoke(IPC.clipboardWriteText, text)  → args[0] = text (string)
    "clipboard:write-text": (text) => local.clipboardWriteText(text),

    // preload: ipcRenderer.invoke(IPC.clipboardReadImage)  → no args
    "clipboard:read-image": () => local.clipboardReadImage(),

    // preload: ipcRenderer.invoke(IPC.openExternal, url)  → args[0] = url (string)
    "shell:open-external": (url) => local.openExternal(url),

    // preload: ipcRenderer.invoke(IPC.peekRemoteFile, remotePath)  → args[0] = remotePath (string)
    "peek:remote-file": (remotePath) => local.peekRemoteFile(remotePath),

    // preload: ipcRenderer.invoke(IPC.tmuxConfigStatus)  → no args
    "tmux:config-status": () => local.tmuxConfigStatus(),

    // preload: ipcRenderer.invoke(IPC.tmuxSetupConfig)  → no args
    "tmux:setup-config": () => local.tmuxSetupConfig(),

    // preload: ipcRenderer.invoke(IPC.tmuxRestoreConfig)  → no args
    "tmux:restore-config": () => local.tmuxRestoreConfig(),

    // ---- voice (Groq STT + lightweight classifier) ----
    //
    // Same channel names + payload shapes as the desktop IPC, so the
    // renderer code is identical. API key + model overrides come from the
    // mobile-server config (~/.manta/config.json). Stored plaintext —
    // same trust model as the rest of manta's credentials.
    //
    // preload: ipcRenderer.invoke(IPC.voiceTranscribe, { buffer, mime })
    //   → args[0] = { buffer: ArrayBuffer, mime: string }
    // NOTE: over the RPC wire the buffer arrives base64-encoded (see
    // httpApi.ts) because the body is JSON. Decode here before handing
    // to groq.mjs. Detected by typeof === "string".
    "voice:transcribe": async (input) => {
      const cfg = await local.configGet();
      let buf = input?.buffer;
      if (typeof buf === "string") buf = Buffer.from(buf, "base64");
      return transcribeAudio({
        buffer: buf,
        mime: input?.mime ?? "audio/webm",
        apiKey: cfg.groqApiKey ?? "",
        model: cfg.voiceTranscriptionModel,
      });
    },

    // BET-834: list a session's voice notes (metadata only — no audio, no
    // binary). Binary goes over REST (GET /api/voice/<id>), metadata over
    // /rpc — that split is the existing convention. Oldest first. Returned
    // records omit any audio bytes that might have been stored alongside
    // (there are none today, but the split is explicit).
    "voice:status": () => (voice ? voice.status() : { available: false, reason: "off" }),
    "voice:list-notes": ({ sessionId } = {}) => voiceNotes.list({ sessionId }),

    // preload: ipcRenderer.invoke(IPC.uploadFiles, { projectName, localPaths })
    // → args[0] = { projectName, localPaths }
    // Mobile stub: returns [] because localPaths are client-device paths unknown
    // to the server. Mobile attachments use uploadBuffer (/api/upload) instead.
    "upload:files": (input) => local.uploadFiles(input),

    // ---- tmux (8 channels) ----
    // BET-675: serve tmux:list from the materialized in-memory sync state
    // instead of shelling out to tmux on every request. A transient tmux
    // failure used to be misclassified as "zero sessions" (empty sidebar,
    // pruned ownership sidecar). From memory we always have a last-known-good
    // list, plus a `stale` flag. Guard: until ANY listProjects tick has ever
    // succeeded, do a synchronous refresh so the first call doesn't return a
    // hardcoded empty list to a box that just booted.
    "tmux:list": async () => {
      await sessionStatus?.settled?.();
      if (!syncState.everSucceeded()) {
        await syncState.refreshNow();
      }
      return syncState.snapshot().projects;
    },
    // BET-675: cursor snapshot/delta RPC. Client passes its last-seen
    // { sinceSeq, sinceGen }; the server returns { gen, seq, changed } with
    // only the fields whose version is newer than sinceSeq (or a full
    // snapshot when the cursor is absent / stale generation / impossible).
    // BET-685: same first-tick guard as tmux:list. Until ANY syncTick has
    // succeeded, do a synchronous refresh so a client that calls sync:snapshot
    // right after server boot (BET-678's cold+boot load path) never receives a
    // confident zero-project snapshot.
    "sync:snapshot": async ({ sinceSeq, sinceGen } = {}) => {
      if (!syncState.everSucceeded()) {
        await syncState.refreshNow();
      }
      return syncState.payloadSince(sinceSeq, sinceGen);
    },
    // BET-1453: topology restore — rebuild the saved chat-window layout after
    // a tmux server death, at the ORIGINAL indices (a surviving sidebar pin is
    // `<tmuxSession>/<windowIndex>`; reproducing the exact pair is the point).
    // NO opencode session is created — the ids in the snapshot are EXISTING
    // sessions being re-adopted. Restore is NEVER automatic: these channels
    // are user-initiated (Settings > General > Backup, S3).
    //
    // The live list feeds planRestore's idempotency checks. A dead tmux server
    // is the headline restore scenario, so a failed listing plans against an
    // EMPTY live tree ("nothing is live") instead of throwing — the honest
    // basis when the box has nothing running.
    //
    // READ-ONLY. Same planRestore the apply channel runs, so the preview can
    // never disagree with what apply does. Mutates NOTHING.
    "tmux:restore-preview": async () => {
      const snapshot = await loadTopology();
      if (!snapshot) {
        return { available: false, capturedAt: null, ops: [], skipped: [], restorable: 0 };
      }
      let liveProjects = [];
      try {
        liveProjects = await tmux.listProjects();
      } catch {
        liveProjects = [];
      }
      const known = await knownOpencodeSessionIds(oc);
      const plan = planRestore(snapshot, liveProjects, known);
      return {
        available: true,
        capturedAt: snapshot.capturedAt ?? null,
        ops: plan.ops,
        skipped: plan.skipped,
        restorable: plan.ops.length,
      };
    },
    // Apply the SAME plan the preview shows. One tmux op per window (a restore
    // can take a while); a per-window throw is recorded, the rest proceed.
    // refreshNow (which swallows into `stale`, never throws) pushes the
    // restored windows to the sidebar without waiting for the 2s poll tick.
    "tmux:restore-topology": async () => {
      const snapshot = await loadTopology();
      if (!snapshot) {
        return { ok: false, error: "No saved window layout to restore from.", created: 0, failed: 0 };
      }
      let liveProjects = [];
      try {
        liveProjects = await tmux.listProjects();
      } catch {
        liveProjects = [];
      }
      const known = await knownOpencodeSessionIds(oc);
      const plan = planRestore(snapshot, liveProjects, known);
      const result = await executeRestore(plan, (op) =>
        // Field-name adapter: plan ops carry the snapshot's vocabulary
        // (tmuxSession/index/name); restoreChatWindow speaks tmux's
        // (sessionName/windowIndex/windowName).
        tmux.restoreChatWindow({
          createSession: op.kind === "create-session",
          sessionName: op.tmuxSession,
          windowIndex: op.index,
          windowName: op.name,
          cwd: op.cwd,
          opencodeSessionId: op.opencodeSessionId,
          worktreePath: op.worktreePath,
          mantaOwned: op.mantaOwned,
        }));
      await syncState.refreshNow();
      return { ok: true, ...result, message: describeRestore(result) };
    },
    // chatMode (BET-113): when the new-session dialog's "chat mode (opencode)"
    // toggle is on, tmux.newSession must create an opencode session, launch a
    // holder pane, and stamp @manta-session-id — so it needs the `oc` client.
    // Resolve cwd first (createSession requires an absolute-ish dir; the tilde
    // is expanded inside oc.createSession). For new-session the project meta
    // doesn't exist yet, so resolveProjectCwd falls back to the passed cwd.
    // BET-307: persist the workspace's resolved absolute cwd server-side so
    // future `tmux:new-window` / `opencode:clear-session` calls inherit it
    // from config rather than reading it back off the (potentially drifted)
    // live tmux pane. Best-effort (.catch) — a config-write failure never
    // fails project creation. Absolute — a stored `~` path is what this
    // issue is about.
    "tmux:new-session": async (i) => {
      const cwd = await resolveProjectCwd(i.name, i.cwd);
      // BET-871: the inbox's "Start a session" flow passes the originating
      // issue ({ repoKey, number }) for issue-kind items. Format it to the
      // canonical "repoKey#number" ref the newSession stamp carries — done
      // server-side so the format logic lives in one tested place, never in
      // the renderer. formatIssueRef returns null for invalid input, which
      // simply skips the stamp.
      const forgeIssueRef = i?.forgeIssue ? formatIssueRef(i.forgeIssue) : null;
      // WS11 D5 (S1): the box names the session. No `name` → a tmux-safe, unique name from `nameHint`
      // (else the folder), allocated under one mutex so two clients can never take the same name; an
      // explicit `name` is made tmux-safe and never renamed. The final name comes back as `name`.
      const { result, name } = await createSessionUnderAllocator({
        explicitName: i?.name,
        hint: typeof i?.nameHint === "string" && i.nameHint.trim() ? i.nameHint : cwd,
        existingSessionId: i?.existingSessionId,
        create: ({ name: finalName, existingSessionId }) =>
          tmux.newSession({ ...i, name: finalName, cwd, oc, forgeIssueRef, existingSessionId }),
        listNames: () => tmux.listSessionNames(),
        deleteSession: (id) => oc.deleteSessionRaw(id),
        allocator: nameAllocator,
      });
      await local
        .projectMetaUpsert({
          tmuxSession: name,
          defaultCwd: expandTilde(cwd),
        })
        .catch(() => {});
      // BET: the create returns the new window's { sessionId, windowIndex,
      // projects } so callers can navigate + send the first prompt to the
      // RIGHT session (previously they re-located by name, which mixed new
      // sessions up with existing ones on name collisions).
      // BET-675: refresh materialized state so the sync delta publishes now.
      await syncState.refreshNow();
      return withThreadIds({ ...result, name });
    },
    // WS11 D5 (S1): a preview of the name a create would pick; the create re-checks.
    "sessions:propose-name": async (i) => {
      if (i?.kind === "scratch") {
        const taken = await listChildDirNames(i.root);
        return proposeScratchName(i.hint ?? "", taken);
      }
      const taken = new Set(await tmux.listSessionNames());
      return { name: proposeProjectName({ hint: i?.hint, cwd: i?.cwd }, taken), hint: null };
    },
    // Resolve cwd: prefer explicit cwd in input, then fall back to the
    // project's stored defaultCwd (set when the workspace was created).
    // Without this, new chat windows opened in a workspace silently inherit
    // tmux's default cwd (usually $HOME) instead of the workspace path.
    // Pass `oc` so a chatMode window creates + stamps an opencode session
    // (BET-113 regression: this used to silently drop chatMode).
    "tmux:new-window": async (i) => {
      const result = await tmux.newWindow({ ...i, cwd: await resolveProjectCwd(i.sessionName, i.cwd), oc });
      await syncState.refreshNow();
      return withThreadIds(result);
    },
    "tmux:rename-session": async (i) => {
      // WS11 D5 (S2): validated on the box with a sentence a person can read; unchanged → no tmux call.
      const valid = validateSessionName(i?.newName);
      if (!valid.ok) throw new Error(valid.error);
      // tmux silently rewrites "." and ":" in a session name: apply the same rule here so the name we report
      // (`returnName`) is the one that exists, and map tmux's "duplicate session" to the sentence a person can read.
      const finalName = tmuxSafeName(valid.name);
      const reply = (projects) => (i?.returnName === true ? withThreadIds({ projects, name: finalName }) : withThreadIds(projects));
      if (finalName === i?.oldName) return reply(await tmux.listProjects());
      let result;
      try {
        result = await tmux.renameSession({ ...i, newName: finalName });
      } catch (e) {
        if (/duplicate session/i.test(String(e?.message ?? e))) throw new Error(nameTaken(finalName));
        throw e;
      }
      await syncState.refreshNow();
      return reply(result);
    },
    "tmux:rename-window": async (i) => {
      const valid = validateSessionName(i?.newName);
      if (!valid.ok) throw new Error(valid.error);
      const projects = await tmux.listProjects();
      const current = projects.find((p) => p.tmuxSession === i?.sessionName)?.windows?.find((w) => w.index === i?.windowIndex);
      if (current && current.name === valid.name) return withThreadIds(projects);
      const result = await tmux.renameWindow({ ...i, newName: valid.name });
      await syncState.refreshNow();
      return withThreadIds(result);
    },
    // WS11 D7 (S14): every windowed session's `windowStatus` payload — a FULL replacement for the client.
    "sessions:window-status": async () => sessionStatus?.windowStatusMap() ?? {},
    "sessions:materialize": (input) => materializeSession(input, {
      handoff, sessionStatus, tmux, readSession: (sid) => oc.readSession(sid),
      configGet: () => local.configGet(), refresh: () => syncState.refreshNow(),
    }),
    // WS11 D6 (S10): the close flow — confirm copy, then worktree removal → kill → metadata → refresh — on the box.
    "sessions:close-preview": async (i) =>
      previewClose({
        project: i?.project,
        windowIndex: i?.windowIndex ?? undefined,
        projects: await tmux.listProjects(),
        cleanOnClose: (await local.configGet().catch(() => ({})))?.worktreeCleanOnClose === true,
        isRunning: (w, project) =>
          w.opencodeSessionId
            ? Boolean(streamInterp?.getState(w.opencodeSessionId)?.running)
            : terminalRunning(project, w.index) === true,
      }),
    // (`wholeThread` is refused until its delete is safe against a window or a handoff that starts meanwhile, and can be finished after a
    // failure: B3 of docs/superpowers/specs/2026-12-25-handoff-one-conversation.md)
    "sessions:close": async (i) => {
      if (i?.wholeThread === true) return { ok: false, error: "This box can't delete a whole conversation yet." };
      const close = () => closeSession(
        {
          project: i?.project,
          windowIndex: i?.windowIndex ?? undefined,
          dirtyWorktree: i?.dirtyWorktree,
          deleteConversation: i?.deleteConversation === true,
          expect: i?.expect && typeof i.expect === "object" ? i.expect : undefined,
        },
        {
          listProjects: () => tmux.listProjects(),
          cleanOnClose: async () => (await local.configGet())?.worktreeCleanOnClose === true,
          removeWorktree: (a) => local.gitRemoveWorktree(a),
          deleteConversation: (sid) => oc.deleteSessionRaw(sid),
          holdThread: handoff?.withWholeThread,
          isAgentConversation: agents?.isAgentConversation,
          childrenOf: (sid) => oc.listChildSessions(sid),
          killWindow: (a) => tmux.killWindow(a),
          killSession: (n) => tmux.killSession(n),
          projectMetaDelete: (n) => local.projectMetaDelete(n),
          refresh: () => syncState.refreshNow(),
        },
      );
      // deleting the conversation ends its handoff first. (A window that no longer shows it is closeSession's own refusal.)
      const doomed = i?.deleteConversation === true && i?.windowIndex != null ? i?.expect?.opencodeSessionId : null;
      if (!doomed || !handoff?.withoutHandoff) return close();
      const stillCurrent = async () =>
        (await tmux.listProjects()).find((p) => p.tmuxSession === i.project)?.windows?.find((w) => w.index === i.windowIndex)?.opencodeSessionId === doomed;
      try {
        return await handoff.withoutHandoff(doomed, { stillCurrent }, close);
      } catch (e) {
        if (e?.name !== "HandoffError") throw e;
        return { ok: false, error: e.message };
      }
    },
    "tmux:kill-session": async (n) => {
      const result = await tmux.killSession(n);
      await syncState.refreshNow();
      return withThreadIds(result);
    },
    "tmux:kill-window": async (i) => {
      const result = await tmux.killWindow(i);
      await syncState.refreshNow();
      return withThreadIds(result);
    },
    "tmux:select-window": async (i) => {
      const result = await tmux.selectWindow(i);
      await syncState.refreshNow();
      return withThreadIds(result);
    },

    // ---- opencode: simple pass-throughs ----

    // preload: ipcRenderer.invoke(IPC.opencodeMessages, sessionId, opts?)
    // → args[0] = sessionId (string), args[1] = optional {limit}.
    //
    // The desktop passes `{limit} = {limit: 100}` for the tail-first mount
    // fetch and `{}` (whole history) for "Load earlier"; no limit at all keeps
    // the full transcript. The native iOS client passes {limit, slim}. The
    // duplicated tool stdout is stripped server-side for every client.
    // `view:true` adds `message.view` (WS11 D8+). `running` is the interpreter's, never the client's.
    "opencode:messages": (sessionId, opts) =>
      oc.listMessages(sessionId, {
        ...(opts ?? {}),
        running: streamInterp?.getState(sessionId)?.running === true,
        ledger: streamInterp?.ledgerFor?.(sessionId) ?? null,
        ...handoffViewOpts(sessionId, opts),
        client: true,
      }),

    // Context usage for a session that may be idle. The live `stream/context`
    // frame is emitted only when an assistant message arrives, so a client
    // opening an existing conversation has nothing to render until the next
    // turn. This derives the same payload from the persisted transcript, using
    // the same shared breakdown function, so an idle session is correct on
    // open. Returns null when the transcript has no billed assistant turn yet.
    "opencode:context": (sessionId) => measureContext(sessionId),

    // WS11 D2 (T21): the same `cache` payload the stream emits, computed from the
    // persisted transcript so an idle session is right on open. null when no
    // assistant turn has completed. Mirrors opencode:context.
    "opencode:cache": async (sessionId) => {
      if (typeof sessionId !== "string" || !sessionId) return null;
      // The TTL this session's requests ask for: the user's choice, else 1 hour for a conversation and 5 minutes for
      // background work, which reads 1 hour once its transcript shows a gap of more than 5 minutes between two steps
      // (src/shared/cacheTtlPolicy.mjs). Not known (the setting or the session can't be read) → 5m.
      let chosen = null;
      try {
        chosen = explicitCacheTtl(await local.configGet());
      } catch {
        /* non-fatal: read as never chosen */
      }
      const conversation = chosen ? null : await conversationKindOf((id) => oc.readSession(id), sessionId);
      // Only background work nobody chose a TTL for needs to know it EVER paused. The history store answers that; only when it
      // can't, and no pause is among the newest messages, is the whole transcript read.
      const needsPause = chosen === null && conversation === false;
      const stored = needsPause ? await pausedFromStore(sessionId) : null;
      const messages = await readRecentOrAll(oc, sessionId, (m) =>
        selectLastAssistantCompletion(m) != null && selectLatestTokenUsage(m) != null && (!needsPause || stored !== null || sessionHasPaused(m)));
      const lastCompleted = selectLastAssistantCompletion(messages);
      if (lastCompleted == null) return null;
      const found = selectLatestTokenUsage(messages);
      return computeStaleCache({
        lastCompleted,
        now: Date.now(),
        ttlMs: selectCacheTtlMs(effectiveCacheTtl({ chosen, conversation, paused: stored ?? sessionHasPaused(messages) })),
        cachedTokens: (found?.tokens?.cache?.read ?? 0) + (found?.tokens?.cache?.write ?? 0),
        running: streamInterp?.getState(sessionId)?.running === true,
      });
    },

    // Single-message fetch for live-turn splice (returns null on miss).
    "opencode:message": (sessionId, messageId, opts) =>
      oc.getMessage(sessionId, messageId, { ...(opts ?? {}), ledger: streamInterp?.ledgerFor?.(sessionId) ?? null, ...handoffViewOpts(sessionId, opts), client: true }),

    // preload: ipcRenderer.invoke(IPC.opencodePrompt, { sessionId, text, model, attachments, mentions })
    // → args[0] = that object; opencode.mjs sendPrompt expects the same shape
    "opencode:prompt": async (input) => {
      await delegateView?.assertWritable(input?.sessionId);
      checkDelivery(input);
      await keepViewWindowsOpen(input?.sessionId);
      // Prompt origin (shared-knowledge §9.2): this handler is the ONLY place a
      // prompt is stamped `user`. The field is set here, after the spread, so a
      // client-supplied `origin` can never survive; every other caller of the
      // prompt path leaves it unset (recorded as "unknown"). A client may only
      // LOWER the origin: `appGenerated: true` (text the app composed, e.g.
      // "Build here" re-sending the plan agent's plan) records "unknown".
      // The flag itself never travels on.
      const { appGenerated, ...clientInput } = input ?? {};
      const userInput = input && { ...clientInput, origin: appGenerated === true ? "unknown" : "user" };
      if (userInput) delete userInput.cardAnswer; // the box's own mark for a press on a question card, never a client's to set
      const send = async (userInput) => {
        // a message never goes without a model (spec 2026-12-29-no-auto-model §4); a steered one joins the running turn
        const filled = userInput && !userInput.delivery && !userInput.model ? await sessionModels.resolve(liveSessionOf(userInput.sessionId)) : null;
        if (filled) userInput = { ...userInput, model: filled.model };
        if (!userInput?.delivery) await assertChatModel(userInput, userInput?.model);
        // A send into a topic names one of THIS chat's topics, or nothing is posted (consolidated work, phase 3a).
        if (userInput?.topicId) topics?.live?.validateSend(userInput);
        if (userInput && requests) Object.assign(userInput, requests.reserveSend(userInput));
        // Auto-handoff §6.1: the admission resolver runs before anything else — a
        // replaced conversation's message goes to its successor; during a handoff it
        // waits on the box (`held`). The result carries `deliveredTo`.
        const result = handoff && userInput ? await handoff.admitUserPrompt(userInput) : await oc.sendPrompt(userInput);
        // Shared knowledge §3.1: a session is pinned to its project at its first user prompt, from the directory it
        // has NOW (a background job was created under its parent and moved into its worktree), for the session the
        // message reached. Fire-and-forget: it can never delay or fail the send.
        if (userInput) pinForKnowledge(result?.deliveredTo ?? userInput.sessionId);
        if (filled?.save) await saveFilledModel(result?.deliveredTo ?? liveSessionOf(userInput.sessionId), filled.model);
        return result;
      };
      if (userInput?.spoken === undefined) return send(userInput);
      // A spoken message (iPhone app spec C3): one prompt per noteId (sendPrompt tells the model when it was said).
      if (!spokenNotes) throw new Error("This box can't take spoken messages");
      return spokenNotes.send(userInput, { postPrompt: send });
    },

    // preload: ipcRenderer.invoke(IPC.opencodeAbort, sessionId)
    // → args[0] = sessionId (string)
    // K5: this channel is the USER's Stop. On an ordinary session it resumes
    // pending STEERING input afterwards (interrupt?resume=true; queued prompts
    // stay parked) — matching the old "Stop, then the queued message goes out".
    "opencode:abort": async (sessionId) => {
      await delegateView?.assertWritable(sessionId);
      await noteUserStop?.(sessionId); // the Stop is on record (durably) before the interrupt is sent
      return oc.interruptSession(sessionId, { resume: true });
    },

    // K4: the session's pending user messages — the interpreter's snapshot
    // ({epoch, rev, items}), hydrating first when it isn't known yet.
    "opencode:inbox": async (sessionId) => {
      await requireInbox(sessionId);
      return streamInterp.getInbox(sessionId);
    },

    // K4: cancel one pending message. The outcome comes from authoritative
    // evidence only (see streamInterp.cancelInbox): V2's DELETE answers 204
    // even for an item that was already delivered.
    "opencode:inbox-cancel": async (input) => {
      const sessionId = input?.sessionId;
      const id = input?.id;
      await delegateView?.assertWritable(sessionId);
      await requireInbox(sessionId);
      if (typeof id !== "string" || !id) throw new Error("id is required");
      // A message still waiting for a handoff is the box's own; past that, OpenCode answers, on the live session.
      const waiting = await handoff?.cancelHeld?.(id);
      const live = handoff?.resolveAdmissionTarget?.(sessionId).target ?? sessionId;
      const r = waiting
        ? { outcome: "cancelled", item: waiting }
        : await streamInterp.cancelInbox(live, id, {
            deleteItem: () => oc.cancelInboxItem(live, id),
            getMessage: () => oc.getMessage(live, id),
          });
      requests?.cancel({ sessionId, id, outcome: r.outcome });
      // WS02 (SF-5): the box writes the outcome sentence and decides what may be restored.
      return { ...r, ...describeInboxCancel(r, { restore: input?.restore === true }) };
    },

    // N1: switch one pending message between "steer" (Now) and "queue" (after
    // this turn). `changed` only on a delivery.changed event for that value —
    // see streamInterp.setInboxDelivery.
    "opencode:inbox-set-delivery": async (input) => {
      const sessionId = input?.sessionId;
      const id = input?.id;
      const delivery = input?.delivery;
      await delegateView?.assertWritable(sessionId);
      await requireInbox(sessionId);
      if (typeof id !== "string" || !id) throw new Error("id is required");
      if (delivery !== "steer" && delivery !== "queue") throw new Error('delivery must be "steer" or "queue"');
      const live = handoff?.resolveAdmissionTarget?.(sessionId).target ?? sessionId;
      const r =
        (await handoff?.setHeldDelivery?.(id, delivery)) ??
        (await streamInterp.setInboxDelivery(live, id, delivery, {
          patchItem: () => oc.setInboxDelivery(live, id, delivery),
          getMessage: () => oc.getMessage(live, id),
        }));
      return { ...r, ...describeInboxSetDelivery(r) };
    },

    // preload: ipcRenderer.invoke(IPC.opencodePermissions, sessionId?) → args[0] = sessionId
    // Scope the list to the session's directory — opencode returns [] for a
    // non-default-directory session on the unscoped endpoint, so an unpassed
    // sessionId made the PermissionCard never appear on mobile (turn hangs).
    // Background-job children no longer surface here (BET-418 §A): a job is
    // created with a pre-flight permission ruleset and never asks once running.
    "opencode:permissions": async (sessionId) => oc.listPermissions(sessionId),

    // preload: ipcRenderer.invoke(IPC.opencodePermissionReply, { requestId, reply, sessionId })
    // → args[0] = { requestId, reply, sessionId }; opencode.mjs replyPermission expects same shape
    "opencode:permission-reply": async (input) => {
      await delegateView?.assertWritable(input?.sessionId);
      if (unconfirmedSpoken(notFromClient(input))) return { ok: false, ...CONFIRM_REQUIRED };
      return oc.replyPermission(input);
    },

    // preload: ipcRenderer.invoke(IPC.opencodeQuestions, sessionId?)  → args[0] = sessionId
    // Background-job children no longer surface here (BET-418 §A) — see
    // opencode:permissions above.
    "opencode:questions": async (sessionId) => {
      const questions = await oc.listQuestions(sessionId);
      return questionsDecorator && sessionId ? questionsDecorator.decorate(sessionId, questions) : questions;
    },

    // preload: ipcRenderer.invoke(IPC.opencodeQuestionReply, { requestId, answers, sessionId })
    // → opencode.mjs replyQuestion expects { requestId, answers, sessionId }
    "opencode:question-reply": async (input) => {
      await delegateView?.assertWritable(input?.sessionId);
      if (unconfirmedSpoken(notFromClient(input))) return { ok: false, ...CONFIRM_REQUIRED };
      return replyQuestionOnce(input);
    },

    // preload: ipcRenderer.invoke(IPC.opencodeQuestionReject, { requestId, sessionId })
    // → opencode.mjs rejectQuestion expects { requestId, sessionId }
    "opencode:question-reject": async (input) => {
      await delegateView?.assertWritable(input?.sessionId);
      return oc.rejectQuestion(input);
    },

    // preload: ipcRenderer.invoke(IPC.opencodeModels)  → no args.
    // Model display overrides (Settings → Models → edit) are applied here so
    // every consumer of opencodeModels() — the settings table AND the composer
    // model picker — sees the same overridden name / description / context.
    "opencode:models": async () => {
      const cfg = await local.configGet();
      // strict: an unreadable catalogue rejects, so the renderer keeps its last list instead of adopting [].
      return oc.listModels(cfg.modelOverrides ?? {}, { strict: true });
    },

    // BET-1244: the read-only, side-effect-free routing decision — the generic
    // routing decision for a surface. It takes the SURFACE explicitly
    // ("main" | "sub"), so the same single decision core (chooseModel — the one
    // the subagent path calls) can answer for either, and returns the decision
    // VERBATIM: { model, reason, alternatives, changed }. No state is written,
    // no prompt is sent. It never throws — on any internal failure it returns
    // the incumbent unchanged with reason "routing unavailable", so a routing
    // failure can never fail a turn (the same guarantee chooseSubagentModel
    // makes).
    // "Which of these models can take a turn right now?" — per candidate
    // {model, usable, reason, resetsAt}; omitted candidates → the routable
    // catalogue. Same checks as the router's hard exclusions.
    "routing:usable-models": async (input) => {
      const { usableModelsNow } = await import("./backgroundModelRunner.mjs");
      const candidates = Array.isArray(input?.candidates) ? input.candidates : undefined;
      return usableModelsNow({ candidates, configGet: () => local.configGet() });
    },
    "routing:choose": async (input) => {
      const incumbent = input?.incumbent ?? null;
      const agent = input?.agent ?? "general";
      const surface = input?.surface === "sub" ? "sub" : "main";
      // BET-1276 12a: the dev-only overrides bag. Gated on NODE_ENV !==
      // "production" — when gated off the field is IGNORED silently, never
      // rejected, so a stale client can't break a real turn. The injected
      // clock/harness path is read-only and side-effect-free (see
      // src/shared/routingOverrides.mjs).
      const routingOverridesOn = process.env.NODE_ENV !== "production";
      const nowMs = resolveNowOverride(input?.overrides, routingOverridesOn, Date.now());
      // The entire gather + decide is one guarded unit: a failing catalogue,
      // snapshot reader, health tracker or a throwing router all degrade to the
      // incumbent-unchanged fallback below, never a throw to the caller.
      try {
        let cfg = {};
        try {
          cfg = (await local.configGet()) ?? {};
        } catch {
          cfg = {};
        }
        const policy = cfg?.modelRouting ?? {};
        let quota = [];
        try {
          quota = usageListSnapshots();
          if (!Array.isArray(quota)) quota = [];
        } catch {
          quota = [];
        }
        // BET-1244/S1c: the FILTERED catalogue. listRoutableModels is the one
        // place routing consent is computed — do not build a second filter here
        // (use routingListRoutableModels, never raw listModels / oc.listModels).
        let catalog = [];
        try {
          catalog = await routingListRoutableModels(surface, cfg);
          if (!Array.isArray(catalog)) catalog = [];
        } catch {
          catalog = [];
        }
        let services = null;
        try {
          services = await buildRoutingServices(cfg, {
            catalogIndex: routingCatalogIndex,
            endpoints: catalog,
            snapshots: quota,
            providerHealthState: routingProviderHealthState,
            endpointHealthSnapshot: routingEndpointHealthSnapshot,
            endpointSummary: routingEndpointSummary,
            pacing: routingPacing,
          }, nowMs);
        } catch (e) {
          // 11e: a silently-degrading services build is how "no model passes
          // constraints (identity)" hides. Never fatal — routing degrading is
          // correct, degrading silently is not.
          console.error(`[router] routing services degraded, routing on absent context: ${e?.message ?? e}`);
          services = null;
        }
        // BET-1276 12a: apply the dev-only overrides bag for this ONE call —
        // replaces accounts/health on services, filters the candidate pool to
        // enabledMain/enabledSub for this surface. Gated off in production.
        const { services: effServices, catalog: effCatalog } = applyRoutingOverrides({
          services,
          catalog,
          surface,
          overrides: input?.overrides,
          gated: routingOverridesOn,
        });
        // Resolve the incumbent's FULL catalog endpoint (the normalized
        // OpencodeModel with cost/capabilities) so the eligibility gate sees the
        // real endpoint, not a price-less stub. BET-1270 6e reviewer Block: a
        // stripped {providerID, id} fails autoEligibility's Price/Caching gates,
        // forcing `incumbent-ineligible` off a perfectly describable incumbent on
        // every boundary-crossing turn. Fall back to the stripped stub only when
        // the incumbent is absent from the routable catalog (genuinely not
        // routable → honestly ineligible).
        const fullIncumbent = incumbent
          ? (Array.isArray(effCatalog) ? effCatalog : []).find(
              (c) =>
                c?.providerID === incumbent.providerID &&
                String(c?.id ?? c?.modelID ?? "") === String(incumbent.modelID ?? incumbent.id ?? ""),
            ) ?? null
          : null;
        const catalogIncumbent =
          fullIncumbent ??
          (incumbent
            ? { providerID: incumbent.providerID, id: incumbent.modelID ?? incumbent.id }
            : null);
        // BET-1270 6e: the box-side facts about the incumbent the renderer
        // sent, reported back on the SAME round trip (no second fetch, no
        // renderer-held health/eligibility state). `incumbentHealthy` is false
        // when the incumbent's provider is excluded or failing; `incumbentStillEligible`
        // is the SAME completeness gate the router uses (autoEligibility), so the
        // renderer's shouldSwitch can force an ineligible/unhealthy incumbent out.
        const overriddenHealth = resolveHealthOverride(input?.overrides, routingOverridesOn);
        // W4/BET-1536: the incumbent is unhealthy when EITHER register
        // excludes it — the account (out-of-credit/unauthorized/rate-limited)
        // or its endpoint (dead/not-found/forbidden/rate-limited deadline).
        const incumbentAccountState =
          overriddenHealth?.[incumbent?.providerID] ??
          routingProviderHealthState(incumbent?.providerID) ??
          "ok";
        const incumbentEndpointState = incumbent
          ? (routingEndpointHealthSnapshot?.() ?? {})[endpointKey(incumbent)] ?? "ok"
          : "ok";
        const incumbentHealthy = ![
          "out-of-credit", "unauthorized", "rate-limited", "failing",
          "dead", "not-found", "forbidden",
        ].includes(incumbentAccountState === "ok" ? incumbentEndpointState : incumbentAccountState);
        const stillEligible = catalogIncumbent
          ? incumbentStillEligible(catalogIncumbent, effServices)
          : true;
        const decision = chooseModel({
          intent: {
            kind: surface === "sub" ? "subagent" : "main",
            agent,
            needs: input?.needs ?? {},
            // BET-1267 3b: the renderer sends the REAL conversation size. An
            // absent value is a caller bug — pass undefined through so the
            // headroom check skips instead of silently passing 0 (which would
            // read as "zero tokens").
            contextTokens: typeof input?.contextTokens === "number" ? input.contextTokens : undefined,
            incumbent: catalogIncumbent,
          },
          catalog: effCatalog,
          policy,
          nowMs,
          services: effServices,
        });
        // The box-side signal that routing ran (BET-1265). Always logged, no
        // debug flag: a decision nobody watches is a decision not made. One
        // pure formatter (BET-1301) prints the decision's inputs — the real
        // conversation size and what the turn needed — alongside its outputs.
        console.log(describeDecision(decision, { surface, agent }));
        // BET-1535 (S3): a no-healthy-endpoint verdict is the router saying it
        // knows every candidate is dead. The response carries the typed
        // verdict with NO model — never a substitution of the (possibly
        // excluded) incumbent or a silent fall-through to the box default.
        // Well-formed for the renderer: every field the decision UI reads is
        // present, `changed: false`, no alternatives.
        if (decision?.kind === "no-healthy-endpoint") {
          return {
            kind: "no-healthy-endpoint",
            model: null,
            reason: decision?.reason ?? "",
            excluded: Array.isArray(decision?.excluded) ? decision.excluded : [],
            // WS11 D4 (K3): the banner copy, worded by the box from the router's
            // structured per-key states.
            copy: formatNoHealthyEndpointCopy(decision),
            alternatives: [],
            changed: false,
            incumbentHealthy,
            incumbentStillEligible: stillEligible,
            trace: decision?.trace ?? null,
            savingsPerTurn: null,
            rewarmCost: null,
          };
        }
        // On the off-path / no-survivors path chooseModel returns the very
        // catalogIncumbent reference it was handed; map that back to the
        // original structured incumbent so the decision stays byte-identical.
        // A real winner / alternative is normalised into {providerID, modelID}.
        // Optimizer P2.3 (BET-1345): the two server-priced numbers the renderer
        // feeds the rewarm hysteresis in shouldSwitch. `savingsPerTurn` is the
        // winner's assessed cost saving over the incumbent in $ (null when the
        // incumbent did not survive routing — shouldSwitch already forced that
        // switch). `rewarmCost` is what re-writing the winner's cache prefix
        // costs, from the SAME blended-price inputs assess used (never a second
        // price computation here).
        const costs = decision?.costs;
        const cachedPrefixTokens =
          typeof input?.cachedPrefixTokens === "number" && Number.isFinite(input.cachedPrefixTokens)
            ? input.cachedPrefixTokens
            : null;
        const savingsPerTurn =
          costs && typeof costs.incumbent === "number" && typeof costs.winner === "number"
            ? costs.incumbent - costs.winner
            : null;
        const rewarmCost =
          costs && typeof costs.winnerCacheWritePrice === "number" && cachedPrefixTokens !== null
            ? cachedPrefixTokens * CACHE_WRITE_MULTIPLIER * costs.winnerCacheWritePrice
            : null;
        return {
          kind: decision?.kind === "selected" ? "selected" : "unrouted",
          model:
            decision?.model === catalogIncumbent
              ? incumbent
              : toDeliverModel(decision?.model ?? incumbent),
          reason: decision?.reason ?? "",
          alternatives: Array.isArray(decision?.alternatives)
            ? decision.alternatives.map(toDeliverModel).filter(Boolean)
            : [],
          changed: decision?.changed === true,
          incumbentHealthy,
          incumbentStillEligible: stillEligible,
          trace: decision?.trace ?? null,
          savingsPerTurn,
          rewarmCost,
        };
      } catch (e) {
        console.warn("[router] routing:choose failed, using incumbent:", e?.message ?? e);
        return {
          kind: "unrouted",
          model: incumbent,
          reason: "routing unavailable",
          alternatives: [],
          changed: false,
          incumbentHealthy: true,
          incumbentStillEligible: true,
          savingsPerTurn: null,
          rewarmCost: null,
        };
      }
    },

    // BET-1244: the Accounts "Try again" action. Delegates straight to
    // providerHealth.retry (S4c), which already encodes the supported-vs-custom
    // behaviour — supported read the meter and clear only on funds; custom clear
    // optimistically with no traffic. `message` is a short factual sentence the
    // row can display and is NEVER empty: the button reports both outcomes
    // (AGENTS.md: it does the thing and says so / fails and says why).
    // ---- multi-account seats (spec §8 Contract v2) ----
    // list / set-mode / set-active / rename / add-seat / seat-status /
    // add-seat-confirm / cancel-seat / remove-seat / session-seat. A refusal is a
    // `{error}` RESULT from the contract's closed list; anything unexpected is
    // one safe literal (class-1). See accountsManager.mjs.
    ...(accountsManager ? accountsManager.channels : {}),

    "accounts:retry": async (input) => {
      const providerID = typeof input?.providerID === "string" ? input.providerID.trim() : "";
      if (!providerID) {
        return { ok: false, state: "unknown", message: "No provider id given to retry." };
      }
      if (!providerHealth || typeof providerHealth.retry !== "function") {
        return {
          ok: false,
          state: "unknown",
          message: "Provider health isn't wired on this box — can't retry.",
        };
      }
      try {
        // The Kimi row's id is a wire id, not a provider: health is keyed on the region
        // provider that holds the key, so retrying the row id would clear nothing.
        let target = providerID;
        if (providerID === KIMI_ROW_ID) {
          target = await providerIDForAdapter("kimi");
          if (!target) {
            return { ok: false, state: "unknown", message: "Kimi has no API key connected — connect Kimi first, then try again." };
          }
        }
        const r = await providerHealth.retry(target);
        const cleared = r?.cleared === true;
        const state = typeof r?.state === "string" && r.state ? r.state : "unknown";
        return {
          ok: cleared,
          state,
          message: cleared
            ? `${target} is back in the pool (out-of-credit flag cleared).`
            : `${target} still reports out of credit — check the account.`,
        };
      } catch (e) {
        return { ok: false, state: "error", message: `Retry failed: ${e?.message ?? "unknown error"}` };
      }
    },

    // BET-1250: the Accounts list's per-provider health snapshot. The renderer
    // builds its rows from usage readings + subscription status + the health
    // states below — the same providerHealth engine that gates the router, so
    // "what the UI shows" can never drift from "what blocks Auto" (one gate).
    // Degrades to { providers:{}, endpoints:{} } when the engines aren't wired
    // (routing inert) — never throws. `retryInMs` is present only while a
    // provider or endpoint is rate-limited.
    // BET-1537 (S5, §W9): the response gains the per-ENDPOINT detail map
    // (`endpoints`, keyed "providerID/modelID" — the resolved state, the
    // rate-limit deadline, and the last failure's reason) next to the
    // provider facade map (`providers`), both read from the ONE health
    // engine, so the row/model badges cannot disagree with what blocks Auto.
    "accounts:health": async () => {
      const empty = { providers: {}, endpoints: {} };
      if (!providerHealth || typeof providerHealth.all !== "function") return empty;
      const all = providerHealth.all() ?? {};
      const out = {};
      for (const [providerID, state] of Object.entries(all)) {
        const retryInMs =
          state === "rate-limited" && typeof providerHealth.retryIn === "function"
            ? providerHealth.retryIn(providerID)
            : undefined;
        // A state the usage read set (a Go key refused with 401 / 403) says so, with the provider's own sentence when it sent one.
        const fromUsage = state === "unauthorized" ? providerHealth.engine?.register?.accounts?.[providerID] : null;
        // #108: a plan held until its stated reset names the limit, so the row can
        // say "Weekly limit used up" instead of a bare rate limit. Only when held.
        const hold = state === "rate-limited" && typeof providerHealth.holdOf === "function" ? providerHealth.holdOf(providerID) : null;
        out[providerID] =
          fromUsage?.source === "usage"
            ? { state, retryInMs, source: "usage", ...(fromUsage.reason?.message ? { message: fromUsage.reason.message } : {}) }
            : hold
              ? { state, retryInMs, hold: { window: hold.window } }
              : { state, retryInMs };
      }
      let endpoints = {};
      try {
        endpoints = providerHealth.engine?.endpointDetail?.() ?? {};
      } catch {
        endpoints = {};
      }
      // WS11 D4 (K3): each endpoint's one-line state and the worst per provider,
      // worded now (they are polled, so the age text is as fresh as the poll).
      const nowMs = Date.now();
      const withLines = {};
      for (const [key, entry] of Object.entries(endpoints)) {
        withLines[key] = { ...entry, stateLine: formatEndpointStateLine(entry, nowMs) };
      }
      let enabledCounts = {};
      try {
        for (const ep of (await getProviderEndpoints()) ?? []) {
          enabledCounts[ep.id] = Array.isArray(ep.enabledModels) ? ep.enabledModels.length : 0;
        }
      } catch {
        enabledCounts = {};
      }
      return { providers: out, endpoints: withLines, providerLines: providerLinesFor(endpoints, enabledCounts, nowMs) };
    },

    // WS11 D4 (K2): every Accounts row's text / tone / control / register line,
    // built on the box from the reads the desktop used to make itself. Never
    // throws: a failed source degrades that part (a row with no usage reads "No
    // usage data", never a made-up number).
    "accounts:row-states": async () => {
      const safe = async (fn, fallback) => {
        try {
          return (await fn()) ?? fallback;
        } catch {
          return fallback;
        }
      };
      const [statuses, endpoints, snapshots, health] = await Promise.all([
        safe(() => readSubscriptionStatuses(), []),
        safe(() => getProviderEndpoints(), []),
        safe(() => usageListSnapshots(), []),
        safe(() => handlers["accounts:health"](), null),
      ]);
      return buildAccountRowStates({ statuses, providers: endpoints, snapshots, health, nowMs: Date.now() });
    },

    // BET-1537 (S5, §W9): "Send probe" on a custom endpoint row — runs the
    // health engine's probe against ONE endpoint key NOW (forced, evidence is
    // recorded like any probe: it can prove the endpoint or re-arm an
    // authoritative state) and reports BOTH branches (AGENTS.md). Returns
    // { ok, outcome, message }.
    "accounts:endpoint-probe": async (input) => {
      const endpointKey = typeof input?.endpointKey === "string" ? input.endpointKey.trim() : "";
      if (!endpointKey || !endpointKey.includes("/")) {
        return { ok: false, outcome: null, message: "No endpoint key given to probe." };
      }
      const engine = providerHealth?.engine;
      if (!engine || typeof engine.probeEndpoint !== "function") {
        return { ok: false, outcome: null, message: "Endpoint health isn't wired on this box — can't probe." };
      }
      try {
        const r = await engine.probeEndpoint(endpointKey, { kind: "manual-reset", force: true });
        if (r == null) {
          return { ok: false, outcome: "skipped", message: "Probe didn't run — the probe runner isn't wired or a probe is already in flight for this endpoint." };
        }
        const outcome = typeof r?.outcome === "string" ? r.outcome : "failure";
        return {
          ok: outcome === "success",
          outcome,
          message:
            outcome === "success"
              ? `${endpointKey} responded — unproven flag cleared.`
              : `${endpointKey} did not respond (${r?.httpStatus ?? r?.code ?? "no reply"}).`,
        };
      } catch (e) {
        return { ok: false, outcome: "error", message: `Probe failed: ${e?.message ?? "unknown error"}` };
      }
    },

    // BET-1249: the provider-agnostic model catalogue for the renderer's
    // "Models we couldn't identify" block. Read-only — the renderer builds the
    // matcher (shared modelCatalog.mjs) over the returned entries and persists
    // user declarations through configUpdate, NOT this channel. An empty box
    // catalogue is reported as { supported:false } (never thrown), matching
    // the sibling degradation contract.
    "opencode:model-catalog": async () => {
      try {
        const entries = catalogAllModels();
        return { supported: entries.length > 0, size: entries.length, entries };
      } catch {
        return { supported: false, size: 0, entries: [] };
      }
    },

    // Provider management — now served from the server (BET-82.3).
    // get-providers: read opencode.jsonc and project the configured provider
    // blocks into ProviderEndpoint[] (id/name/baseURL/hasApiKey/enabledModels),
    // which is exactly what the Settings ProvidersCard form consumes. This must
    // NOT return the raw /provider HTTP shape { all, connected, default } — that
    // object has no rows for the card to map over, so custom providers (e.g.
    // "My provider") would never be prefilled (BET-114).
    "opencode:get-providers": () => getProviderEndpoints(),

    // discover-models: query an OpenAI-compatible endpoint's /models.
    // POSITIONAL args (baseURL, apiKey) — httpApi/preload both send
    // `rpc(channel, baseURL, apiKey)` and dispatch() spreads args, so an
    // object-destructuring handler here reads `.baseURL` off a STRING and
    // discovery silently ran against "" ("unreachable: could not reach the
    // endpoint" on every Refresh). apiKey "" = recover the stored key from
    // opencode.jsonc server-side (Refresh never re-sends the secret).
    "opencode:discover-models": (baseURL, apiKey) =>
      providers.discoverModelsForEndpoint(baseURL ?? "", apiKey ?? ""),

    // set-providers: apply upsert/remove mutations to opencode.jsonc.
    // Args: { upsert?: ProviderInput[], remove?: string[] }
    "opencode:set-providers": (input) =>
      setProviders(input ?? {}).then((res) => {
        // W8 #2 (BET-1536): a provider configuration change clears the
        // affected keys — config churn is not evidence either way (a new key
        // or baseURL invalidates the old failures) — and the endpoints
        // re-admit through their probes/next attempts.
        try {
          const affected = [
            ...(Array.isArray(input?.upsert) ? input.upsert : []).map((p) => p?.id),
            ...(Array.isArray(input?.remove) ? input.remove : []),
          ].filter((id) => typeof id === "string" && id);
          for (const providerID of affected) {
            void providerHealth?.engine?.noteConfigChange({ providerID });
          }
        } catch (e) {
          console.warn("[provider-health] config-change clear failed:", e?.message ?? e);
        }
        // Custom endpoints changed: the Summary model may need a new pick.
        if (res?.ok) nudgeSummaryModel();
        return res;
      }),

    // get-subagents: read configured subagent blocks from opencode.jsonc.
    // Returns SubagentDef[] — the config-reading path backing the SubagentsCard.
    "opencode:get-subagents": () => providers.getSubagents(),

    // set-subagents: apply upsert/remove mutations to opencode.jsonc agent blocks.
    // Args: { upsert?: SubagentInput[], remove?: string[] }
    "opencode:set-subagents": (input) =>
      providers.setSubagents(input ?? {}),

    // sync-subagents (BET-123): reconcile the full model list against the
    // configured agent blocks + the caller's deactivated set, applying only
    // the diff via setSubagents. Args: { models: OpencodeModel[], deactivated:
    // string[] }. Returns the resulting SubagentDef[].
    "opencode:sync-subagents": (input) =>
      providers.syncSubagents(input ?? {}),

    // restart: bounce the box's own opencode systemd --user service so a
    // subagent/provider config write takes effect (opencode only re-reads the
    // `agent`/`provider` blocks at startup). Was a no-op stub pre-BET-123.
    "opencode:restart": () => restartOpencode(),

    // server-update apply (BET-225 stage 3 Part A / BET-357 §3): kick off
    // the box's self-update script (scripts/self-update.sh — git fetch +
    // reset --hard origin/main + npm ci --omit=dev + systemctl --user
    // restart manta-server). The script's final step kills this
    // manta-server process mid-run, so the child is detached via
    // `runServerSelfUpdate` rather than awaited here — the caller
    // (renderer UpdateBar) just sees the RPC promise resolve as soon as
    // spawn returns. No caller-supplied input (no injection surface);
    // script path is the module-level SELF_UPDATE_SCRIPT resolved from
    // `import.meta.url` so cwd never enters the calculation. The
    // `runServerSelfUpdate` reference comes from the `buildHandlers` deps
    // (injected by src/server/index.mjs in production; stubbed in
    // rpc.test.mjs for the regression guard) — see the comment block
    // above buildHandlers for why this isn't a module-level import.
    "server:update-apply": () => runServerSelfUpdate(SELF_UPDATE_SCRIPT),

    // preload: ipcRenderer.invoke(IPC.serverUpdateCheck) → no args.
    // Runs the update poller's own tick on demand and returns its verdict, so
    // Settings → About can answer "up to date" / "0.0.37 available" the moment
    // the user asks instead of waiting up to 30 min for the next poll. The
    // check is the poller's `runTick`, so a manual check that finds something
    // also raises the usual banner + push (deduped per version) rather than
    // reporting an update the rest of the UI knows nothing about.
    // Injected via buildHandlers deps for the same reason as
    // runServerSelfUpdate: the poller owns the state and is wired in
    // src/server/index.mjs.
    "server:update-check": async () => {
      const result = await checkServerUpdate();
      // BET-1096 stage 2: the CLI probe rides the call that already happens so
      // the box-update check gains the box-side CLI targets without a second
      // poller or channel. GUARDED: if detection throws or times out, return
      // the payload WITHOUT `targets` rather than failing the whole check — a
      // CLI probe must never be able to break the box-update check.
      if (cliDetector) {
        try {
          const targets = await withCliProbeTimeout(cliDetector.detect(), cliProbeTimeoutMs);
          if (Array.isArray(targets) && targets.length > 0) result.targets = targets;
        } catch {
          // Detection threw or timed out — return the box verdict untouched.
        }
      }
      // WS11 D3 (X3): the rows' wording (box + CLI targets), ready to render.
      result.view = updateTargetsView({ check: result, serverVersion });
      return result;
    },

    // single-CLI update (BET-1162, server half): upgrades exactly ONE installed
    // box CLI by catalog id, reusing the cached cliDetector + shared runUpgrade
    // spawn — this is the per-row action behind the renderer's per-row split
    // (BET-1159). Delegate to the injected `upgradeCli` (src/server/cliUpdates.mjs
    // in production; stubbed in rpc.test.mjs). Unknown/blank cliId (or an
    // unwired dep) resolves `{ok:false, error:"no upgrade path"}` rather than
    // ever throwing — the renderer's per-row save button expects a clean
    // result, not a rejection.
    "server:cli-update": async (ctx) => {
      const cliId = ctx?.cliId;
      if (!upgradeCli || typeof cliId !== "string" || !cliId) {
        return Promise.resolve({ ok: false, error: "no upgrade path" });
      }
      const result = await upgradeCli(cliId);
      // A successful CLI upgrade invalidates the shared detector's 5-minute
      // cache so the next server:update-check reflects the new version
      // immediately — the UI's "Claude Code has an update available" clears
      // right away instead of lingering for the TTL.
      if (result?.ok && cliDetector?.invalidate) cliDetector.invalidate();
      return result;
    },

    // preload: ipcRenderer.invoke(IPC.opencodeDefaultModel)  → no args
    "opencode:default-model": () => oc.getDefaultModel(),

    // preload: ipcRenderer.invoke(IPC.opencodeVcsBranch, directory?)
    // → args[0] = directory (string | undefined)
    "opencode:vcs-branch": (directory) => oc.getVcsBranch(directory),

    // preload: ipcRenderer.invoke(IPC.opencodeListSessions, directory?)
    // → args[0] = directory (string | undefined)
    "opencode:list-sessions": (directory) => oc.listSessions(directory),

    // preload: ipcRenderer.invoke(IPC.opencodeCompactSession, sessionId)
    // → args[0] = sessionId (string)
    "opencode:compact-session": async (sessionId) => {
      await delegateView?.assertWritable(sessionId);
      return oc.compactSession(sessionId);
    },

    // preload: ipcRenderer.invoke(IPC.opencodeCommands)  → no args
    // P1: optional `{ directory }` — the session's directory, so the project's own
    // commands are listed and N3's `background` mark is decided for them.
    "opencode:commands": (opts) =>
      oc.listCommands({
        directory: typeof opts?.directory === "string" && opts.directory ? opts.directory : undefined,
        backgroundNames: safeBackgroundNames,
      }),

    // preload: ipcRenderer.invoke(IPC.opencodeAgents)  → no args
    "opencode:agents": () => oc.listAgents(),

    // preload: ipcRenderer.invoke(IPC.opencodeSessionAgent, sessionId)
    // → args[0] = sessionId; opencode.mjs getSessionAgent expects the same
    "opencode:session-agent": (sessionId) => oc.getSessionAgent(sessionId),

    // preload: ipcRenderer.invoke(IPC.opencodeFindFiles, { query, directory })
    // → args[0] = { query, directory }; opencode.mjs findFiles expects same shape
    "opencode:find-files": (input) => oc.findFiles(input),

    // BET-1023: read configured opencode references (GET /api/reference) for
    // @-mention autocomplete + the Settings list. No args.
    "opencode:references": () => oc.listReferences(),

    // BET-1023: upsert the user's opencode references through the single
    // config-write path (providers.setReferences → config-file edit + reload).
    // Args { upsert: [{ alias, path|repository, branch?, description? }],
    //        remove?: string[] } — remove deletes the alias.
    "opencode:set-references": (input) => providers.setReferences(input ?? {}),

    // Sticky-trims C6: declare a model's list price in opencode's own config.
    // Args { providerID, modelID, cost: { input, output, cache_read?,
    // cache_write? } } ($/Mtok, finite ≥ 0, input+output required). Patches
    // ONLY that model's `cost` subtree via PATCH /global/config. Returns
    // { ok:true } | { ok:false, error }. On success the price memo is dropped so
    // the next optimizer:prices reflects the new `source:"config"` record.
    "opencode:set-model-cost": async (input) => {
      const res = await setModelCost(input ?? {});
      if (res.ok) optimizerPricesApi.invalidate();
      return res;
    },

    // BET-698 / WS06: server-side conversation search over opencode's SQLite
    // (messageSearch.mjs). Args { query, scope:"all", primarySessionId?, screenId?, screenSeq? } — the
    // box resolves the windows itself from the same sync state tmux:list serves
    // and returns grouped + labelled hits (legacy { query, sessionIds } still
    // works). Degrades to { supported:false } on a box without the Node 24
    // runtime; { degraded:true } when the search itself fails.
    // preload: ipcRenderer.invoke(IPC.opencodeSearchMessages, { query, scope, primarySessionId })
    "opencode:search-messages": (input) =>
      searchMessages(input ?? {}, { listProjects: projectsFromSyncState(syncState), threadResolver: handoff?.threadResolver }),

    // BET-1219: read-only spend/latency ledger over opencode's SQLite
    // (modelLedger.mjs). Args { sinceMs } — filters assistant rows to
    // time_created >= sinceMs (default 0 = all). Measurement only: no
    // routing, no behaviour change. Degrades to { supported:false } on a
    // box that hasn't taken the Node 24 runtime yet / has no opencode.db.
    "ledger:summary": async (opts) => withLedgerView(await ledgerSummary(opts ?? {})),

    // BET-1333: the Optimizer's memoized read model over the ledger
    // (optimizer/summary.mjs). No arguments. Memoized server-side behind a
    // 10 min TTL with an in-flight guard. Degrades to { supported:false } on a
    // box that hasn't taken the Node 24 runtime yet / has no opencode.db.
    "optimizer:summary": async () => withSummaryView(await optimizerSummaryFn(), await local.configGet()),

    // BET-1369: the windowed consumption read (optimizer/series.mjs). One
    // argument: the OPTIONAL range ("24h" | "7d" | "30d"; unknown → 24h). The
    // window is per-call and does NOT touch the optimizer:summary memo.
    // Memoized per range behind a 60s TTL. Degrades to { supported:false } on
    // a box without the Node 24 runtime / opencode.db.
    "optimizer:series": async (opts) => withSeriesView(await optimizerSeriesFn(opts?.range), opts?.range),

    // Sticky-trims C1: per-model list prices the optimizer's trim gate uses,
    // resolved config → price cache → unpriced (optimizer/prices.mjs). No
    // arguments. Body: { fetchedAt, models: { "<p>/<m>": {input, cacheRead,
    // cacheWrite, cacheWrite1h?, tiers?, source} }, unpriced: string[] } —
    // `unpriced` lists the CONNECTED models that resolve to no usable price
    // (the Settings providers card's "No prices" notice). Memoized ~60s.
    "optimizer:prices": async () => withUnpricedGroups(await optimizerPricesApi.get()),

    // preload: ipcRenderer.invoke(IPC.opencodeRunCommand, { sessionId, command, arguments, model?, attachments? })
    // → args[0] = that object; opencode.mjs runCommand expects same shape
    "opencode:run-command": async (input) => {
      await delegateView?.assertWritable(input?.sessionId);
      checkDelivery(input);
      await keepViewWindowsOpen(input?.sessionId);
      // Auto-handoff §6.1: a command is never held — refused while a handoff owns
      // the session, otherwise sent to the live end of the replacement chain.
      if (handoff && input) input = { ...input, sessionId: handoff.guardCommand(input.sessionId, { background: input.background === true }).target };
      // N2: resolves { jobId } (a Manta-wrapped run) or void (always-background).
      if (input?.background === true) return runBackgroundCommand(input);
      // What this handler runs, the user typed (Ask, chatCommandRules.mjs): set after the spread, so the client's own value never counts.
      const typed = input && { ...input, userTyped: true };
      if (input && (await isAlwaysBackground(input.sessionId, String(input.command ?? "").trim()))) {
        return oc.runCommand({ ...withoutBackground(typed), noSync: true });
      }
      const command = typed && "background" in typed ? withoutBackground(typed) : typed;
      const filled = command && !command.delivery && !command.model ? await sessionModels.resolve(command.sessionId) : null;
      if (!command?.delivery) await assertChatModel(command, filled?.model ?? command?.model);
      const ran = await oc.runCommand(filled ? { ...command, model: filled.model } : command);
      if (filled?.save) await saveFilledModel(command.sessionId, filled.model);
      return ran;
    },

    // ---- one conversation across handoffs: which sessions it is made of, and what its handoff is doing ----
    "thread:get": (sessionId) => requireHandoff().thread(sessionId),

    // ---- auto-handoff (spec §11 / §15): the REST routes' twins, one implementation ----
    // Errors are HandoffError (code + safe message); the transport shows `message`.
    "handoff:create": async (input) => ({ handoff: await requireHandoff().create(input ?? {}) }),
    "handoff:list": (input) => requireHandoff().list(input ?? {}),
    "handoff:get": (input) => {
      const h = requireHandoff().get(input?.id);
      if (!h) throw handoffExpired();
      return { handoff: h };
    },
    "handoff:start": async (input) => ({ handoff: await requireHandoff().start(input?.id, input ?? {}) }),
    "handoff:retry": async (input) => ({ handoff: await requireHandoff().retry(input?.id) }),
    "handoff:rewrite": async (input) => ({ handoff: await requireHandoff().rewrite(input?.id) }),
    "handoff:dismiss": async (input) => ({ handoff: await requireHandoff().dismiss(input?.id, { silence: input?.silence }) }),
    "handoff:set-mode": async (input) => ({ mode: await requireHandoff().setMode(input?.sessionId, input?.mode) }),
    "handoff:draft-consumed": async (input) => {
      await requireHandoff().draftConsumed(input?.id, input?.draftRevision);
      return undefined;
    },

    // ---- opencode: composite operations (mirror src/main/index.ts behavior) ----

    // opencode:fork-session
    // preload: ipcRenderer.invoke(IPC.opencodeForkSession, { sessionId, sessionName, windowName, cwd, messageID? })
    // desktop behavior (src/main/index.ts):
    //   1. opencodeForkSession(config, sessionId, messageID) → { id: newSessionId, ... }
    //   2. tmuxNewWindow(config, sessionName, windowName, cwd, true, newSessionId)
    //      (chatMode=true stamps @manta-session-id on the new window)
    //   3. return { newSessionId: forked.id, projects: await listProjects() }
    // mobile equivalent: oc.forkSession takes { sessionId, messageID }; then
    // we create a tmux window getting its index back, stamp it, then listProjects.
    "opencode:fork-session": async ({ sessionId, sessionName, windowName, cwd, messageID }) => {
      const forked = await oc.forkSession({ sessionId, messageID });
      await knowledge?.inheritChatOrigin?.(sessionId, forked.id);
      const resolvedCwd = await resolveProjectCwd(sessionName, cwd);
      const windowIndex = await tmux.newWindowGetIndex(sessionName, windowName, resolvedCwd);
      await tmux.restampSessionId(sessionName, windowIndex, forked.id);
      // BET-1454: refreshNow() materializes the refreshed tree — read it from
      // the snapshot instead of a second listProjects() shell-out whose
      // transient tmux fault would throw and forward raw stderr to the client.
      await syncState.refreshNow();
      return { newSessionId: forked.id, projects: syncState.snapshot().projects };
    },

    // opencode:clear-session
    // preload: ipcRenderer.invoke(IPC.opencodeClearSession, { sessionName, windowIndex, cwd, title })
    // desktop behavior (src/main/index.ts):
    //   1. opencodeCreateSession(config, cwd, title) → { id: newSessionId, ... }
    //   2. tmuxRestampSessionId(config, sessionName, windowIndex, newSessionId)
    //   3. return { newSessionId: sess.id, projects: await listProjects() }
    // mobile equivalent: oc.createSession({ directory, title }) then restamp.
    //
    // The workspace shows ONE conversation (the project chat's live session): the session this window carried is replaced by the new one there too,
    // else the sidebar entry keeps naming the old session (a window-less one) and opens it again. The old session stays in the chat's lineage, kept.
    // A cleared side chat's new session is a side chat too, noted before anything can show or follow it.
    "opencode:clear-session": async ({ sessionName, windowIndex, cwd, title }) => {
      const directory = await resolveProjectCwd(sessionName, cwd);
      const cleared = (await tmux.listProjects()).find((p) => p.tmuxSession === sessionName)?.windows?.find((w) => w.index === windowIndex);
      // the new chat works on the project the cleared one started in, wherever that one was moved to since
      let inherit = null;
      if (cleared?.opencodeSessionId && knowledge?.inheritChatOrigin) {
        const old = await oc.readSession(cleared.opencodeSessionId);
        if (old.state !== "found" && old.state !== "missing") throw new Error("Couldn't read this chat, so it wasn't cleared. Try again");
        inherit = (id) => knowledge.inheritChatOrigin(cleared.opencodeSessionId, id, old.session?.directory);
      }
      // a handoff of the cleared chat ends first, so it can't move this window afterwards
      const sess = await withoutHandoff(cleared?.opencodeSessionId, async () => {
        const created = await oc.createSession({ directory, title });
        await inherit?.(created.id);
        if (cleared?.opencodeSessionId) noteCleared?.(cleared.opencodeSessionId, created.id);
        await tmux.restampSessionId(sessionName, windowIndex, created.id);
        return created;
      }, { window: { sessionName, windowIndex }, changed: "any" });
      if (cleared?.opencodeSessionId) topics?.live?.onConversationReplaced?.(cleared.opencodeSessionId, sess.id);
      // a window opened only to look at a session is closed by the box once that session is done; the person just acted in this one
      if (cleared?.owner === "view") await tmux.stampOwner(sessionName, windowIndex, "user");
      await sessionStatus?.refreshRoleFacts?.();
      // BET-1454: snapshot, not a second shell-out (see fork-session above).
      await syncState.refreshNow();
      return { newSessionId: sess.id, projects: syncState.snapshot().projects };
    },

    // opencode:delete-session
    // preload: ipcRenderer.invoke(IPC.opencodeDeleteSession, { sessionId, sessionName, windowIndex })
    // desktop behavior (src/main/index.ts):
    //   1. opencodeDeleteSession(config, sessionId)
    //   2. tmuxKillWindow(config, sessionName, windowIndex).catch(() => {})
    //   3. return listProjects()
    // mobile equivalent: oc.deleteSessionRaw(sessionId) then tmux.killWindow.
    "opencode:delete-session": async ({ sessionId, sessionName, windowIndex }) => {
      await withoutHandoff(sessionId, async () => {
        await oc.deleteSessionRaw(sessionId);
        await tmux.killWindow({ sessionName, windowIndex }).catch(() => {});
      }, { window: { sessionName, windowIndex } });
      // BET-1454: snapshot, not a second shell-out (see fork-session above).
      await syncState.refreshNow();
      return syncState.snapshot().projects;
    },

    // BET-421: bare session lifecycle for the onboarding verifier. create
    // makes a fresh opencode session in `directory` (no tmux window, no
    // project) — mirrors the throwaway session generateSessionTitle uses.
    // deleteRaw drops it by id alone (no tmux window to kill). Together
    // they let the verifier probe the box and leave nothing behind.
    "opencode:create-ephemeral-session": async ({ directory, title }) => {
      try {
        const sess = await oc.createSession({ directory, title });
        return { ok: true, sessionId: sess.id };
      } catch (e) {
        return { ok: false, error: e?.message ? String(e.message) : String(e) };
      }
    },
    "opencode:delete-session-raw": async (sessionId) => {
      try {
        await withoutHandoff(sessionId, () => oc.deleteSessionRaw(sessionId));
        return { ok: true };
      } catch (e) {
        // a refusal is not "already gone": the session is still there
        if (e?.name === "HandoffError") return { ok: false, error: e.message };
        // Best-effort — a session that failed to create, or one already
        // reaped, must not fail the verify flow's cleanup.
        return { ok: true };
      }
    },

    // opencode:generate-title
    // Auto-rename: throwaway-session title generation. Mirror of desktop
    // IPC.opencodeGenerateTitle. Returns the RAW model reply (caller sanitizes).
    // The writer is the Summary model, else the conversation's own last-used
    // model; with neither the title is skipped ("") so the renderer retries on
    // the next turn — opencode is never left to pick a model.
    "opencode:generate-title": async ({ directory, instruction, sessionId }) => {
      const writer = await summaryModel?.resolveCheapWriter(sessionId);
      if (!writer) return "";
      return oc.generateSessionTitle({ directory, instruction, model: { providerID: writer.providerID, modelID: writer.modelID } });
    },

    // ---- the Summary model setting (cold-cache handoff spec, A2) ----
    "summary-model:status": () => requireSummaryModel().status(),
    "summary-model:search": (input) => requireSummaryModel().search({ query: input?.query }),
    "summary-model:set": (input) => requireSummaryModel().set(input ?? {}),

    // ---- subscription provider auth (BET-308 / BET-309) ----
    // Single discriminated channel: status / start / code / key / disconnect.
    //   "status"      → GET /provider + subscriptionStatuses()
    //   "start"       → GET /provider/auth + resolveAuthMethod + startProviderOauth
    //                   (returns api-key shape when nothing resolved — Kimi
    //                    path has no OAuth methods to resolve to)
    //   "code"        → POST /provider/{id}/oauth/callback
    //   "key"         → PUT /auth/{id} {type:"api", key} (Kimi)
    //   "disconnect"  → DELETE /auth/{id}
    // Policy lives in src/server/subscriptionProviders.mjs; this handler is
    // the wire. The `key` action carries an API-key secret renderer → box
    // and the server returns {ok} only — never the key itself, not in the
    // return value and not in any log line.
    "opencode:provider-auth": async (req) => {
      const action = req?.action;
      if (action === "status") {
        return { action: "status", providers: await readSubscriptionStatuses() };
      }
      if (action === "start") {
        return providerAuthStart(oc, String(req?.id ?? ""));
      }
      if (action === "code") {
        const id = String(req?.id ?? "");
        const methodIndex = Number(req?.methodIndex ?? -1);
        const code = String(req?.code ?? "");
        if (!Number.isInteger(methodIndex) || methodIndex < 0 || !code) {
          return { action: "code", ok: false, error: "bad_response" };
        }
        const r = await oc.completeProviderOauth(id, methodIndex, code);
        if (r?.ok) {
          notifyOauthLanded({ id, epoch: undefined });
          nudgeSummaryModel();
        }
        return { action: "code", ok: !!r?.ok, error: r?.ok ? undefined : r?.error };
      }
      if (action === "oauth-status") {
        const id = String(req?.id ?? "");
        const result = subscriptionProviders.classifyOauthCallback(
          _oauthCallbacks.get(id),
          Date.now(),
        );
        if (result.state !== "pending") {
          // An `expired` verdict is the one outcome nothing else reports:
          // the underlying wait is still running (opencode never gives up),
          // so neither settle branch fires and the only trace this attempt
          // ever existed is right here. Log it or it is invisible.
          if (result.state === "error") {
            console.warn(`[provider-auth] ${id}: oauth wait ended (${result.error})`);
          }
          _oauthCallbacks.delete(id);
        }
        return { action: "oauth-status", ...result };
      }
      // Abandoning the connect card (close / cancel / retry) must clear the
      // slot. Otherwise the dead wait stays the provider's tracked attempt
      // and the NEXT sign-in is judged against it — the previous behaviour,
      // where a stale entry made a fresh attempt look already-expired.
      if (action === "oauth-cancel") {
        const id = String(req?.id ?? "");
        const had = _oauthCallbacks.delete(id);
        if (had) console.log(`[provider-auth] ${id}: oauth wait abandoned by the client`);
        return { action: "oauth-cancel", ok: true };
      }
      if (action === "key") {
        const id = String(req?.id ?? "");
        const key = String(req?.key ?? "");
        if (!key) {
          return { action: "key", ok: false, error: "bad_response" };
        }
        // Kimi: ONE row, no region picker — the box finds the region that accepts the key.
        const r =
          id === KIMI_ROW_ID
            ? await connectKimiKey(key, {
                setKey: (providerID, k) => oc.setProviderApiKey(providerID, k),
                removeAuth: (providerID) => oc.removeProviderAuth(providerID),
                authedIds: () => oc.readAuthedProviderIds(),
                fetchImpl: kimiFetch,
              })
            : await oc.setProviderApiKey(id, key);
        if (r?.ok) nudgeSummaryModel();
        return { action: "key", ok: !!r?.ok, error: r?.ok ? undefined : r?.error };
      }
      if (action === "disconnect") {
        const id = String(req?.id ?? "");
        const r = id === KIMI_ROW_ID ? await disconnectKimi((providerID) => oc.removeProviderAuth(providerID)) : await oc.removeProviderAuth(id);
        if (!r?.ok) {
          return {
            action: "disconnect",
            ok: false,
            error: r?.error,
          };
        }
        // BET-1319: the DELETE removed the credential from opencode's auth
        // store, but opencode keeps the provider loaded in-process until a
        // restart — its models still appear in the picker. "Disconnected"
        // must not be reported while opencode still holds the credential, so
        // bounce opencode and fold the result into the response. This mirrors
        // the connect side (ConnectProvider restarts opencode and polls to
        // verify). The /rpc response still returns to the caller because
        // restartOpencode() restarts the opencode-serve unit, not manta-server.
        const restart = await restartOpencodeImpl();
        if (!restart?.ok) {
          return {
            action: "disconnect",
            ok: false,
            error: restart?.error,
          };
        }
        nudgeSummaryModel();
        return { action: "disconnect", ok: true };
      }
      // BET-354: Claude login status check. The renderer's connect card
      // polls this on its 1s tick while in the claude-login phase; the
      // server handles the file-stat + opencode-restart + connected-poll
      // logic and returns a structured progress object. The renderer
      // never restarts opencode itself for Claude — the issue's hard rule
      // ("call restartOpencode() unconditionally after the credentials file
      // appears") is enforced here.
      if (action === "claude-status") {
        const sessionKey = String(req?.sessionKey ?? "");
        const startedAt = Number(req?.startedAt ?? NaN);
        const entry = _claudeLoginSessions.get(sessionKey);
        if (!entry || !Number.isFinite(startedAt)) {
          return {
            action: "claude-status",
            ok: false,
            error: "unknown_session",
          };
        }
        const progress = await pollClaudeLogin({
          startedAt,
          // A SEAT sign-in (configDir set) reads progress from the seat's own
          // credentials file and never restarts opencode or rolls anything back.
          ...(entry?.configDir
            ? { credentialsPath: join(entry.configDir, ".credentials.json"), isolated: true }
            : {}),
          restartOpencode,
          getProviders: oc.getProviders,
          // BET-359: plumb the snapshot taken at startClaudeLogin into
          // the completion-side validator. null when the connect flow
          // started against a fresh box (nothing to back up) — pollClaudeLogin
          // routes that through `restoreFromBackup`'s no-backup branch,
          // which is a correct no-op rather than an error.
          backupPath: entry?.backupPath ?? null,
        });
        if (progress?.state === "completed" && progress.connected) nudgeSummaryModel();
        return { action: "claude-status", ok: true, progress };
      }
      // Unknown action — surface as a generic failure so the renderer's
      // typed result narrows correctly without throwing across the wire.
      return { action: "status", providers: [] };
    },

    // BET-354: explicitly cancel a Claude login session. The renderer calls
    // this when the user closes the connect card (×/Cancel) or retries after
    // a failure. The pty is killed and removed from the registry so a
    // subsequent start generates a fresh sessionKey.
    "claude:login-cancel": (sessionKey) => {
      const key = String(sessionKey ?? "");
      cancelClaudeLogin(key);
      return { ok: true };
    },
    // BET-421 §E: is the `claude` CLI installed on this box? The connect
    // card asks before sign-in so it can run the lazy installer when it
    // isn't. Pure probe over resolveClaudeBin — never spawns anything.
    "opencode:claude-cli-status": () => claudeCliStatus(),    // ---- scheduled prompts (manta-server owned; in-process on mobile) ----
    // Mirror of desktop IPC.scheduleList / scheduleDelete. The store + firing
    // loop live in src/server/schedule.mjs; these just read/mutate it. Delete
    // publishes schedule.updated so the ScheduledTasksCard refetches live.
    // preload: ipcRenderer.invoke(IPC.scheduleList, sessionId)  → args[0] = sessionId?
    // A session's list includes the jobs of its whole auto-handoff replacement chain:
    // the jobs keep the creating session's id and fire into the live successor.
    "schedule:list": (sessionId) =>
      scheduleListJobs(sessionId && handoff?.chainOf ? handoff.chainOf(sessionId) : sessionId || undefined),
    // preload: ipcRenderer.invoke(IPC.scheduleDelete, id)  → args[0] = id
    "schedule:delete": (id) =>
      scheduleDeleteJob(id, { publish: (evt) => bus.publish(evt) }),
    // BET-739: the usage escalation actions ("remind / keep going at reset")
    // create one-shot jobs from the renderer through this channel — same store,
    // same poller, same ⏰ card. Returns { ok, job?, error? }.
    "schedule:create": (input) =>
      scheduleCreateJob(input || {}, { publish: (evt) => bus.publish(evt) }),

    // ---- shared knowledge (src/server/knowledge/; spec docs/superpowers/specs/2026-11-16-shared-knowledge.md §11.6) ----
    ...buildKnowledgeChannels(knowledge),
    ...buildRequestHandlers(requests),
    // ---- the artifact record (work modes): what agents made for the person — Ready, the lists, seen, dismiss ----
    ...buildArtifactHandlers(artifactBook, { routineNames: routines ? (ids) => routines.routineNames(ids) : null, projectNames: artifactProjectNames, changes: artifactBook && requests?.store ? createPageChanges({ handle: requests.store.trackerHandle(), book: artifactBook, publish }) : null, pages: artifactBook && pageShare ? { share: pageShare, ...createPageFeedback({ book: artifactBook, delegate }) } : null }),
    // ---- the context text of a Needs-you entry (work modes): what the 60 s pass wrote, never a model call ----
    ...buildContextHandlers(contextText, { failures: failureContext }),
    // ---- the project feed (work modes): Earlier / Now / Next, the activity page, the task panel ----
    ...buildFeedHandlers(workFeed),
    // ---- a failed task's actions (work modes): Run again, Drop ----
    ...buildFailedActionHandlers(workActions),
    // ---- the project status reads (work modes): each project's status and counts, the Home read, and the per-project "last looked" mark ----
    ...buildWorkStatusHandlers(workStatus),

    // ---- topics (consolidated work, phase 3a): the project chat's topics, a message's membership, moving a message, what was seen ----
    ...buildTopicChannels(topics?.live ?? null),

    // ---- sorting of old conversations into topics (consolidated work, phase 2): the latest plan and its report. Nothing here changes anything. ----
    "topics:migration": async (input) => {
      if (!topics) throw Object.assign(new Error("Sorting isn't available on this box yet."), { rpcStatus: 503 });
      try {
        return topics.migration(input ?? {});
      } catch (e) {
        console.warn("[topics] couldn't read the sorting report:", e?.message ?? e);
        throw Object.assign(new Error("Couldn't read the sorting report"), { rpcStatus: 500 });
      }
    },

    // ---- the list of asks (side chats; src/server/asks/read.mjs, wire types src/shared/askTypes.ts) ----
    "asks:list": (input) => asksCall("Couldn't load the list. Try again", input?.project, (r, project) => r.list(project), { enabled: false }),
    "asks:find": (input) => asksCall("Couldn't find that line. Try again", input?.question || input?.sessionId, (r) => r.find(input), null),
    "asks:seen": (input) => asksCall("Couldn't mark that line as seen", input?.ask, (r, ask) => r.seen(ask)),

    // ---- research sources (research layer; src/server/researchSources.mjs): the box-wide list agents search ----
    "servers:list": () => (servers ? servers.list() : NO_SERVERS),
    "servers:addCommand": () => (servers ? servers.addCommand() : NO_SERVERS),
    "servers:remove": (input) => (servers ? servers.remove(input) : NO_SERVERS),
    "servers:setLimit": (input) => (servers ? servers.setLimit(input) : NO_SERVERS),
    "servers:time": () => (servers ? servers.time() : NO_SERVERS),
    "servers:timeSteps": (input) => (servers ? servers.timeSteps(input) : NO_SERVERS),
    // ---- the user's provider order for hidden work (spec no-auto-model §5) ----
    "providers:order-list": () => providerOrderCall("list", (p) => p.list()),
    "providers:order-save": (input) => providerOrderCall("save", (p) => p.save(input)),

    "research:sources-list": () => researchCall("list", (r) => r.list()),
    "research:sources-save": (input) => researchCall("save", (r) => r.save(input)),
    "research:sources-test": (input) => researchCall("test", (r) => r.test(input)),

    // ---- agents, Phase 1 (src/server/agents.mjs; wire types AgentInfo & co in src/shared/types.ts) ----
    "agents:list": () => agentsCall("list", (a) => a.list()),
    "agents:create": (input) => agentsCall("create", (a) => a.create(input)),
    "agents:dispatch": (input) =>
      agentsCall("dispatch", async (a) => {
        // the chat's own folder when the client did not send it
        const directory = input?.directory || (await sessionDirectoryOrUndefined(input?.sessionId)) || "";
        const { files, ...task } = input ?? {};
        if (files?.length) {
          task.attachedFiles = [];
          task.text = await keepNamedFiles(task.text, files, task.sessionId, task.attachedFiles);
        }
        return a.dispatch({ ...task, directory });
      }),
    "agents:open-chat": (input) => agentsCall("open-chat", (a) => a.openChat(input)),
    // Needs you: a question Manta holds opens the project's most recent chat with Manta (else a new one there)
    "agents:open-project-chat": (input) => agentsCall("open-project-chat", (a) => a.openProjectChat(input)),
    // Needs you: a question asked in a chat whose window was closed opens that very conversation in a window ({ sessionId } → { tmuxSession, windowIndex })
    "agents:open-session-chat": (input) => agentsCall("open-session-chat", (a) => a.openSessionChat(input)),
    // profile redesign: Settings saved through the change flow, Clear conversation, which session is whose (the Team rows)
    "agents:settings-set": (input) => agentsCall("settings-set", (a) => a.settingsSet(input)),
    "agents:clear-chat": (input) => agentsCall("clear-chat", (a) => a.clearChat(input)),
    "agents:chats": () => agentsCall("chats", (a) => a.chats()),
    // every conversation of every agent (the sidebar rows, the profile's Conversations tab, the Conversations page); `lines` adds each one's last line
    // delete a whole conversation (its live part and every earlier part of its handoff chain); a part that can't go is named in `failed`
    "agents:delete-conversation": (input) =>
      agentsCall("delete-conversation", async (a) => {
        try {
          return await a.deleteConversation(input);
        } finally {
          agentReads?.invalidate(); // the list read right after a delete must not show the conversation (a partial delete changed it too)
        }
      }),
    "agents:conversations": (input) => {
      const lines = input?.lines === true;
      return agentsCall("conversations", (a) => (agentReads ? agentReads.get(`agents:conversations:${lines}`, () => a.conversations({ lines })) : a.conversations({ lines })));
    },
    "agents:approved-models": () => agentsCall("approved-models", (a) => a.approvedModels()),
    // Phase 4 (Manta creates and edits agents): the card's lookup and its three buttons. A refusal is a sentence (AgentError).
    "agents:change-for": (input) => agentsCall("change-for", (a) => a.forCall(input)),
    // Phase 5A: the records an Architect job proposed — by the delegate job id shown on the result card
    "agents:changes-for-job": (input) => agentsCall("changes-for-job", (a) => a.changesForJob(input)),
    "agents:change-apply": (input) => agentsCall("change-apply", (a) => a.apply(changeIdOf(input))),
    "agents:change-discard": (input) => agentsCall("change-discard", (a) => a.discard(changeIdOf(input))),
    "agents:change-undo": (input) => agentsCall("change-undo", (a) => a.undo(changeIdOf(input))),
    // Agent screens (docs/superpowers/specs/2026-11-26-agents-screens.md §6.2). Every channel takes ONE object; a refusal is an
    // AgentError sentence (HTTP 400), anything unexpected a safe literal — all through agentsCall.
    "agents:questions": (input) => agentsCall("questions", (a) => a.questions(input)),
    "agents:question-get": (input) => agentsCall("question-get", (a) => a.questionRead(input)),
    "agents:question-answer": (input) => agentsCall("question-answer", (a) => a.questionAnswer(notFromClient(input))),
    "agents:question-dismiss": (input) => agentsCall("question-dismiss", (a) => a.questionDismiss(input)),
    "agents:needs-you": () => agentsCall("needs-you", (a) => (readNeedsYou ? readNeedsYou() : a.needsYou())),
    // Needs you: a tracker question answered, dismissed or read as an item, in place. A refusal is returned as { ok:false, code, error } (STALE, NOT_FOUND, INVALID, UNAVAILABLE)
    "agents:item-wait-answer": (input) => agentsCall("item-wait-answer", (a) => a.itemWaitAnswer(notFromClient(input))),
    "agents:item-wait-dismiss": (input) => agentsCall("item-wait-dismiss", (a) => a.itemWaitDismiss(input)),
    "agents:tracker-item": (input) => agentsCall("tracker-item", (a) => a.trackerItem(input)),
    // Fleet redesign (2026-11-28): the Fleet page's one read — running / paused-by-you tasks and today's ended ones
    "agents:tasks": () => agentsCall("tasks", (a) => (agentReads ? agentReads.get("agents:tasks", () => a.fleetTasks()) : a.fleetTasks())),
    // the Projects page's refresh icon: rewrite one project's summary now; resolves when the write has settled ({ok} or {ok:false, error})
    "agents:project-summary-refresh": (input) => agentsCall("project-summary-refresh", (a) => a.refreshProjectSummary(input)),
    // the Projects page tells the box a summary was on screen (or shown fresh after a refresh): {seen:[{slug, writtenAt, via}]} → {ok, recorded, ignored}
    "agents:project-summary-seen": (input) => agentsCall("project-summary-seen", (a) => a.reportProjectSummarySeen(input)),
    "agents:review-done": (input) => agentsCall("review-done", (a) => a.reviewDone(input && typeof input === "object" ? input.jobId : input)),
    "agents:fleet": () => agentsCall("fleet", (a) => a.fleet()),
    "agents:fleet-seen": () => agentsCall("fleet-seen", (a) => a.fleetSeen()),
    "agents:profile": (input) => agentsCall("profile", (a) => a.profile(slugOf(input))),
    "agents:history": (input) => agentsCall("history", (a) => a.history(slugOf(input))),
    "agents:change-restore": (input) => agentsCall("change-restore", (a) => a.restore(changeIdOf(input))),
    "agents:seat-add": (input) => agentsCall("seat-add", (a) => a.seatAdd(input)),
    "agents:seat-set": (input) => agentsCall("seat-set", (a) => a.seatSet(input)),
    "agents:seat-remove": (input) => agentsCall("seat-remove", (a) => a.seatRemove(input)),
    "agents:refresh-set": (input) => agentsCall("refresh-set", (a) => a.refreshSet(input)),
    "agents:task-research": (input) => agentsCall("task-research", (a) => a.taskResearch(input)),
    "agents:projects": () => agentsCall("projects", (a) => a.projects()),
    // Architect v2 Stage 1: a trial run of a drafted agent (cases and what they did) and one case's transcript, a window at a time
    "agents:trial": (input) => agentsCall("trial", (a) => a.trial(input)),
    "agents:trial-transcript": (input) => agentsCall("trial-transcript", (a) => a.trialTranscript(input)),
    // Architect v2 Stage 2: one file of a change record, before and after, from its snapshots (the card opens each skill file)
    "agents:change-file": (input) => agentsCall("change-file", (a) => a.changeFile(input)),
    // Architect v2 Stage 3: the Learned tab's Undo — one learned rule removed (its own change record); a refusal is a sentence
    "agents:learned-undo": (input) => agentsCall("learned-undo", (a) => a.learnedUndo(input)),
    // Phase 3: the existence of these channels is the renderer's capability check (an older box: "unknown rpc channel")
    "agents:autonomy-get": () => autonomyCall("get", async () => autonomySettingsOf(await local.readAgentAutonomyStrict())),
    "agents:autonomy-set": (input) =>
      autonomyCall("set", async () => {
        const block = validateAutonomyInput(input);
        const cfg = await local.configUpdate({ agentAutonomy: block });
        return autonomySettingsOf(cfg?.agentAutonomy);
      }),

    // ---- routines (manta-server owned; src/server/routines.mjs, spec §5.1) ----
    // Args/returns are the pinned wire contract in src/shared/routines.ts. A refusal is a
    // RoutineError: a human sentence carrying its HTTP status (rpcStatus), never a path/stack.
    "routines:summary": () => needRoutines().summary(),
    "routines:get": (id, opts) => needRoutines().get(id, opts ?? {}),
    "routines:create": (input) => needRoutines().create(input),
    "routines:update": (id, patch) => needRoutines().update(id, patch),
    "routines:delete": (id) => needRoutines().remove(id),
    // the optional second argument is the team check-up's one-off lookback (`{ windowDays }`, 7 to 35); nothing else of it is passed on
    "routines:run-now": (id, opts) => needRoutines().runNow(id, ...(opts?.windowDays === undefined ? [] : [{ windowDays: opts.windowDays }])),
    "routines:run-get": (runId) => needRoutines().runGet(runId),
    "routines:mark-read": (runIds) => needRoutines().markRead(runIds),
    "routines:memory-set": (id, text) => needRoutines().memorySet(id, text),
    // the composer under a report: the report and the person's words into the run's project chat, through the same path a typed message takes
    "routines:send-to-chat": (input) => needRoutines().sendToChat(input ?? {}, (prompt) => handlers["opencode:prompt"](prompt)),
    "routines:convert-preview": (followupId) => needRoutines().convertPreview(followupId),
    "routines:convert-commit": (followupId, input) => needRoutines().convertCommit(followupId, input),
    "routines:move-to-chat": (id, target) => needRoutines().moveToChat(id, target),
    "routines:move-to-routines": (id) => needRoutines().moveBack(id),

    // ---- background work budget (src/server/backgroundBudget.mjs; spec 2026-11-17) ----
    // The Settings → Models card and the Knowledge card read the same BudgetStatus. Settings are
    // written through `config:update` (`backgroundWork`). Unwired box → 503, never a TypeError.
    "background:status": () => {
      if (!backgroundBudget) throw Object.assign(new Error("Background work isn't available on this box yet."), { rpcStatus: 503 });
      return backgroundBudget.status();
    },

    // ---- subscription plan usage (manta-server owned; BET-737) ----
    // Read-only: returns the current UsageSnapshot[] cache maintained by the
    // usage poller started in src/server/index.mjs (startUsagePoller). The
    // poller also publishes `usage.updated` on the bus whenever the snapshot
    // set actually changes — this channel is for the initial paint / refetch.
    // preload: ipcRenderer.invoke(IPC.usageList)  → no args
    "usage:list": () => usageListSnapshots(),
    // Multi-account (spec §6): the per-seat snapshots behind the provider
    // aggregate above — one per signed-in seat, each carrying {accountId,
    // seatId, seatLabel, accountLabel}. `usage:list` keeps its array-of-
    // aggregates shape; this is the separate read for the seat detail.
    // Empty on a box without seats.
    "usage:list-seats": () => usageListSeatSnapshots(),
    // Seat placement (spec 2026-11-03 §5.6): the measured/default K per provider
    // and kind, with the spread and sample count the guards were judged on.
    "usage:calibration": () => usageCalibration?.snapshot() ?? { providers: {} },

    // ---- usage-stop record (manta-server owned; BET-1047 stage 1) ----
    // Durable box-side record of conversations stopped by a plan-usage limit.
    // The store + enrolment path live in src/server/stoppedStore.mjs +
    // usageStopEnroll.mjs; these channels read/mutate it. Mutations publish
    // `usage-stopped.updated` so the indicator + modal refetch without polling.
    // Mirrors the schedule:* pattern (same store shape, same bus event).
    // preload: ipcRenderer.invoke(IPC.usageStoppedList)  → no args
    "usage-stopped:list": () => usageStoppedList(),
    // Arm an entry for resume (keeps it listed, marks it armed).
    "usage-stopped:arm": (conversation) =>
      usageStoppedArm({ conversation }, { publish: (evt) => bus.publish(evt) }),
    // Disarm = modal uncheck = an explicit "no" → removes the row.
    "usage-stopped:disarm": (conversation) =>
      usageStoppedDisarm({ conversation }, { publish: (evt) => bus.publish(evt) }),
    // Stamp the list-level "last looked" timestamp (modal close).
    "usage-stopped:stamp-last-looked": () =>
      usageStoppedStampLastLooked({}, { publish: (evt) => bus.publish(evt) }),
    // Clear a row because the conversation ran successfully.
    "usage-stopped:mark-ran": (conversation) =>
      usageStoppedMarkRan({ conversation }, { publish: (evt) => bus.publish(evt) }),

    // ---- WS09: box-computed views (09-models-usage.md "Server-first") ----
    // The resume screen's view + apply (SF-M14/M15). Row markers / the
    // sidebar capsule keep reading usage-stopped:list (master D29).
    "usage-stopped:view": () => usageResumeView.view(),
    "usage-stopped:apply": (i) => usageResumeView.apply(i ?? {}),
    // Usage alerts (SF-M16/M17): the active set + the reminder. In-app only.
    "usage:alerts": () => getUsageAlerts()?.list() ?? { supported: true, bootId: null, revision: 0, alerts: [] },
    "usage:remind-at-reset": async (i) =>
      (await getUsageAlerts()?.remind(i ?? {}, { createJob: (input) => scheduleCreateJob(input, { publish }) })) ??
      { ok: false, code: "no-reset", message: "This window has no reset time." },
    // Models table / picker / writes (SF-M1/M2) and the identify + price flows
    // (SF-M9–M11, M13). Every write publishes `models.updated`.
    "models:table": () => modelsTable.table(),
    "models:picker": () => modelsTable.picker(),
    "models:set-default": (i) => modelsTable.setDefault(i ?? {}),
    "models:set-main": (i) => modelsTable.setMain(i ?? {}),
    "models:set-sub": (i) => modelsTable.setSub(i ?? {}),
    "models:retry-sub-sync": () => modelsTable.retrySubSync(),
    "models:opt-in": (i) => modelsTable.optIn(i ?? {}),
    "models:set-override": (i) => modelsTable.setOverride(i ?? {}),
    "models:unidentified": () => modelsUnidentified.list(),
    "models:declare": (i) => modelsUnidentified.declare(i ?? {}),
    "models:set-price": (i) => modelsPricing.setPrice(i ?? {}),

    // ---- per-session model prefs (manta-server owned; BET-1279) ----
    // Durable box-side record of per-conversation model selection (provider+
    // model, variant, fast flavour) + the recent-choices list, so the same
    // conversation opened on a second device has the same model. The store +
    // logic live in src/server/modelPrefs.mjs; these channels read/mutate it.
    // Mutations publish `model-prefs.updated` ({sessionId} hint) so clients
    // refetch without polling. seed is the one-shot non-destructive migration.
    // preload: ipcRenderer.invoke(IPC.modelPrefsGet)  → no args
    "model-prefs:get": () => modelPrefsGetStore(),
    // preload: ipcRenderer.invoke(IPC.modelPrefsSet, { sessionId?, selection?, recents? })
    "model-prefs:set": async (input) => {
      const out = await modelPrefsSetStore(input ?? {}, { publish: (evt) => bus.publish(evt) });
      // The session's selected model decides its context percentage (WS11 D2).
      contextModels?.invalidatePrefs();
      if (typeof input?.sessionId === "string") {
        const sid = input.sessionId;
        // A session the interpreter has not seen since boot has nothing to re-emit; measure it from the
        // persisted transcript (as `opencode:context` does) and publish the same frame, so a switch changes
        // both clients without waiting for the next turn.
        if (!streamInterp?.reemitContext(sid)) {
          try {
            const payload = await measureContext(sid);
            if (payload) bus.publish({ kind: "stream", sub: "context", sessionId: sid, payload });
          } catch {
            /* non-fatal: the next turn's frame carries it */
          }
        }
      }
      return out;
    },
    // preload: ipcRenderer.invoke(IPC.modelPrefsSeed, { sessions?, recents? })
    "model-prefs:seed": async (input) => {
      const out = await modelPrefsSeedStore(input ?? {}, { publish: (evt) => bus.publish(evt) });
      contextModels?.invalidatePrefs();
      streamInterp?.reemitAllContext();
      return out;
    },

    // ---- background jobs (manta-server owned; in-process on mobile) ----
    // Mirror of the /api/delegate REST surface for the renderer. Jobs are
    // CREATED by the AI tool, and — since BET-795 — by the work inbox's
    // "Delegate in background" row action, which routes through the SAME
    // engine (createDelegateEngine wired in src/server/index.mjs) as the
    // REST surface. Start goes through `startJob` exactly as the REST POST
    // does; an inbox delegation declares no tools, so no pre-flight approval
    // card is raised. list/stop/delete route to the engine too. Stop/delete
    // publish delegate.updated so a future UI card refetches live.
    // preload: ipcRenderer.invoke(IPC.delegateList, sessionId) → args[0] = sessionId?
    "delegate:list": async (sessionId) => {
      if (!delegate) return { jobs: [] };
      const list = await delegate.listJobs({ sessionID: sessionId || undefined });
      return delegateView ? delegateView.decorateList(list) : list;
    },
    // WS02 (SF-4): is this session a read-only background job, and the bar's
    // copy for it. `{readOnly:false}` for every ordinary session.
    "delegate:job-for-session": async (input) => {
      const sessionId = typeof input === "object" && input !== null ? input.sessionId : input;
      if (typeof sessionId !== "string" || !sessionId) throw new Error("sessionId is required");
      if (!delegateView) return { readOnly: false };
      return delegateView.jobForSession(sessionId);
    },
    // preload: ipcRenderer.invoke(IPC.delegateStop, id) → args[0] = id
    "delegate:stop": (id) => (delegate ? delegate.stopJob(id) : { ok: false, error: "no engine" }),
    // A task the user paused starts again (same worktree and branch). A full box refuses with the cap sentence; the task stays paused.
    "delegate:resume": (id) => (delegate ? delegate.resumeJob(id) : { ok: false, error: "no engine" }),
    // P6: where a job's chat window is (re-created, stamped with the child
    // session id, when it was closed) → { ok, tmuxSession, windowIndex } | { ok:false, error }.
    // Opening a specialist task's session also counts as looking at it: the agents engine drops it from Needs you.
    "delegate:open-session": async (input) => {
      if (!delegate) return { ok: false, error: "no engine" };
      const res = await delegate.openSession(input?.jobId);
      if (res?.ok && agents?.openedTask) {
        try {
          await agents.openedTask(input?.jobId);
        } catch (e) {
          console.warn(`[rpc] couldn't record an opened task: ${e?.message ?? e}`);
        }
      }
      return res;
    },
    // preload: ipcRenderer.invoke(IPC.delegateDelete, id) → args[0] = id
    "delegate:delete": (id) => (delegate ? delegate.deleteJob(id) : { ok: false, error: "no engine" }),
    // preload: ipcRenderer.invoke(IPC.delegateStart, input) → args[0] = { prompt, sessionID, directory, model? }
    // BET-795 inbox "Delegate in background": starts a background job through
    // the existing delegate engine (own worktree + branch + rail row) instead
    // of a foreground session. Same engine, same store, same completion path.
    "delegate:start": async (input) => {
      const i = typeof input === "object" && input !== null ? input : {};
      if (!delegate) return { ok: false, error: "no engine" };
      // none picked (the Inbox row, older clients): the chat's own model, held to the chat ticks
      const chatModel = i.model ? undefined : (await sessionModels.resolve(liveSessionOf(i.sessionID)))?.model;
      const startArgs = {
        prompt: i.prompt,
        model: i.model ?? chatModel,
        ...(chatModel ? { chatModel: true } : {}),
        parentSessionID: i.sessionID,
        parentDirectory: i.directory,
      };
      if (i.subagent_type) startArgs.subagent_type = i.subagent_type;
      return delegate.startJob(startArgs);
    },

    // ---- session progress (manta-server owned; BET-790) ----
    // Read-only: the durable progress record for a session (written by the AI's
    // progress_report tool → POST /api/progress). The renderer's job card also
    // gets it on the delegate job object; this channel is the general read.
    // preload: ipcRenderer.invoke(IPC.progressGet, sessionId) → args[0] = sessionId
    "progress:get": (sessionID) =>
      progress ? progress.getRecord(sessionID || undefined) : null,

    // ---- background job pre-flight approvals (BET-418 §A) ----
    // The renderer polls pending-approvals for the viewed parent session and
    // shows ONE approval card (Start / Edit access / Not now) before the job
    // is created. approve carries optional edited tools; decline cancels.
    "delegate:pending-approvals": (sessionId) =>
      delegate ? delegate.listPendingApprovals(sessionId || undefined) : [],
    "delegate:approve": (input) => {
      const err = delegateView ? delegateView.validateApprovalTools(input?.tools) : null;
      if (err) return { ok: false, error: err };
      return delegate ? { ok: delegate.approve(input?.id, input?.tools) } : { ok: false };
    },
    "delegate:decline": (id) =>
      delegate ? { ok: delegate.decline(id) } : { ok: false },

    // ---- secrets (manta-server owned; in-process on mobile) ----
    // Mirror of desktop IPC.secretsList / secretsSet / secretsDelete. The store
    // lives in src/server/secrets.mjs; the UI never sees secret VALUES — list
    // returns metadata only. Mutations publish secrets.updated so the
    // SecretsCard refetches live. There is no `provide` channel here: providing
    // a secret to an agent is the opencode-tool path (POST /api/secrets/provide),
    // never a UI action.
    // preload: ipcRenderer.invoke(IPC.secretsList, sessionId, all) → args = [sessionId?, all?]
    "secrets:list": (sessionId, all) => secretAccess.list({ sessionID: sessionId || undefined, all: !!all }),
    // preload: ipcRenderer.invoke(IPC.secretsSet, input) → args[0] = {key,value,scope,sessionID,project,hint}
    "secrets:set": (input) => secretAccess.set(input),
    // preload: ipcRenderer.invoke(IPC.secretsUpdate, id, patch) → args = [id, {key?,value?,hint?}]
    "secrets:update": (id, patch) =>
      secretsUpdateStore(id, patch, { publish: (evt) => bus.publish(evt) }),
    // preload: ipcRenderer.invoke(IPC.secretsSessionInfo, ids) → args[0] = string[]
    "secrets:session-info": (ids) => secretsSessionInfoStore(ids, (id) => oc.readSession(id)),
    // preload: ipcRenderer.invoke(IPC.secretsDelete, id) → args[0] = id
    "secrets:delete": (id) =>
      secretsDeleteStore(id, { publish: (evt) => bus.publish(evt) }),

    // ---- inbound webhooks (manta-server owned; in-process on mobile) ----
    // Mirror of desktop IPC.webhookList / webhookDelete. The registry + public
    // delivery route live in src/server/webhooks.mjs; these just read/mutate it.
    // list returns metadata only (no signing secret); creation is the AI's job
    // via the global `webhook` opencode tool. Delete publishes webhook.updated.
    // preload: ipcRenderer.invoke(IPC.webhookList, sessionId) → args[0] = sessionId?
    "webhook:list": (sessionId) => webhookListHooks(sessionId || undefined),
    // preload: ipcRenderer.invoke(IPC.webhookDelete, id) → args[0] = id
    "webhook:delete": (id) =>
      webhookDeleteHook(id, { publish: (evt) => bus.publish(evt) }),

    // ---- published serve-page registry (manta-server owned; read-only) ----
    // The box already records every page `serve_page` publishes (tagged with
    // the opencode session that created it); this exposes that registry so the
    // artifacts panel can render it. No write counterpart — pages are
    // published/stopped by the AI's global `serve_page`/`stop_page` opencode
    // tools (POST /api/serve-page), not by a UI channel. `publicBaseUrl`
    // reads ~/.manta/auth.json fresh per call, so the list's `url` fields stay
    // correct even if the box's gateway host was provisioned after boot.
    "serve-page:list": async () => servePageListStore({ baseUrl: publicBaseUrl() }),

    // Read-only live listing of the box's outbox (~/.manta-outbox) scoped to
    // the given opencode session, so the artifacts panel's Files tab shows
    // only the active conversation's agent-pushed files alongside user
    // uploads. No write counterpart here — files land via the `send_file` tool
    // (POST /api/outbox/push — see index.mjs). Non-destructive: entries expire
    // via the box's TTL sweep, not on download.
    "outbox:list": async (sessionId) => {
      const list = await listOutbox();
      const sid = typeof sessionId === "string" && sessionId ? sessionId : null;
      return sid ? list.filter((r) => r.sessionID === sid) : list;
    },

    // The conversation's artifacts, derived on the box (src/server/artifacts.mjs) —
    // links, files, images, hosted pages, agent-sent files, plans, expiry, counts.
    // `project` is additive: the project the conversation belongs to, or null (Manta's own, a chat of no project) — the panel lists a project's sent files and pages itself only when there is none.
    "artifacts:list": async (opts) => {
      const result = await artifacts.list(opts?.sessionId);
      if (!projectOfSession) return result;
      let project = null;
      try {
        project = (await projectOfSession(opts.sessionId)) ?? null;
      } catch (e) {
        console.warn("[artifacts] couldn't place the conversation in a project:", e?.message ?? e);
        return result; // not knowing is not "none": the panel then lists what an older box's answer lists
      }
      return { ...result, project };
    },

    // ---- APNs native-push registration (BET-181) ----
    // iOS Capacitor app registers its APNs device token via the renderer-side
    // 6-site wiring (window.api.pushRegisterApns(token)). Same single
    // source-of-truth as the bare /push/register-apns HTTP route — both call
    // push.addApnsToken so the device-token registry doesn't diverge by
    // transport. De-dupe is handled inside addApnsToken (upsert on token).
    // preload: ipcRenderer.invoke(IPC.pushRegisterApns, token) → args[0] = token
    "push:register-apns": (token) => push.addApnsToken(token),

    // ---- the iPhone's lock screen card (iPhone app spec C5) ----
    "push:register-activity": (input) => onCards((cards) => cards.register(input)),
    "push:end-activity": (input) => onCards((cards) => cards.end(input)),

    // ---- auth pairing code mint (BET-161) ----
    // Mint a one-time mobile pairing code. Runs in-process on the box, so it
    // satisfies the loopback-only minting invariant that the POST /auth/pair
    // HTTP endpoint enforces (a remote httpApi caller can't hit that endpoint
    // — it 403s non-loopback). authEngine.pair() returns snake_case;
    // translate to the camelCase AuthPairResult the renderer expects.
    "auth:pair": async () => {
      try {
        const r = await authPair();
        return {
          ok: true,
          pairingCode: r.pairing_code,
          boxId: r.box_id,
          expiresAt: r.expiresAt,
        };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    },

    // ---- server version (BET-180, BET-225 stage 2, BET-428) ----
    // Returns the cached package.json version (read once at startup, same
    // value the GET /api/version REST route returns). The renderer hits this
    // channel via window.api.getServerVersion() so it doesn't have to do an
    // HTTP round-trip just to render "Server vX.Y.Z" under the URL field in
    // MobileSettings. Also includes `minClient` so the version-skew guard
    // (BET-225 stage 3, renderer side) can compute `isClientTooOld` from a
    // single response — no second poll, no parallel endpoint. BET-428 added
    // `opencodeVersion` (the pinned OpenCode version this release ships)
    // so Settings → About renders it in the same trip — no new IPC channel.
    // The JSON-RPC envelope wraps the body as
    // { result: { version, minClient, opencodeVersion } }.
    "server:version": () => ({ version: serverVersion, minClient: MIN_CLIENT, opencodeVersion, capabilities: [...BOX_CAPABILITIES] }),

    // The server's newest release notes (CHANGELOG.md) plus its own id, which the
    // desktop uses to remember what it has already shown. Never throws: a missing
    // or broken file is `unavailable`, an absent identity is `serverId: null`.
    "server:changelog": async () => {
      let serverId = null;
      try {
        serverId = loadBoxAuth()?.box_id ?? null;
      } catch (e) {
        console.warn(`[changelog] could not read the server id: ${String(e?.message ?? e)}`);
      }
      const { entries, unavailable } = await loadChangelogImpl();
      return unavailable ? { serverId, entries: [], unavailable: true } : { serverId, entries };
    },

    // ---- plugins (BET-189 / BET-190) ----
    // Read the current plugin registry the Mac executor has published.
    // Mirrors the GET /api/plugins/registry REST route — both call the
    // same plugins.getRegistry() so the in-memory registry stays single-
    // source-of-truth regardless of transport. Settings → Plugins tab
    // polls every 10s while open.
    "plugins:registry": () => pluginsGetRegistry(),

    // ---- pty channels (4 channels) ----
    //
    // BET-138: the pty is a shell-in-cwd (or AI CLI TUI launch), not a tmux
    // attach — keyed by sessionKey (`${opencodeSessionId}:${modeId}`), not
    // projectName. See src/server/pty.mjs.
    //
    // BET-346: SpawnOptions now also accepts `tmuxTarget?: string`. When
    // set, the server spawns `tmux attach-session -t <target>` instead,
    // letting Manta open a pre-existing tmux window (one it did not create).
    // `tmuxTarget` wins over `launcher`; nothing sets it yet (renderer
    // follow-up is a separate issue).
    //
    // IPC.ptySpawn   = "pty:spawn"   preload: ipcRenderer.invoke(IPC.ptySpawn, opts)
    //   → args[0] = SpawnOptions { sessionKey, cwd, cols, rows, launcher?, tmuxTarget? }
    //   Side-effect: data/exit events flow to bus as { kind:"pty", payload: PtyEvent }
    //   where PtyEvent = { kind:"data"|"exit", sessionKey, data? / code? }
    //   (matches src/shared/types.ts PtyEvent)
    "pty:spawn": async (opts) => {
      // `extraEnv` is SERVER-owned: whatever the caller sent is dropped, and the
      // only value ever set comes from a registered multi-account seat sign-in
      // (CLAUDE_CONFIG_DIR → that seat's own directory), for its own launcher.
      const { extraEnv: _clientEnv, ...safe } = opts ?? {};
      const login = safe.launcher?.id === "claude-auth-login" ? _claudeLoginSessions.get(safe.sessionKey) : null;
      // Never run an UNREGISTERED Claude sign-in: with no record the login would
      // fall back to the box's live credentials and silently replace them
      // (seen live: a seat sign-in whose record had been dropped overwrote the
      // main login). Every legitimate sign-in registers first.
      if (safe.launcher?.id === "claude-auth-login" && !login) {
        throw new Error("This sign-in has expired. Close it and start again.");
      }
      // WS11 D3 (X1): a launcher sent without `flags` runs with the box's saved options.
      const launcher = await resolveLauncherForSpawn(safe.launcher, { configGet: () => local.configGet() });
      const spawnOpts = {
        ...safe,
        ...(launcher ? { launcher } : {}),
        ...(login?.configDir ? { extraEnv: { CLAUDE_CONFIG_DIR: login.configDir } } : {}),
      };
      return pty.spawn(spawnOpts, (e) => bus.publish({ kind: "pty", payload: e }));
    },

    // IPC.ptyWrite   = "pty:write"   preload: ipcRenderer.invoke(IPC.ptyWrite, sessionKey, data)
    //   → args[0] = sessionKey, args[1] = data
    "pty:write": (sessionKey, data) => pty.write(sessionKey, data),

    // IPC.ptyResize  = "pty:resize"  preload: ipcRenderer.invoke(IPC.ptyResize, sessionKey, cols, rows)
    //   → args[0] = sessionKey, args[1] = cols, args[2] = rows
    "pty:resize": (sessionKey, cols, rows) => pty.resize(sessionKey, cols, rows),

    // IPC.ptyKill    = "pty:kill"    preload: ipcRenderer.invoke(IPC.ptyKill, sessionKey)
    //   → args[0] = sessionKey
    "pty:kill": (sessionKey) => pty.kill(sessionKey),

    // ---- launcher availability (BET-138 refinement, BET-310) ----
    // IPC.launchersList = "launchers:list" — which AI CLI TUIs (see
    // src/server/launcherRegistry.mjs) are available on this box right now:
    // binary on PATH. Cheap; the renderer fetches on active-session change,
    // no polling.
    "launchers:list": async () => {
      // An unreadable config must not hide every launcher: fall back to the registry defaults.
      let config = null;
      try {
        config = await local.configGet();
      } catch {
        config = null;
      }
      return launchersView(await launchers.listAvailableLaunchers(), config);
    },
    // WS11 D3 (X1): flip ONE launch option; returns the updated launcher row.
    "launchers:set-flag": (input) =>
      setLauncherFlag({
        id: input?.id,
        key: input?.key,
        value: input?.value,
      }),
  };
  return handlers;
}

// POST /rpc/<channel>  body: {"args":[...]}  ->  {"result":...} | {"error":"..."}
/** Below this, gzip costs more (CPU + header bytes) than it saves. */
export const GZIP_MIN_BYTES = 1024;

/** Does this request's Accept-Encoding allow a gzipped response? */
export function acceptsGzip(header) {
  return typeof header === "string" && /(^|[,\s])gzip\b/i.test(header);
}

// `compress` is a test seam.
export async function handleRpcRequest(handlers, channel, req, res, { compress = gzip } = {}) {
  let body = "";
  let responded = false;
  let recordLatency = () => {}; // set once the handler starts

  // A transcript is highly repetitive JSON and compresses ~8-10×. It was going
  // over the wire raw, which on a phone off Wi-Fi is most of the wait to open
  // a session. Only the /rpc path is compressed — never /events (SSE must not
  // be buffered) and never /pty.
  // Compression runs on zlib's own threads, at its fastest level: the main thread only serialises.
  async function sendJson(status, payload) {
    if (responded) return;
    responded = true;
    const json = JSON.stringify(payload);
    const headers = {
      "content-type": "application/json",
      "access-control-allow-origin": "*",
    };
    const raw = Buffer.from(json, "utf8");
    if (raw.length >= GZIP_MIN_BYTES && acceptsGzip(req.headers?.["accept-encoding"])) {
      let gz;
      try {
        gz = await promisify(compress)(raw, { level: 1 });
      } catch (e) {
        gz = null; // never fail a response over compression: it goes out plain
        console.warn(`[rpc] ${channel}: couldn't compress the response: ${e?.message ?? e}`);
      }
      if (res.destroyed) return; // the client left while it was being compressed
      if (gz) {
        recordLatency();
        headers["content-encoding"] = "gzip";
        headers["vary"] = "accept-encoding";
        res.writeHead(status, headers);
        res.end(gz);
        return;
      }
    }
    recordLatency();
    res.writeHead(status, headers);
    res.end(raw);
  }

  req.on("error", (err) => {
    sendJson(400, channel.startsWith("requests:") ? { v: 1, ok: false, code: "invalid_input", error: "Invalid request input", retryable: false } : { error: String(err) });
  });

  req.on("data", (c) => (body += c));

  req.on("end", async () => {
    // handler entry -> response, per channel (`[latency] rpc` line, latencyStats.mjs). Only a channel the server has a handler for is a name:
    // the rest is one "(unknown)" entry, so a client cannot mint names. Nothing of the body is recorded.
    const t0 = performance.now();
    let recorded = false;
    recordLatency = () => {
      if (recorded) return;
      recorded = true;
      latency.observe("rpc", Object.hasOwn(handlers, channel) ? channel : "(unknown)", performance.now() - t0);
    };
    try {
      const { args = [] } = body ? JSON.parse(body) : {};
      const result = await dispatch(handlers, channel, args);
      await sendJson(200, { result: result ?? null });
    } catch (e) {
      if (channel.startsWith("requests:")) {
        if (e instanceof SyntaxError) {
          await sendJson(400, { v: 1, ok: false, code: "invalid_input", error: "Invalid request input", retryable: false });
        } else if (e instanceof RequestError) {
          await sendJson(e.status, { v: 1, ok: false, code: e.code, error: e.message, retryable: e.status >= 500 });
        } else {
          responded = true;
          respondSafe500(res, channel, "Couldn't load requests. Try again", e, { v: 1, ok: false, code: "tracking_unavailable", retryable: true });
        }
        return;
      }
      // A handler may refuse with a specific HTTP status (WS02: read_only_job → 409).
      // The body's `error` is the human sentence, so an older client shows it as-is.
      if (typeof e?.rpcStatus === "number") {
        await sendJson(e.rpcStatus, { error: String(e.message), ...(e.code ? { code: e.code } : {}) });
        return;
      }
      // Auto-handoff errors carry a stable code (§15: "the same {error, message} codes").
      const status = typeof e?.code === "string" ? HANDOFF_ERROR_STATUS[e.code] : undefined;
      if (e?.name === "HandoffError" && status) {
        await sendJson(status, { error: e.code, message: e.message, ...(e.handoff ? { handoff: e.handoff } : {}) });
        return;
      }
      await sendJson(500, { error: String(e?.message ?? e) });
    } finally {
      recordLatency();
    }
  });
}
