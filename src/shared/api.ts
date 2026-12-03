import type { FsResolveInput, FsResolveResult, FsListInput, FsListResult, FsGitStatusResult } from "./fsTypes.js";
import type { ArtifactsListResult } from "./artifactsTypes.js";
import type { RequestCapabilities, RequestFailure, RequestRead, RequestDetailRead, RequestRef, RequestPage, RequestAnswer, RequestEvidenceItem, RequestEnrollmentInput, RequestEnrollmentReply, RequestListInput, RequestConversationInput, RequestPageInput } from "./requests.js";
import type {
  FollowupRow,
  Routine,
  RoutineDetail,
  RoutineInput,
  RoutineMoveTarget,
  RoutineRun,
  RoutinesSummary,
  RoutinesUpdatedPayload,
} from "./routines.js";
import type {
  AccountsRowStates,
  SessionClosePreview,
  SessionMaterializeResult,
  SessionCloseResult,
  WindowStatusPayload,
  SessionNameProposal,
  StreamCachePayload,
  StreamContextPayload,
  AgentFileReady,
  ModelsTableResult,
  ModelsWriteReply,
  ModelsPickerResult,
  UnidentifiedList,
  ModelsDeclareInput,
  ModelsDeclareReply,
  ModelsSetPriceInput,
  ModelsSetPriceReply,
  UsageResumeView,
  UsageResumeApplyInput,
  UsageResumeApplyReply,
  UsageAlertsList,
  UsageAlertFrame,
  UsageRemindReply,
  AppConfig,
  AuthClaimInput,
  AuthPairResult,
  DelegateJob,
  AgentAutonomy,
  AutonomySettings,
  DelegateApproval,
  DelegateJobForSession,
  AgentConversation,
  AgentInfo,
  AgentCreateInput,
  AgentChange,
  AgentSettingsField,
  AgentChangeEvent,
  AgentFleet,
  FleetTasks,
  ProjectSummaryRefreshResult,
  AgentProfile,
  AgentTrial,
  AgentSeat,
  NeedsYou,
  TaskQuestion,
  TaskQuestionEvent,
  AgentSuggestion,
  AgentSuggestionAction,
  AgentSuggestionActResult,
  AgentSuggestionEvent,
  ResearchSourceInput,
  ResearchSourcesList,
  ResearchSourcesSaveResult,
  ResearchSourcesTestResult,
  AgentDispatchInput,
  DelegateApprovalTool,
  DesktopNotifyPayload,
  OpencodeAgent,
  OpencodeCommand,
  OpencodeDelivery,
  OpencodeInboxCancelResult,
  OpencodeInboxSetDeliveryResult,
  OpencodeInboxSnapshot,
  OpencodeEvent,
  OpencodeMessage,
  OpencodeReference,
  OpencodeReferenceUpsert,
  StreamEnvelope,
  RunningSetPayload,
  OpencodeModel,
  OpencodeProviderAuthRequest,
  OpencodeProviderAuthResult,
  OpencodeSessionListItem,
  PermissionRequest,
  QuestionRequest,
  Project,
  TmuxCreateResult,
  ScheduledJob,
  UsageSnapshot,
  ProviderView,
  ProviderViewResult,
  AddSeatResult,
  SeatStatusResult,
  ResignSeatResult,
  ResignStatusResult,
  SessionSeat,
  SeatProviderId,
  AccountsUpdatedPayload,
  AccountsMovedPayload,
  StoppedListResult,
  ModelPrefsState,
  ModelPrefsSetInput,
  ModelPrefsSeedInput,
  ProgressRecord,
  SecretMeta,
  SecretInput,
  SecretPatch,
  SecretSessionInfo,
  ServerUpdateAvailablePayload,
  ServerUpdateCheck,
  DesktopUpdateCheck,
  ServedPageMeta,
  OutboxFile,
  WebhookMeta,
  SpawnOptions,
  PtyEvent,
  AvailableLauncher,
  TmuxConfigStatus,
  VoiceTranscribeInput,
  VoiceTranscribeResult,
  VoiceNoteRecord,
  VoiceUploadNoteInput,
  VoiceUploadNoteResult,
  VoiceRetryResult,
  WindowStatus,
  DirListing,
  WorktreeInfo,
  ForgeProbeResult,
  ForgeStatusResult,
  ForgePullRequestResult,
  ForgeRefTarget,
  ForgeDiffResult,
  ForgeDisconnectResult,
  ForgeRuleRow,
  ForgeInboxResult,
  DelegateStartInput,
  DelegateStartResult,
  ForgeShipInput,
  ForgeShipResult,
  ForgeShipPreviewInput,
  ForgeShipPreviewResult,
  ForgeMergeInput,
  ForgeMergeResult,
  ForgeDraftGetResult,
  ForgeDraftCommentInput,
  ForgeDraftCommentResult,
  ForgeDraftSubmitInput,
  ForgeDraftSubmitResult,
  ForgeThreadReplyInput,
  ForgeThreadReplyResult,
  ForgeDeviceStartResult,
  ForgeDevicePollResult,
  ForgeRepoListResult,
  ForgeCloneStatus,
  ProviderEndpoint,
  DiscoverResult,
  ProviderInput,
  SubagentDef,
  SubagentInput,
  PluginRegistryRow,
  TranscriptHit,
  TranscriptHitGroup,
  LedgerSummary,
  OptimizerSummary,
  OptimizerRange,
  OptimizerSeries,
  AppControlPayload,
  MediaEventPayload,
  WidgetEventPayload,
} from "./types.js";
import type { ClaimOutcome } from "./claim.mjs";

// ---------------------------------------------------------------------------
// Box upgrade gate (OpenCode V2 cutover, slice C4 — contract K3).
//
// Served by the box (`GET /api/upgrade`, published as `{kind:"upgrade"}` on
// /events) while it migrates onto OpenCode V2. The desktop's blocking upgrade
// screen and the iOS read-only screen both render exactly this shape.
// ---------------------------------------------------------------------------
export type UpgradeState = "idle" | "running" | "failed" | "completed" | "rolled_back";
export type UpgradeStepId = "preflight" | "stop" | "copy" | "migrate" | "verify" | "cutover";
export type UpgradeStepStatus = "pending" | "running" | "done" | "failed";
export type UpgradeStep = {
  id: UpgradeStepId;
  label: string;
  status: UpgradeStepStatus;
  /** Present while the step reports measurable progress; absent → indeterminate. */
  progress: { label?: string; numerator?: number; denominator?: number } | null;
  error?: string;
};
export type UpgradeStatus = {
  state: UpgradeState;
  steps: UpgradeStep[];
  /** 0..1 */
  overall: number;
  etaSeconds: number | null;
  error: {
    step: UpgradeStepId;
    message: string;
    retryable: boolean;
    /** Disk-space failures only: bytes the upgrade needs / the box has free. */
    needBytes?: number;
    haveBytes?: number;
  } | null;
  /** The gate's wording, computed by the box (WS11 D3 / X5). Absent on an older box. */
  view?: UpgradeView;
};
export type UpgradeView =
  | { kind: "idle" | "completed" }
  | { kind: "running"; currentStepId: UpgradeStepId | null; currentFraction: number | null; etaText: string | null; details: string }
  | {
      kind: "failed";
      currentStepId: UpgradeStepId | null;
      failedStep: UpgradeStepId;
      message: string;
      disk: string | null;
      diskSentence: string | null;
      retryLabel: "Retry" | "Check again";
      canRetry: boolean;
      retryDisabledReason: string | null;
      canRollback: boolean;
      details: string;
    }
  | { kind: "rolled_back"; details: string };
/** `POST /api/upgrade/retry` and `/rollback` outcome. */
export type UpgradeActionResult = { ok: true } | { ok: false; error: string };

// "What's new" (RPC `server:changelog`). One entry per released version of the
// server's CHANGELOG.md; the server owns parsing and validation.
export type ChangelogHighlight = {
  title: string;
  text: string;
  /** One of WHATS_NEW_ICONS (src/shared/whatsNewAllowlist.mjs). */
  icon: string;
  /** `"routines"` or `"settings:<section>"` when valid on the server, else null. */
  action: string | null;
};
export type ChangelogEntry = {
  version: string;
  date: string | null;
  /** Lowercase, normalised: "server" | "desktop" | "ios" | "website" | "gateway". */
  components: string[];
  /** sha256 hex of the entry's raw section text. */
  fingerprint: string;
  headline: string | null;
  highlights: ChangelogHighlight[];
  markdown: string;
};
export type ServerChangelog = {
  /** The server's id; null when it has none (nothing to key acknowledgements on). */
  serverId: string | null;
  /** Newest first, at most 10. */
  entries: ChangelogEntry[];
  /** The server's CHANGELOG.md was missing or unreadable (entries is then empty). */
  unavailable?: true;
};

// Reclaim disk space after a copy-mode migration (cleanup spec K7). `GET /api/upgrade/reclaim`
// says whether the old V1 history can be deleted and how much that frees; `POST` deletes it.
export type ReclaimState = "none" | "running" | "failed" | "done";
export type ReclaimStatus = {
  available: boolean;
  /** A plain sentence when not available, else null. */
  reason: string | null;
  mode: "copy" | "in-place" | null;
  /** Bytes the delete frees; null when unknown / not applicable. */
  bytes: number | null;
  state: ReclaimState;
};
export type ReclaimResult = { ok: true; freedBytes: number } | { ok: false; error: string };

type PromptModel = { providerID: string; modelID: string; variant?: string };
// BET-1244: the generic, read-only routing decision (`routing:choose`) — the
// routing decision carries no `incumbent` but adds
// `alternatives` (the next-best candidates a surface can offer). `model` stays
// null on routing-off / no-survivors / failure; `changed` is false whenever no
// substitution is offered. Never throws: on an internal failure the server
// returns the incumbent unchanged with reason "routing unavailable".
type RoutingChooseDecision = {
  // BET-1535 (S3): the discriminated verdict. "selected" — a healthy model
  // qualified. "no-healthy-endpoint" — routing was active, nothing healthy
  // survived, and the incumbent fallback is itself health-excluded (I1) or
  // health is why nothing survived (I2): `model` is null, `excluded` names the
  // dead endpoints, and the caller must NOT fall through to the provider
  // default. "unrouted" — off-path / routing inactive / ordinary no-candidate
  // fallback (the incumbent rides in `model`, as always).
  kind?: "selected" | "no-healthy-endpoint" | "unrouted";
  // no-healthy-endpoint only: the endpoint keys ("providerID/modelID") the
  // router knows are excluded.
  excluded?: string[];
  // WS11 D4 (K3): the banner copy for a no-healthy-endpoint verdict, worded by
  // the box from the router's structured per-key states. Absent on an older box.
  copy?: string;
  // BET-1537 (W9): WHY each excluded key is excluded — the raw endpoint
  // register state and provider facade state per key (structured; the
  // renderer's shared endpoint/provider labels do the words). A key missing
  // here, or with both states null, is still named in `excluded` without a
  // reason.
  excludedWhy?: Record<string, { endpoint: string | null; provider: string | null }>;
  model: PromptModel | null;
  reason: string;
  alternatives: PromptModel[];
  changed: boolean;
  // BET-1270 6e: the box's facts about the incumbent the caller sent, returned
  // on the SAME round trip so the renderer holds no health/eligibility state of
  // its own. `incumbentHealthy` is false when the incumbent's provider is
  // excluded or failing; `incumbentStillEligible` is the router's completeness
  // gate (autoEligibility).
  incumbentHealthy: boolean;
  incumbentStillEligible: boolean;
  // Optimizer P2.3 (BET-1345): the server-priced numbers for the rewarm
  // hysteresis. `savingsPerTurn` is the winner's assessed $ saving over the
  // incumbent (null when the incumbent didn't survive routing — the switch was
  // forced anyway); `rewarmCost` is the $ to re-warm the winner's cache prefix
  // (null when the write rate is unknown). `trace.target.eco` drives the
  // Auto-row "Eco" label.
  savingsPerTurn: number | null;
  rewarmCost: number | null;
  trace: { target?: { eco?: number } } | null;
};
// BET-1249: a provider-agnostic catalogue entry as served by
// `opencode:model-catalog` (models.dev view). Consumed by the renderer's
// "Models we couldn't identify" block for identity + typeahead.
export type ModelCatalogEntry = {
  id?: string;
  name?: string;
  family?: string;
  description?: string;
  reasoning?: boolean;
  tool_call?: boolean;
  limit?: { context?: number; output?: number };
};
type PromptAttachment = { remotePath: string; mime: string; filename?: string };
type PromptAgentMention = {
  name: string;
  source: { value: string; start: number; end: number };
};

// BET-675/678: the sync cursor/delta payload a client exchanges with the box.
// `syncSnapshot({sinceSeq, sinceGen})` returns this; `sync` bus envelopes on
// the events stream carry the same shape. `changed` holds only the fields
// newer than the client's cursor (or a full snapshot when the cursor is
// absent / a different server generation).
export type SyncPayload = {
  gen: string;
  seq: number;
  changed: {
    projects?: Project[];
    config?: AppConfig;
    stale?: boolean;
  };
};

// The synthetic resync marker httpApi fires on every events-stream reconnect
// (mirror of fireResync's `server.connected` for opencode). `{ resync: true }`
// tells the app layer to re-pull its snapshot from its cursor.
export type SyncDelta =
  | SyncPayload
  | { resync: true };

// BET-1453: one planned window-creation op from the topology restore plan.
// ONLY creation ops are ever emitted — never a kill/rename/restamp/reorder —
// so re-running a restore after a partial recovery is safe.
export type TopologyRestoreOp = {
  kind: "create-session" | "create-window";
  tmuxSession: string;
  mantaOwned: boolean;
  index: number;
  name: string;
  opencodeSessionId: string;
  cwd: string;
  worktreePath: string | null;
};

// BET-1453: why planRestore did NOT plan a saved window. `already-restored`
// covers both "stamped on a live window (any session)" and "claimed earlier
// in the same plan" (a duplicate id in one snapshot).
export type TopologyRestoreSkipped = {
  tmuxSession: string;
  index: number;
  name: string;
  opencodeSessionId: string;
  reason: "index-occupied" | "already-restored" | "opencode-session-gone";
};

// BET-1453: `tmux:restore-preview` — READ-ONLY. `available:false` means no
// usable snapshot (never captured, or unloadable); the restore button hides.
export type TopologyRestorePreview = {
  available: boolean;
  capturedAt: number | null;
  ops: TopologyRestoreOp[];
  skipped: TopologyRestoreSkipped[];
  restorable: number;
};

// BET-1453: `tmux:restore-topology` — apply the SAME plan the preview showed.
// `created + failed` always equals the number of planned windows; a window
// whose tmux session could not be created counts as failed too. `windows`
// lists the created identities; `failures` carries one error per failed
// window; `message` is the server's human summary (describeRestore).
export type TopologyRestoreResult = {
  ok: boolean;
  error?: string;
  created: number;
  failed: number;
  skipped?: TopologyRestoreSkipped[];
  windows?: { tmuxSession: string; index: number; name: string; opencodeSessionId: string }[];
  failures?: { tmuxSession: string; index: number; name: string; opencodeSessionId: string; error: string }[];
  message?: string;
};

// Adaptive CTO state (§10.1/§10.6). The engine's `{kind:"ctoState"}` bus
// event and `GET /api/cto/state` both carry this exact shape.
export type CtoState = {
  enabled: boolean;
  // State-machine dot (§10.6): active / disabled / thrifty / paused.
  dot: "active" | "disabled" | "thrifty" | "paused";
  // Why the CTO is thrifty (null/absent when it is not): "cap_hit" = the background work budget refused a call (the
  // budget status then holds the words); "watchdog" = the spend-rate watchdog. Absent on an older box.
  thriftyReason?: "cap_hit" | "watchdog" | null;
  // Epoch-ms the kill switch was thrown (§10.6-5 paused banner "paused at"
  // line); null when not paused.
  pausedAt: number | null;
  // Count of OPEN needs-you items only (D17) — drives the red sidebar badge.
  needsYouCount: number;
  // True while a digest regeneration is in flight (the §5.5 single-flight
  // gate) — the Digest-now button renders this as its spinner.
  generationInFlight: boolean;
  // Number of tasks queued for tonight's window — the muted Tonight line.
  tonightCount: number;
  // The A12 tier dial (§12.1), surfaced so tier-gated surfaces (the Tonight
  // line shows only at High) hide without an extra read. null when unreadable.
  tier: string | null;
  // Cold-start backfill (§10.6-4): informational learning-card progress. Not a
  // needs-you item — never counted into the sidebar badge. Optional so older
  // bridges (absent field) still typecheck as idle.
  backfill?: {
    done: number;
    total: number;
    startedAt: number | null;
    stopped: boolean;
    reason: string | null;
    stoppedAtDepthDays: number | null;
    active: boolean;
  };
};

// An open needs-you card row (§10.3), as served by GET /api/cto/cards (a thin
// read of the A8 card store). All three variants are live writers today:
// `blocker` (ctoCardStore), `decision` (BET-1392), and `veto` (BET-1419).
// Consumers must select positively on the variant they want — see BET-1467.
export type CtoCard = {
  id: string;
  variant: "blocker" | "decision" | "veto";
  title: string;
  body: string;
  refs: string[];
  // "question" | "permission" | "inbox" | "health" — drives Answer-now routing.
  sourceKind: string;
  sourceId: string | null;
  sessionID: string | null;
  pendingSince: number;
  created: number;
  state: "open" | "resolved" | "dismissed";
  // How many times this same condition has been reported (blocker variant).
  // 1 (or absent, on cards written before the counter existed) = reported
  // once. A recurring watchdog now bumps this instead of minting a new card,
  // so the count IS the escalation signal.
  repeatCount?: number;
  // BET-1392 decision cards (§9.1) — present only when variant === "decision".
  // `why` is the one-paragraph rationale; `options` are the bound-action
  // buttons the ask path executes; `evidence` feeds the "evidence ▸"
  // expander; `cls` is the gating action-class; `score`/`capped` surface the
  // worthiness probability + cold-start cap for the health stat.
  why?: string;
  cls?: string;
  score?: number;
  capped?: boolean;
  options?: {
    label: string;
    action: { type: string; payload: Record<string, unknown> };
  }[];
  evidence?: string[];
  // BET-1419 veto cards (§9.2) — present only when variant === "veto": the
  // open the live countdown points at (the window's planned trough start).
  dueMs?: number | null;
};

// BET-1419 tonight queue (§10.4/§11.4): one accepted `queue-tonight` entry.
export type CtoTonightTask = {
  id: string;
  name: string;
  prompt: string;
  project: string | null;
  value: number;
  confidence: number;
  predictedCost: number;
  refs: string[];
  cls: string;
  originId: string | null;
  addedMs: number;
};

// The overnight window state machine row (BET-1402 §11.1) as surfaced by
// GET /api/cto/tonight.
export type CtoTonightWindow = {
  state: "closed" | "open";
  openedMs: number | null;
  closedMs: number | null;
  closeReason: string | null;
  openedBy: string | null;
  openedDuringPresence: boolean;
  countdown: { dueMs: number; armedMs: number } | null;
  lastEvaluatedMs: number | null;
  pinnedOrder: string[] | null;
} | null;

// A held (silent-logged) suggestion row for the §14.3 silence audit.
export type CtoHeldRow = {
  id: string;
  class: string;
  score: number;
  reason: string;
  sourceKind: string;
  text: string;
  ts: number;
};

// A Just-finished rail entry (§10.4), from GET /api/cto/finished — either a
// completed user turn (cached A6 one-liner) or a finished CTO job (D21).
export type CtoFinishedItem =
  | {
      kind: "turn";
      sessionID: string;
      name: string;
      oneLiner: string;
      ts: number;
    }
  | {
      kind: "job";
      id: string;
      name: string;
      status: "done" | "failed";
      branch: string | null;
      sessionID: string | null;
      // failure / stop reason for failed jobs (drives the Logs surface),
      // or the assistant result for done jobs.
      detail: string | null;
      ts: number;
    };

// The stored digest (§5.5), as served by GET /api/cto/digest. `id` is the
// storage key (= `String(generated)`), which the /opened instrumentation needs.
export type CtoDigest = {
  id?: string;
  v: number;
  granularity?: unknown;
  window: [number, number];
  generated: number;
  items: Array<{
    tier: string;
    text: string;
    sub?: string;
    refs?: string[];
    deep?: string;
  }>;
  nothingHappened?: boolean;
  refs?: string[];
  // §14.3 silence audit: how many suggestions the CTO silently held back this
  // cycle. When > 0 the DigestSection renders an "I held back N — review"
  // aside linking to the gated-out held list (BET-1392).
  heldSuggestions?: number;
};

// A single Health-card row (§10.5 card 2, P1 only). `n` is samples seen so
// far, `min` the minimum sample size before the value may be trusted. While
// `n < min` the renderer shows `collecting (n/min)` — or the row's own
// `collectingText` when the server supplies one — and never the number.
// BET-1521 (§14-7): `autonomyResolvedUnaided` / `autonomyBlockerToResolve` are
// the box-wide autonomy rows; `autonomyClass.<cls>` / `autonomyCalib.<cls>`
// are emitted per triage class found in the 30d window (deterministic order).
export type CtoHealthStat = {
  id:
    | "ambientSpendToday"
    | "digestOpens"
    | "pipelineLag"
    | "suggestionAcceptance"
    | "forecastAccuracy"
    | "capHitsCaused"
    | "reserveFractile"
    | "roi"
    | "autonomyResolvedUnaided"
    | "autonomyBlockerToResolve"
    | `autonomyClass.${string}`
    | `autonomyCalib.${string}`;
  label: string;
  value: string | null;
  n: number;
  min: number;
  collectingText?: string;
};

// BET-1521 (§9.5): one row of the read-only per-class calibration table
// (Settings → CTO). `value` is the Beta(1,1) posterior mean over the class's
// last-30 outcome window; `successes`/`outcomes` are the raw counts it was
// computed from (the table shows both — a mean alone hides the sample size).
export type CtoCalibrationRow = {
  cls: string;
  value: number;
  successes: number;
  outcomes: number;
};

// The §9.5 calibration table payload, returned alongside the §10.5 health
// stats by GET /api/cto/health. `tau` is the configured autonomy threshold
// the table annotates (the same value the Settings τ control writes).
export type CtoCalibrationTable = {
  tau: number;
  classes: CtoCalibrationRow[];
};

// ---------------------------------------------------------------------------
// CTO conversation (P3a3, unified-cto-spec §3.1 + §8.3) — the durable
// conversation binding + admission queue, served over the four authenticated
// `cto:conversation-*` RPC channels.
// ---------------------------------------------------------------------------

// Queue counters from the admission engine's projection.
export type CtoQueueCounts = {
  queued: { human: number; background: number };
  unresolved: number;
  terminal: number;
};

// One durable submission as the queue projects it: the persisted record
// MINUS its text payload (listings stay payload-free), plus the unknown-age
// fields the engine attaches while a send's outcome is unreconciled. Records
// carry phase-specific extra fields (timestamps, abort tracking, retarget
// markers) — hence the open index signature.
export type CtoSubmissionProjection = {
  id: string;
  origin: "human" | "background";
  status: string;
  payloadHash: string;
  createdAt: number;
  submitGeneration: number;
  // Present once dispatch resolved (and pinned for) a role session.
  sessionId?: string;
  messageID?: string;
  model?: PromptModel;
  agent?: string;
  expectedGeneration?: number;
  // P3a3 full-parity widening: file attachments / resolved @agent mentions
  // ride a prompt-kind submission verbatim. `kind:"command"` + `command`
  // mark a slash-command submission dispatched via sendCommand instead of
  // sendPrompt; its free-text `args` is stripped from the projection (the
  // server keeps payload text — including a command's argument body — out
  // of queue listings, same as `text`).
  attachments?: PromptAttachment[];
  mentions?: PromptAgentMention[];
  kind?: "prompt" | "command";
  command?: string;
  // Unknown tracking (surfaced so clients can render "pending
  // reconciliation" instead of guessing).
  unknownMs?: number;
  staleUnknown?: boolean;
  // Abort bookkeeping on an interrupt_pending record. `abortState:"uncertain"`
  // (+ `abortOutcomeReason:"abort_outcome_unknown"`) is a PERMANENT,
  // non-self-healing barrier: admission for the session stays held until an
  // explicit external recovery — the UI must present it as such, never as a
  // transient spinner (docs/cto-admission-contract.md limitation 1a).
  abortState?: "pending" | "claimed" | "uncertain" | "ok" | "refused";
  abortOutcomeReason?: string;
  abortError?: string;
  [key: string]: unknown;
};

// The full record at submit time — including the text payload the caller
// just supplied (only the queue projection strips it). `persisted:false`
// marks a same-id/same-payload REPLAY: the existing record returned
// unchanged, nothing new written.
export type CtoSubmitReceipt = CtoSubmissionProjection & {
  text: string;
  persisted: boolean;
};

// The binding view: the ONE durable role session. `sessionId` is null only
// before the first open (nothing bound yet); `generation` increments on every
// create/replace (rebind). Generation gates optimistic submits.
export type CtoConversationBindingView = {
  sessionId: string | null;
  generation: number;
};

export type CtoConversationOpenResult = {
  sessionId: string;
  generation: number;
};

// A delivery the admission cap policy DROPPED: a queued BACKGROUND record
// evicted (never dispatched) to admit a human submit. Projected as tombstones
// so the loss is observable — queue counts can go DOWN without the delivery
// ever running, and a one-shot schedule job may already have deleted itself.
export type CtoConversationDropped = {
  id: string;
  origin: "human" | "background";
  createdAt: number;
};

export type CtoConversationState = {
  binding: CtoConversationBindingView;
  submissions: CtoSubmissionProjection[];
  counts: CtoQueueCounts;
  // Deliveries the cap policy dropped (never dispatched) — real lost
  // deliveries; surfaced honestly, never ignored.
  droppedByPolicy: CtoConversationDropped[];
};

// The interrupt receipt: the VISIBLE request marker status — `cancelled`
// (was still queued, never dispatched), `interrupt_pending` (accepted turn),
// or `cancel_requested` (unknown send; the barrier is RETAINED until
// reconciliation proves the outcome — an interrupt does NOT release the
// queue for unknown, see docs/cto-admission-contract.md limitation 1).
export type CtoConversationInterruptResult = {
  ok: boolean;
  id: string;
  status: string;
};


// A raw Activity-ledger row (A12 drill-down). Append-only; reverse-chron view.
export type CtoLedgerRow = {
  ts: number;
  actor?: string;
  kind?: string;
  reason?: string;
  source?: string;
  sessionID?: string;
  project?: string;
  [key: string]: unknown;
};

export type CtoLedgerPage = {
  rows: CtoLedgerRow[];
  // Cursor for the next page (the oldest row's ts); null when there are no
  // more rows to page into.
  nextBefore: number | null;
};

// §8.5 profile & journal drill-down (BET-1394) — the full render model the
// box composes server-side (the renderer does no math).

export type CtoSkill = {
  dimension: string;
  mu: number;
  sigma: number;
  expertise: number; // μ−2σ, clamped [0,1]
  label: string; // novice | balanced | strong | expert
  // "stated" after an inline edit (§8.5); "inferred" otherwise. A stated value
  // wins over every inferred one until re-edited.
  source: "stated" | "inferred";
  statedValue?: number | string | null;
  updated: number | null;
  topEvidence: string[]; // top-3 provenance refs
};

export type CtoSensitiveInference = {
  class: string; // "sleep_window" | "overwork" (suppressible for 90d)
  label: string;
  text: string;
  confidence: number | null;
};

export type CtoJournalEntry = {
  id: string;
  text: string;
  refs: string[];
  created: number;
};

export type CtoProfileRender = {
  compiledAt: number;
  skills: CtoSkill[];
  rhythm: {
    tzOffset: number | null;
    tzConfidence: number;
    lowConfidence: boolean;
    dayCount: number;
    histogram: number[]; // 24 bins
    components: Array<{ mu_hour: number; kappa: number; w: number }>;
    rBar: number;
    weekendRatio: number;
  };
  interaction: {
    promptFreqEwma: number | null;
    sessionLenMedian: number | null;
    questionMix: Record<string, number>;
    correctionRate: { corrected: number; total: number };
    verbosityPref: { value: number; source: string };
    depthPref: { value: number; source: string };
  };
  repository: Array<{ repo: string; doa: number; doi: number }>;
  // Sensitive inferences — suppressed classes already omitted server-side.
  sensitive: CtoSensitiveInference[];
  // The §3.2 journal, newest-first, with per-entry delete.
  journal: CtoJournalEntry[];
};

// ---------- Adaptive CTO drill-downs (BET-1399, §10.5 rows 1+4) ----------

// The server stores checkable as the verify-stamp object (§6.7: probe +
// last check + persisted detail, optional branch scope from BET-1504) and
// passes it through verbatim in the render rows — never a flattened string
// (BET-1512).
export type CtoFactCheckable = {
  probe: string;
  branch?: string;
  last_checked: number;
  result: string | null;
};

// One rendered Blackboard fact row (§10.5 row 1): kind chip + confidence bar +
// statement + ref chips + sender + age. Superseded rows carry `supersededBy`
// (their chain head) and render struck-through; archive rows add `archivedAt`.
export type CtoFactRow = {
  id: string;
  kind: string;
  statement: string;
  refs: string[];
  confidence: number;
  created: number;
  ageMs: number;
  senderKey: string | null;
  senderLabel: string;
  supersededBy: string | null;
  validUntil: number | null;
  expired: boolean;
  checkable: CtoFactCheckable | null;
  archivedAt?: number;
};

// GET /api/cto/facts — the Blackboard drill-down render, composed server-side.
// With `asOf` the active/superseded lists become the believed-at-T
// reconstruction (bi-temporal read, §4.5).
export type CtoFactsRender = {
  compiledAt: number;
  project: string | null;
  projects: string[];
  asOf: number | null;
  active: CtoFactRow[];
  superseded: CtoFactRow[];
};

// GET /api/cto/facts/archive — read-only paginated archive browser (§6.3).
export type CtoFactsArchivePage = {
  ok: boolean;
  error?: string;
  project?: string;
  entries: CtoFactRow[];
  nextBefore: number | null;
  total: number;
};

// One §7.5 probe's declared/effective cadence + last result (§10.5 row 4).
export type CtoToolProbeSummary = {
  tool: string;
  consented: boolean;
  configured: boolean;
  probes: Array<{
    name: string;
    cadenceMs: number | null;
    effectiveMs: number | null;
    lastAt: number | null;
    lastOk: boolean | null;
    lastError: string | null;
    lastStatus: number | null;
    nextRunAt: number | null;
    fails: number;
    authFails: number;
  }>;
};

// GET /api/cto/tools — the tool-integrations drill-down render: the §7.2
// registry rows joined with §7.5 probe summaries; `never` is the never'd
// subset (§7.4).
export type CtoToolRegistryRow = {
  tool: string;
  displayName: string;
  status: string;
  role: string | null;
  derivedRole: string | null;
  uses: number;
  weeksActive: number;
  ewmaPerWeek: number;
  lastSeenTs: number | null;
  firstSeenTs: number | null;
  vitality: { last_event: number | null; inflow_rate: number | null; ewma: number | null; last_probed: number | null };
  // Every other identity this row answers to (aliases folded in by
  // classification). A consumer matching on a tool name must consider these
  // too — the row IS each of them, and a grant may be resolved through one.
  aliases: string[];
  // The stored secret key that grants the CTO access to this tool, or null
  // when no key names it (then the CTO cannot reach it at all). A key NAME is
  // not a secret; a value never leaves the box.
  accessKey: string | null;
  probes: CtoToolProbeSummary;
};

export type CtoToolsRender = {
  compiledAt: number;
  tools: CtoToolRegistryRow[];
};



/**
 * The full `window.api` contract.
 *
 * This is the SAME shape the Electron preload used to declare implicitly as
 * `export type Api = typeof api` (`src/preload/index.ts`). It is extracted to
 * a standalone interface here because `httpApi` (`src/renderer/api/httpApi.ts`)
 * is the implementation that actually backs `window.api` at runtime — the
 * preload's own `api` object only ever backed `window.api` in the retired
 * SSH-main path (BET-82: "SSH main path gone"). Only a small OS-bridge +
 * pairing subset of these methods is still implemented by the preload runtime
 * itself (exposed under `window.__mantaPreload`, see `src/preload/index.ts` and
 * `src/renderer/preloadAccess.ts`); everything else here is httpApi-only.
 *
 * Do NOT change any method signature here without also updating `httpApi`
 * (which implements this interface completely, typecheck-enforced).
 */
// Sticky-trims spec §3.2 / §6 C1: one resolved price record ($ per million
// tokens). `source` says whether it came from the user's opencode config or the
// models.dev catalog.
export type OptimizerPriceRecord = {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h?: number;
  tiers?: {
    minPromptTokens: number;
    input: number;
    cacheRead: number;
    cacheWrite: number;
    cacheWrite1h?: number;
  }[];
  source: "config" | "catalog";
};

export type OptimizerPricesResult = {
  fetchedAt: number;
  models: Record<string, OptimizerPriceRecord>;
  unpriced: string[];
  // WS09 SF-M13: `unpriced` grouped by provider by the box; absent on an older box.
  unpricedByProvider?: { providerID: string; models: string[] }[];
};

// Sticky-trims spec §6 C6: body of `opencode:set-model-cost`, $ per million.
export type ModelCostArgs = {
  providerID: string;
  modelID: string;
  cost: { input: number; output: number; cache_read?: number; cache_write?: number };
};

// ===== Auto-handoff (docs/superpowers/specs/2026-10-26-auto-handoff.md) =====
// The wire shapes of the `handoff:*` rpc channels (§11 + §15 addendum). Kept in
// this file (the renderer's contract with the box) rather than types.ts.

/** Per-session handoff mode (box default: config `handoffMode`): auto-start on budget · only offer a card · never automatic. */
export type HandoffMode = "auto" | "suggest" | "off";

export type HandoffState =
  | "requested"
  | "generating"
  | "ready"
  | "starting"
  | "committed"
  | "failed"
  | "cancelled"
  | "dismissed";

/** `clear` = replacement (the successor takes over the window); `new-session` = branch. */
export type HandoffHow = "clear" | "new-session";
/** `send` = first turn · `armed` = preamble delivered with the next message · `draft` = placed in the composer. */
export type HandoffDisposition = "send" | "armed" | "draft";

export interface HandoffRecord {
  id: string;
  fromSessionId: string;
  successorId?: string;
  messageId?: string;
  kind: "suggest" | "auto";
  /** "agent" records have a `handoff` tool part in the transcript; every other trigger is server-path (pinned card). */
  trigger: "user" | "button" | "agent" | (string & {});
  state: HandoffState;
  step?: string;
  how?: HandoffHow;
  disposition?: HandoffDisposition;
  /** Canonical handoff markdown — every card renders this. */
  text: string;
  reason?: string;
  createdAt: number;
  updatedAt: number;
  // Optional conveniences a box MAY include; the continuation notice falls back
  // to reading the predecessor's transcript when they are absent.
  fromTitle?: string;
  contextTokens?: number;
  /** Who wrote `text`: the session itself (full history) or the Summary model from a condensed transcript. */
  writer?: HandoffWriter;
  /** Derived by the box. The card shows Rewrite iff this is exactly `true`. */
  canRewrite?: boolean;
  /** Present whenever the last attempt was condensed: what Rewrite on the session's own model would cost. */
  rewriteEstimate?: HandoffRewriteEstimate;
}

export interface HandoffWriter {
  path: "session" | "condensed";
  providerID?: string;
  modelID?: string;
  inputTokens?: number;
}

export interface HandoffRewriteEstimate {
  /** The session's own model — the one Rewrite would use. */
  providerID: string;
  modelID: string;
  /** The session's context size — the number the button shows when no cost is known. */
  estTokens: number;
  /** List-price estimate in USD; null when unpriced. On a subscription it is a list-price equivalent. */
  estCostUsd: number | null;
  subscription: boolean;
}

// ===== Summary model (docs/superpowers/specs/2026-10-30-cold-cache-handoff.md Part A) =====

export interface SummaryModelCandidate {
  providerID: string;
  modelID: string;
  name: string;
  /** e.g. "$0.80 / $4 per M" or "subscription"; null when unpriced. */
  priceLabel: string | null;
  /** The auto-pick. */
  recommended: boolean;
  /** Passed the box's quality gate; false renders as "not rated". */
  qualityKnown: boolean;
}

export interface SummaryModelStatus {
  current: { providerID: string; modelID: string; name: string; source: "auto" | "user" } | null;
  /** unavailable = the configured model isn't connected any more; unknown = the model list couldn't be read. */
  state: "ok" | "unset" | "opted-out" | "unavailable" | "unknown";
  /** One human sentence for every state but "ok". */
  reason?: string;
  /** The auto pick is no longer the top candidate. */
  betterAvailable: boolean;
  /** At most 30 on the box. */
  candidates: SummaryModelCandidate[];
}

export type SummaryModelSetInput = { providerID: string; modelID: string } | { none: true };

// ===== Shared knowledge (docs/superpowers/specs/2026-11-16-shared-knowledge.md §4, §11.6) =====

export type KnowledgeRepoRules = "box-only" | "pull-request" | "direct";
export type KnowledgeSharing = "share-and-read" | "read-only" | "private";

/** One detected project with its effective settings (§13.1). */
export interface KnowledgeProjectRow {
  slug: string;
  displayName: string;
  canonicalId: string;
  repoRules: KnowledgeRepoRules;
  sharing: KnowledgeSharing;
  /** False when the project can't use the outward repo rules (pull-request / direct). */
  outwardAllowed: boolean;
  /** Why outward rules are unavailable; shown as visible text. */
  outwardReason?: string;
  /** True when the value is set on the project; absent = inferred from the defaults. */
  repoRulesOverride?: boolean;
  sharingOverride?: boolean;
}

export interface KnowledgeSettings {
  enabled: boolean;
  /** Legacy mirror of `backgroundWork.dailyCapUsd`, still sent for older desktops. The renderer no longer reads it. */
  dailyCapUsd?: number;
  repoRules: KnowledgeRepoRules;
  sharing: KnowledgeSharing;
  projects: KnowledgeProjectRow[];
  /** Why the subsystem is off (e.g. no Node 24). Absent when it can run. */
  unavailableReason?: string;
  /** Legacy: pay-per-token background spend for the local day, dollars. The renderer no longer reads it. */
  spentTodayUsd?: number;
  /** Rule/skill work has waited more than 24 h for a capable model (§6.2). */
  waitingForCapableModel?: boolean;
  /** Sessions that started without a briefing this week (§7.1). */
  sessionsWithoutBriefingThisWeek?: number;
}

/** `null` for a per-project key means "use the default". */
export interface KnowledgeSettingsPatch {
  enabled?: boolean;
  repoRules?: KnowledgeRepoRules;
  sharing?: KnowledgeSharing;
  projects?: Record<string, { repoRules?: KnowledgeRepoRules | null; sharing?: KnowledgeSharing | null }>;
}

export interface KnowledgeChange {
  id: string;
  /** Epoch ms, or an ISO string. */
  at: number | string;
  /** What happened (applied, skipped, waiting, …). */
  kind: string;
  summary: string;
  reason: string;
  area: string;
  slug?: string;
  undoable: boolean;
  undoneAt?: number | string;
  error?: string;
}

export interface KnowledgeChangesPage {
  items: KnowledgeChange[];
  nextCursor: string | null;
}

export type KnowledgeUndoResult =
  /** `warning`: the undo happened but something around it didn't (e.g. a managed file couldn't be re-rendered). */
  | { ok: true; warning?: string }
  | { ok: false; reason: string; /** The later change that blocks the undo, as one readable phrase. */ conflictWith?: string };

// ----- Background work budget (spec 2026-11-17-background-work-budget.md §10, §17.20) -----

/** The one user level for background work on subscription plans. */
export type BackgroundWorkLevel = "off" | "light" | "normal";

/** Why background work is refusing. */
export type BudgetReason =
  | "off"
  | "level-cap"
  | "window-busy"
  | "projected-high"
  | "exhausted"
  | "usd-cap"
  | "unavailable";

/** One quota window of a plan. `pct`, `bgPct`, `cap` and `projectedPct` are percent of the window (0–100). */
export interface BudgetWindow {
  /** "<adapter>:<kind>" */
  key: string;
  /** "weekly" / "weekly_scoped:*" are weekly-kind; every other kind is short unless `spanMs` says it is ≥ 2 days. */
  kind: string;
  label: string;
  /** Percent of the window used by everything. */
  pct: number;
  /** Percent of the window used by background work. */
  bgPct: number;
  /** The level's cap for this window kind, percent. */
  cap: number;
  projectedPct: number | null;
  resetsAt: number | null;
  /** When this window opened (epoch ms): the provider's own start, else `resetsAt − spanMs`; null when unknown. */
  windowStart: number | null;
  /** The window's length in ms when known; weekly-classified when ≥ 2 days or the kind is weekly. */
  spanMs: number | null;
}

/** A refusal. `value` is the figure the copy quotes: percent used (window-busy), projected percent (projected-high),
 *  the cap percent (level-cap), or the batch share used; the window row in the same status is the fallback. */
export interface BudgetPaused {
  reason: BudgetReason;
  windowKey?: string;
  value?: number;
  resumesAt: number | null;
}

export interface BudgetPlanStatus {
  adapter: string;
  planLabel?: string;
  /** The plan's usage couldn't be read: the dollar cap governs instead. */
  fallback: boolean;
  windows: BudgetWindow[];
  /** Continuous work (capture, curation, CTO ambient), box default model. */
  paused: BudgetPaused | null;
  /** Larger jobs (weekly passes, trials, overnight, backfill). */
  batchPaused?: BudgetPaused | null;
}

export interface BudgetStatus {
  level: BackgroundWorkLevel;
  dailyCapUsd: number;
  /** "Keep running when my plan is busy": the window-busy and projected-high rules are skipped. */
  runWhenBusy: boolean;
  payg: {
    providers: string[];
    usdToday: number;
    usdMonth: number;
    paused?: BudgetPaused | null;
    batchPaused?: BudgetPaused | null;
  };
  plans: BudgetPlanStatus[];
  waitingBatch: { workType: string; dueSince: number }[];
  /** Today's totals per work type. */
  byWork: { workType: string; calls: number; usd: number; tokens: number }[];
}

export interface HandoffLinks {
  /** Set on a predecessor that was replaced (clear). */
  replacedBy?: string;
  /** Set on a replacement successor: the session it took over from. */
  replaces?: string;
  /** Set on a branch: the session it was branched from. */
  branchedFrom?: string;
  branches?: string[];
}

export interface HandoffContinuation {
  /** Armed handoff held until the successor's first admitted message; cleared once delivered. */
  preamble?: string;
  claim?: { messageId?: string } | null;
  /** "Edit first" text placed in the successor's composer. */
  draft?: string;
  draftRevision?: number;
  /** A box MAY report that the draft was already loaded by some client. */
  draftConsumed?: boolean;
  send?: unknown;
}

export interface HandoffSessionInfo {
  records: HandoffRecord[];
  links: HandoffLinks | null;
  continuation?: HandoffContinuation | null;
  /** The user dismissed handoff suggestions in this session. Absent on an older box. */
  dismissed?: boolean;
  /** Effective handoff mode of this session. Absent on an older box (callers fall back to "suggest"). */
  mode?: HandoffMode;
  /** True when `mode` is the box default rather than this session's own value. */
  modeIsDefault?: boolean;
  /** The replacement chain behind this session (+ branch origin), with titles the box looked up. Absent on an older box. */
  chain?: { predecessors: HandoffChainEntry[] };
}

export interface HandoffChainEntry {
  id: string;
  title?: string;
  deleted?: boolean;
  branchedFrom?: boolean;
}

/** `handoff` bus payload — published on every record change; carries no text. */
export interface HandoffEventPayload {
  id: string;
  fromSessionId: string;
  successorId?: string;
  state: HandoffState;
  how?: HandoffHow;
  disposition?: HandoffDisposition;
  /** The same derived fields the record carries (the box publishes them on every event). */
  writer?: HandoffWriter;
  canRewrite?: boolean;
  rewriteEstimate?: HandoffRewriteEstimate;
}

export interface HandoffCreateInput {
  sessionId: string;
  trigger: "user" | "button";
  action: "suggest";
  goal?: string;
}

export interface HandoffStartInput {
  id: string;
  how: HandoffHow;
  disposition: "send" | "draft";
  text?: string;
}

export interface Api {
  // Optional until the paired box/client both support the pilot. Unsupported
  // clients must keep ordinary Fleet/chat rather than invent empty requests.
  requestsCapabilities?: () => Promise<RequestCapabilities | RequestFailure>;
  requestsEnroll?: (input: RequestEnrollmentInput) => Promise<RequestEnrollmentReply | RequestFailure>;
  requestsList?: (input: RequestListInput) => Promise<RequestRead | RequestFailure>;
  requestsConversation?: (input: RequestConversationInput) => Promise<RequestRead | RequestFailure>;
  requestsDetail?: (input: { request: RequestRef }) => Promise<RequestDetailRead | RequestFailure>;
  requestsHistory?: (input: RequestPageInput) => Promise<RequestPage<RequestAnswer> | RequestFailure>;
  requestsEvidence?: (input: RequestPageInput) => Promise<RequestPage<RequestEvidenceItem> | RequestFailure>;
  requestsRetry?: (input: { sessionId: string; mutationId: string }) => Promise<{ v: 1; ok: true; state: "scheduled" | "already_pending" } | RequestFailure>;
  configGet(): Promise<AppConfig>;
  configUpdate(patch: Partial<AppConfig>): Promise<AppConfig>;

  // BET-678: cursor snapshot/delta — the single bootstrap + resync RPC.
  // Pass the client's last-seen { sinceSeq, sinceGen }; the box returns only
  // the fields newer than the cursor (or a full snapshot when the cursor is
  // absent / stale generation). Same 15s fail-fast timeout as configGet.
  syncSnapshot(args: { sinceSeq?: number; sinceGen?: string }): Promise<SyncPayload>;
  // Live `sync` bus envelopes {@link SyncPayload} as state changes on the box,
  // plus a synthetic `{ resync: true }` marker on events-stream reconnect so
  // the app layer re-pulls from its cursor.
  onSyncDelta(cb: (delta: SyncDelta) => void): () => void;

  projectMetaDelete(tmuxSession: string): Promise<AppConfig>;

  // tmux operations on the remote
  // The create RPCs return the newly-created window's identity (sessionId +
  // windowIndex) alongside the refreshed projects list, so callers can
  // navigate + send the first prompt to the RIGHT session instead of
  // re-locating it by name (which mixed new sessions up with existing ones
  // on name collisions).
  tmuxNewSession(input: {
    // Omit `name` to let the box pick one (tmux-safe, unique, allocated under a lock) from `nameHint`
    // (else the folder); the final name comes back as `name` on the result (WS11 D5 / S1).
    name?: string;
    nameHint?: string;
    cwd: string;
    windowName?: string;
    chatMode?: boolean;
    createDir?: boolean;
    // When set, reuse this opencode session id (already created optimistically
    // by the draft flow) instead of creating a new one, and stamp it on the
    // new tmux window.
    existingSessionId?: string;
    // BET-871: when the session is started from an inbox ISSUE, the box stamps
    // the originating issue on the `@manta-forge-issue` window option so
    // shipping a PR from it carries a "Closes #N" line. Omitted for PR-kind
    // items and any other session start — no stamp.
    forgeIssue?: { repoKey: string; number: number };
  }): Promise<TmuxCreateResult>;
  tmuxNewWindow(input: {
    sessionName: string;
    windowName: string;
    cwd?: string;
    chatMode?: boolean;
    // BET-246: when set, the new tmux window also stamps the worktree path
    // on `@manta-worktree-path` so clean-on-close knows it owns this
    // worktree. Optional — omitted for non-worktree windows.
    worktreePath?: string;
    // As above: reuse an optimistically-created opencode session id and stamp
    // it on the new window.
    existingSessionId?: string;
  }): Promise<TmuxCreateResult>;
  // WS11 D5 (S1): preview the name a create would pick. `project`: from a hint/folder against live
  // sessions; `scratch`: the folder slug under `root`, with the collision hint.
  sessionsProposeName(input: {
    kind: "project" | "scratch";
    hint?: string;
    cwd?: string;
    root?: string;
  }): Promise<SessionNameProposal>;
  // WS11 D6 (S10): the close flow on the box. Preview words the confirm; close runs worktree removal → kill →
  // metadata → refresh and reports what happened. A single-window close whose worktree is dirty answers
  // `needsConfirm` (nothing killed) until called again with `dirtyWorktree`.
  // WS11 D7 (S14): every windowed session's status — a FULL replacement for the client's map (also streamed as
  // `windowStatus` frames).
  sessionsWindowStatus(): Promise<Record<string, WindowStatusPayload>>;
  sessionsClosePreview(input: { project: string; windowIndex?: number }): Promise<SessionClosePreview>;
  /** Session tree (b): open a virtual row — the box makes (or finds) the session's window. Never throws for an
   *  expected refusal: `{ok:false, reason, message}` (message is user-facing). */
  sessionsMaterialize(input: { sessionId: string }): Promise<SessionMaterializeResult>;
  sessionsClose(input: {
    project: string;
    windowIndex?: number;
    dirtyWorktree?: "remove" | "keep";
    deleteConversation?: boolean;
    /** The window the user confirmed (from its row): the box refuses if the index now names another window. */
    expect?: { opencodeSessionId?: string | null; worktreePath?: string | null };
  }): Promise<SessionCloseResult>;
  // `returnName`: ask for `{projects, name}` where `name` is the FINAL (tmux-safe) name the box gave the project.
  // A box that predates it answers a bare `Project[]`.
  tmuxRenameSession(input: { oldName: string; newName: string; returnName?: boolean }): Promise<Project[] | { projects: Project[]; name: string }>;
  tmuxRenameWindow(input: {
    sessionName: string;
    windowIndex: number;
    newName: string;
  }): Promise<Project[]>;
  tmuxKillSession(sessionName: string): Promise<Project[]>;
  tmuxKillWindow(input: { sessionName: string; windowIndex: number }): Promise<Project[]>;
  tmuxSelectWindow(input: { sessionName: string; windowIndex: number }): Promise<void>;

  // BET-1453: topology restore (S2a) — rebuild the saved chat-window layout
  // at the ORIGINAL tmux indices after a tmux server death. Preview is
  // READ-ONLY and mutates nothing; apply executes the SAME plan (preview can
  // never disagree with apply) and never creates an opencode session — the
  // ids in the snapshot are existing sessions being re-adopted. User-initiated
  // only (Settings > General > Backup, S3) — restore is never automatic.
  tmuxRestorePreview(): Promise<TopologyRestorePreview>;
  tmuxRestoreTopology(): Promise<TopologyRestoreResult>;

  gitListWorktrees(cwd: string): Promise<WorktreeInfo[]>;
  // BET-246: create a sibling git worktree next to `cwd`'s repo root, named
  // after `name` (slugified). Returns the new { path, branch }. Errors
  // propagate so the renderer can fail-closed (no silent fallback to the
  // shared dir).
  gitAddWorktree(input: { cwd: string; name: string }): Promise<{ path: string; branch: string }>;
  // BET-246: remove a worktree MantaUI created. `force:false` returns
  // { removed:false, reason:"dirty" } on a dirty checkout so the renderer
  // can confirm before the retry. Any other failure throws.
  gitRemoveWorktree(input: { path: string; force: boolean }): Promise<{ removed: boolean; reason?: "dirty" | "other" }>;

  fsListDirs(partial: string): Promise<DirListing>;

  // File explorer (docs/superpowers/specs/2026-11-02-file-explorer.md).
  // Every read goes through the shared canonical-home policy; expected
  // outcomes come back as { ok:false, reason }, never as a throw.
  fsResolvePaths(input: FsResolveInput): Promise<FsResolveResult>;
  fsList(input: FsListInput): Promise<FsListResult>;
  fsGitStatus(input: { root: string }): Promise<FsGitStatusResult>;

  // BET-1091: create an empty, git-initialised scratch project directory
  // under `root`, returning the real absolute path. The renderer (stage 4)
  // feeds `path` into the existing session-creation call.
  projectCreateScratch(input: { root: string; name: string }): Promise<{ path: string; name: string }>;

  // BET-786: probe the box for git repos + read origins + detect the gh CLI.
  // Server-side only; the box caches the result in memory for 60s.
  forgeProbe(): Promise<ForgeProbeResult>;

  // BET-788: forge read path (box-side only — a token never leaves the box).
  // forgeStatus reports connected/login; forgePullRequest takes a session cwd
  // and the server resolves cwd → origin → repo.
  forgeStatus(opts?: { validate?: boolean }): Promise<ForgeStatusResult>;
  forgePullRequest(input: { cwd: string }): Promise<ForgePullRequestResult>;
  forgeDiff(input: ForgeRefTarget): Promise<ForgeDiffResult>;
  // BET-795: the work inbox. Box-side only — three cross-repo SEARCH queries,
  // never per-repo iteration, cached a full 60s on the search bucket.
  forgeInbox(): Promise<ForgeInboxResult>;

  // BET-794: forge write path (box-side only — a token never leaves the box).
  // forgeShip pushes the current branch then opens a PR — this is called ONLY
  // after the renderer's human confirm card (never auto-submitted). forgeMerge
  // merges the PR with the head SHA the user approved, surfacing the
  // distinguished failure kind.
  forgeShip(input: ForgeShipInput): Promise<ForgeShipResult>;
  forgeShipPreview(input: ForgeShipPreviewInput): Promise<ForgeShipPreviewResult>;
  forgeMerge(input: ForgeMergeInput): Promise<ForgeMergeResult>;

  // BET-798: the box-side rules registry + disconnect (Settings [G1]). A forge
  // token never reaches the renderer — the rules list is source + validity
  // only; disconnect clears the box-side credential cache.
  forgeRulesList(): Promise<ForgeRuleRow[]>;
  forgeDisconnect(): Promise<ForgeDisconnectResult>;

  // BET-793: box-buffered draft review (box-side only — a forge token never
  // reaches the renderer; the box owns the draft, spec §3.4①). draftGet reads
  // the current draft; draftComment mutates a comment (add/edit/delete) or sets
  // the verdict; draftSubmit flushes the whole draft as ONE review, clearing it
  // only on success.
  forgeDraftGet(input: ForgeRefTarget): Promise<ForgeDraftGetResult>;
  forgeDraftComment(input: ForgeDraftCommentInput): Promise<ForgeDraftCommentResult>;
  forgeDraftSubmit(input: ForgeDraftSubmitInput): Promise<ForgeDraftSubmitResult>;
  forgeThreadReply(input: ForgeThreadReplyInput): Promise<ForgeThreadReplyResult>;

  // BET-796: fresh-box clone flow (box-side only — a forge token never leaves
  // the box). deviceStart mints the GitHub device grant (RENDERER-SAFE: no
  // device_code); devicePoll drives the countdown ([S5]); deviceCancel backs
  // out to [S4]. repos lists the clone picker's push-to repos ([S6]);
  // cloneStart starts a clone and returns an id to cloneStatus (determinate
  // progress, [S7]) / cloneCancel.
  forgeDeviceStart(): Promise<ForgeDeviceStartResult>;
  forgeDevicePoll(input: { grantId: string }): Promise<ForgeDevicePollResult>;
  forgeDeviceCancel(input: { grantId: string }): Promise<{ ok: boolean }>;
  forgeRepos(): Promise<ForgeRepoListResult>;
  forgeCloneStart(input: { url: string; name: string; root?: string; dest?: string }): Promise<{ id?: string; error?: string; message?: string }>;
  forgeCloneStatus(input: { id: string }): Promise<ForgeCloneStatus | null>;
  forgeCloneCancel(input: { id: string }): Promise<{ cancelled: boolean }>;

  tmuxConfigStatus(): Promise<TmuxConfigStatus>;
  tmuxSetupConfig(): Promise<TmuxConfigStatus>;
  tmuxRestoreConfig(): Promise<TmuxConfigStatus>;

  // Onboarding pairing (BET-49): exchange a 6-digit code for the box's tokens
  // via POST <serverUrl>/auth/claim. Resolves to a classified ClaimOutcome —
  // a wrong/expired code is a normal { ok:false } result, NOT a rejected
  // promise.
  authClaim(input: AuthClaimInput): Promise<ClaimOutcome>;

  // Mobile pairing code mint (BET-80): POST /auth/pair over the SSH tunnel.
  // Returns { pairingCode, boxId, expiresAt } for the desktop to render as a
  // QR. Resolves to an AuthPairResult — a failure is { ok:false, error }, NOT
  // a rejected promise.
  authPair(): Promise<AuthPairResult>;

  // Voice (Groq STT). Main owns the API key; renderer only ships audio bytes.
  voiceTranscribe(input: VoiceTranscribeInput): Promise<VoiceTranscribeResult>;

  // Voice notes (BET-830/BET-837). One POST stores the clip AND transcribes it
  // (409 = stored but transcription failed, retry against the returned id).
  // Audio is fetched to a Blob (never a `?token=` URL — box token must not
  // leak into a URL), metadata lists over /rpc.
  voiceUploadNote(input: VoiceUploadNoteInput): Promise<VoiceUploadNoteResult>;
  voiceListNotes(sessionId: string): Promise<VoiceNoteRecord[]>;
  voiceRetryNote(id: string): Promise<VoiceRetryResult>;
  voiceFetchNote(id: string): Promise<Blob>;

  clipboardWriteText(text: string): Promise<void>;
  clipboardReadImage(): Promise<ArrayBuffer | null>;

  onScreenshotDetected(
    cb: (ev: { source: "clipboard" | "file" | "unavailable"; path?: string; reason?: string }) => void,
  ): () => void;

  // manta-server's notification router decided the desktop should show an OS
  // notification (relayed over the -L 18787 forward). The renderer shows it
  // via the Notification API after a local "am I viewing this?" check.
  onDesktopNotify(cb: (payload: DesktopNotifyPayload) => void): () => void;

  uploadFiles(input: { projectName: string; localPaths: string[] }): Promise<string[]>;
  uploadBuffer(input: {
    projectName: string;
    filename: string;
    buffer: ArrayBuffer;
  }): Promise<string>;
  // Electron 31+ removed File.path; webUtils.getPathForFile is the replacement.
  // Returns "" for files that don't have an OS path (e.g. dragged from a
  // webpage).
  getPathForFile(file: File): string;

  peekRemoteFile(remotePath: string): Promise<void>;
  openExternal(url: string): Promise<void>;

  // Agent → laptop file push (outbox). `onAgentFileReady` fires when a file
  // appears in the remote ~/.manta-outbox/. `agentPullFile` pulls it to the
  // downloads dir (used by the require-confirm toast's Save button); returns
  // the saved local path. `revealInFolder` opens Finder at the saved file.
  onAgentFileReady(cb: (ev: AgentFileReady) => void): () => void;
  agentPullFile(remotePath: string): Promise<string>;
  revealInFolder(localPath: string): Promise<void>;

  // BET-1156: the ONE desktop download-to-downloads path. Main fetches
  // `/api/download?path=<remotePath>` with the box token and writes the bytes
  // to `downloadsDir` (default `~/Downloads`), deduping a name collision.
  // Returns the saved local absolute path on success, "" on failure. On desktop
  // every download (outbox toast Save, inline-media preview + hover overlay,
  // artifacts panel) funnels through this; `agentPullFile` delegates to it on
  // desktop and keeps the browser blob fallback for mobile/web (no preload).
  downloadFileToDownloads(remotePath: string, filename: string): Promise<string>;

  // Ephemeral shell-in-cwd (or AI CLI TUI) PTYs, one per session-mode
  // composite key (`${sessionId}:${modeId}`). See src/server/pty.mjs.
  ptySpawn(opts: SpawnOptions): Promise<void>;
  ptyWrite(sessionKey: string, data: string): Promise<void>;
  ptyResize(sessionKey: string, cols: number, rows: number): Promise<void>;
  ptyKill(sessionKey: string): Promise<void>;

  onPtyEvent(cb: (e: PtyEvent) => void): () => void;

  // Which AI CLI TUI launchers are available on this box right now (BET-138
  // refinement). Cheap; call on active-session change, no polling needed.
  launchersList(): Promise<AvailableLauncher[]>;
  launchersSetFlag(input: { id: string; key: string; value: boolean }): Promise<AvailableLauncher>;

  onStatusEvent(cb: (batch: WindowStatus[]) => void): () => void;

  // opencode chat-mode bridges.
  // opts.limit — return only the most recent N messages (opencode returns the
  //   chronological TAIL). Omit (or pass {}) for the whole history. The
  //   desktop passes {limit: 100} for the tail-first mount and {} for
  //   "Load earlier". Duplicate tool stdout is stripped server-side always.
  opencodeMessages(sessionId: string, opts?: { limit?: number; view?: boolean }): Promise<OpencodeMessage[]>;
  // Single-message fetch — returns null on miss so callers can fall back.
  opencodeMessage(sessionId: string, messageId: string, opts?: { view?: boolean }): Promise<OpencodeMessage | null>;
  /** The box's context breakdown for an idle session (null before a billed turn). */
  opencodeContext(sessionId: string): Promise<StreamContextPayload | null>;
  /** The box's cache-staleness payload for an idle session (null before a completed turn). */
  opencodeCache(sessionId: string): Promise<StreamCachePayload | null>;
  // Open/close the scoped SSE stream for a session. ChatPanel calls open on
  // mount and close on unmount so the main process only streams open
  // sessions.
  opencodeOpenStream(sessionId: string): Promise<void>;
  opencodeCloseStream(sessionId: string): Promise<void>;
  onOpencodeEvent(cb: (ev: OpencodeEvent) => void): () => void;
  // Box-side interpreted stream events (BET-551 / §17). The box publishes
  // derived `stream.*` events on the same /events bus; this subscription
  // receives each `StreamEnvelope` for the transport-routed `stream` kind.
  onStreamEvent(cb: (ev: StreamEnvelope) => void): () => void;
  // The box's `runningSet` frame (replayed on every events (re)connect) —
  // the complete set of sessions running a turn right now.
  onRunningSet(cb: (p: RunningSetPayload) => void): () => void;
  opencodePrompt(
    sessionId: string,
    text: string,
    model?: PromptModel,
    attachments?: PromptAttachment[],
    mentions?: PromptAgentMention[],
    agent?: string,
    // K1: how the message joins a RUNNING turn. `steer` = into the turn at its
    // next step; `queue` = after the turn. Set → the box leaves the session's
    // model/agent alone. Omit for an ordinary idle send.
    // `messageID` (`msg_…`): the id the message will have, minted by the caller
    // so it can recognise its own message in the pending list.
    // `appGenerated`: the text was composed by the app/agent, not typed by the user (e.g. "Build here"
    // re-sending the plan). The box then never records it as user-authored; a client can only lower this.
    opts?: { delivery?: OpencodeDelivery; messageID?: string; appGenerated?: boolean },
  ): Promise<void>;
  // The user's Stop: ends the turn; pending steered input then runs (K5).
  opencodeAbort(sessionId: string): Promise<void>;
  // K4: the session's pending user messages — the box interpreter's snapshot.
  // Rejects for the CTO conversation session.
  opencodeInbox(sessionId: string): Promise<OpencodeInboxSnapshot>;
  // K4: cancel one pending message. Only `outcome: "cancelled"` proves it will
  // not be sent; `item` (the pre-cancel copy) comes back only with it.
  opencodeInboxCancel(input: { sessionId: string; id: string; restore?: boolean }): Promise<OpencodeInboxCancelResult>;
  // N1: switch one pending message between steer ("Now") and queue ("After this
  // turn"). Only `changed` proves the switch; `delivered` = already sent.
  opencodeInboxSetDelivery(input: { sessionId: string; id: string; delivery: OpencodeDelivery }): Promise<OpencodeInboxSetDeliveryResult>;
  // `sessionId` scopes the list to the session's workspace directory —
  // without it the server returns [] for sessions outside the default
  // workspace (see listPermissions in opencode.ts).
  opencodePermissions(sessionId?: string): Promise<PermissionRequest[]>;
  opencodePermissionReply(
    requestId: string,
    reply: "once" | "always" | "reject",
    sessionId?: string,
  ): Promise<void>;

  // Question tool — v2 API only. `sessionId` scopes the list the same way
  // permissions are scoped (see opencodePermissions above).
  opencodeQuestions(sessionId?: string): Promise<QuestionRequest[]>;
  opencodeQuestionReply(
    requestId: string,
    answers: string[][],
    sessionId?: string,
  ): Promise<void>;
  opencodeQuestionReject(requestId: string, sessionId?: string): Promise<void>;

  // Model picker.
  opencodeModels(): Promise<OpencodeModel[]>;
  // BET-1244: the read-only, side-effect-free routing decision for either
  // surface ("main" | "sub"), resolved by the SAME decision core the subagent
  // path uses. No state is written and no prompt is sent. Never throws — on
  // any internal failure it returns the incumbent unchanged with reason
  // "routing unavailable", alternatives empty, changed false.
  routingChoose(input: {
    sessionId: string;
    directory: string;
    agent: string;
    surface: "main" | "sub";
    // The real conversation size. Absent when the caller had no token reading
    // yet — an absent value is a caller bug and the headroom check skips
    // (BET-1267 3b); it is never silently defaulted to 0.
    contextTokens?: number;
    needs?: { tools?: boolean; image?: boolean; pdf?: boolean };
    incumbent: PromptModel | null;
    // Optimizer P2.3 (BET-1345): the cached prefix size the renderer already
    // holds (latestTokensRef.cache.read), so the BOX can price the rewarm cost.
    cachedPrefixTokens?: number;
  }): Promise<RoutingChooseDecision>;
  // BET-1244: the Accounts "Try again" action — clears the out-of-credit
  // evidence-only flag for a provider, delegated to server-side provider
  // health (supported providers re-read their meter; custom providers clear
  // optimistically with no traffic). `message` is a factual row string and is
  // NEVER empty — the button reports both outcomes.
  accountsRetry(providerID: string): Promise<{
    ok: boolean;
    state: string;
    message: string;
  }>;
  // BET-1250: the Accounts list's health snapshot — TWO maps (BET-1537): the
  // provider facade keyed by opencode providerID, and the per-ENDPOINT
  // register detail keyed "providerID/modelID" (the resolved state, the
  // rate-limit deadline, and the last failure's reason — what the custom
  // rows and the Models list badges render). Never throws; both maps empty
  // when health isn't wired on the box (routing inert).
  accountHealth(): Promise<{
    providers: Record<string, { state: string; retryInMs?: number | null }>;
    endpoints: Record<
      string,
      {
        state: string;
        until?: number;
        retryInMs?: number;
        streak?: number;
        since?: number;
        reason?: { httpStatus?: number | null; errorName?: string | null } | null;
        lastSuccessAt?: number;
        attempts?: number;
        successes?: number;
        /** WS11 D4 (K3): the one-line state, worded by the box. Absent on an older box. */
        stateLine?: string;
      }
    >;
    /** WS11 D4 (K3): the worst endpoint per provider (`key` null = "Unproven"). */
    providerLines?: Record<string, { key: string | null; stateLine: string }>;
  }>;
  // WS11 D4 (K2): every Accounts row's state text / tone / control / register
  // line, computed on the box.
  accountsRowStates(): Promise<AccountsRowStates>;
  // BET-1537 (S5): "Send probe" on a custom endpoint row — force a health
  // probe against one endpoint key now. `message` is a factual row string and
  // is NEVER empty — the control reports both outcomes.
  accountsEndpointProbe(endpointKey: string): Promise<{
    ok: boolean;
    outcome: string | null;
    message: string;
  }>;
  // ---- Multi-account & seats (spec 2026-10-08 §8, contract v2) ----
  // Views only — no credential ever crosses these. A mutation answers the
  // refreshed ProviderView, or `{error}` carrying a class-1 safe code (the
  // renderer maps each code to a sentence; see accountsErrorMessage).
  accountsList(): Promise<{ providers: ProviderView[] }>;
  accountsSetMode(input: { provider: SeatProviderId; mode: "auto" | "manual" }): Promise<ProviderViewResult>;
  accountsSetActive(input: { provider: SeatProviderId; seatId: string }): Promise<ProviderViewResult>;
  accountsRename(input: {
    provider: SeatProviderId;
    kind: "account" | "seat";
    id: string;
    label: string;
  }): Promise<ProviderViewResult>;
  accountsAddSeat(input: {
    provider: SeatProviderId;
    accountId?: string;
    label?: string;
    /** Same id twice = one sign-in (≤ 64 chars). */
    requestId?: string;
  }): Promise<AddSeatResult>;
  accountsSeatStatus(input: { seatId: string }): Promise<SeatStatusResult>;
  accountsAddSeatConfirm(input: { seatId: string; newAccount: boolean }): Promise<ProviderViewResult>;
  accountsCancelSeat(input: { seatId: string }): Promise<{ ok: boolean }>;
  accountsResignSeat(input: { provider: SeatProviderId; seatId: string }): Promise<ResignSeatResult>;
  accountsResignStatus(input: { flowId: string }): Promise<ResignStatusResult>;
  accountsResignCancel(input: { flowId: string }): Promise<{ ok: boolean }>;
  accountsRemoveSeat(input: { provider: SeatProviderId; seatId: string }): Promise<ProviderViewResult>;
  accountsSessionSeat(input: { sessionId: string }): Promise<SessionSeat | null>;
  // `accounts.updated` / `accounts.moved` bus events (hints; refetch the views).
  // No-op on the preload bridge and on demoApi (Proxy fallback).
  onAccountsUpdated(cb: (payload: AccountsUpdatedPayload) => void): () => void;
  onAccountsMoved(cb: (payload: AccountsMovedPayload) => void): () => void;
  // BET-1249: the provider-agnostic model catalogue for the "Models we
  // couldn't identify" block — resolve opaque endpoint ids and typeahead over
  // every known model. `supported:false` when the box has no catalogue yet
  // (never thrown). Entries are the same shape modelIdentity consumes.
  opencodeModelCatalog(): Promise<{
    supported: boolean;
    size: number;
    entries: ModelCatalogEntry[];
  }>;
  opencodeDefaultModel(): Promise<{ providerID: string; modelID: string } | null>;
  opencodeGetProviders(): Promise<ProviderEndpoint[]>;
  opencodeSetProviders(ops: {
    upsert?: ProviderInput[];
    remove?: string[];
  }): Promise<{ ok: boolean; error?: string }>;
  opencodeDiscoverModels(baseURL: string, apiKey: string): Promise<DiscoverResult>;
  opencodeGetSubagents(): Promise<SubagentDef[]>;
  opencodeSetSubagents(ops: {
    upsert?: SubagentInput[];
    remove?: string[];
  }): Promise<{ ok: boolean; error?: string }>;
  // BET-949: the session's active agent (e.g. "plan"), or null when absent /
  // unknown. Seeds the plan-mode toggle before the honesty sync's first event.
  opencodeSessionAgent(sessionId: string): Promise<string | null>;
  // BET-123: reconcile configured agent blocks against the model list +
  // deactivated set; returns the resulting SubagentDef[].
  opencodeSyncSubagents(input: {
    models: OpencodeModel[];
    deactivated: string[];
    // BET-1139: "providerID/modelID" deprecated-model opt-ins — a deprecated
    // model is only auto-registered as a subagent when present here.
    optIn?: string[];
  }): Promise<SubagentDef[]>;
  opencodeRestart(): Promise<void>;
  opencodeVcsBranch(directory?: string): Promise<string | null>;

  // Session management.
  opencodeListSessions(directory?: string): Promise<OpencodeSessionListItem[]>;
  opencodeForkSession(input: {
    sessionId: string;
    sessionName: string;
    windowName: string;
    cwd: string;
    messageID?: string;
  }): Promise<{ newSessionId: string; projects: Project[] }>;
  opencodeCompactSession(sessionId: string): Promise<void>;
  // BET-421: bare session lifecycle for the ephemeral onboarding verifier.
  // create makes a fresh opencode session in `directory` (no tmux window,
  // no project); deleteRaw drops it by id alone. Together they let the
  // verifier probe the box and leave nothing behind.
  opencodeCreateEphemeralSession(input: {
    directory: string;
    title?: string;
  }): Promise<{ ok: boolean; sessionId?: string; error?: string }>;
  opencodeDeleteSessionRaw(sessionId: string): Promise<{ ok: boolean }>;

  // Scheduled prompts (manta-server owned; desktop reaches it over -L 18787).
  scheduleList(sessionId?: string): Promise<ScheduledJob[]>;
  scheduleDelete(id: string): Promise<{ deleted: boolean }>;
  // BET-739: create a one-shot job from the renderer (the usage "remind me /
  // keep going at reset" actions). Same store/poller as the AI `schedule` tool.
  // The renderer hands over the ABSOLUTE instant (`fireAt`, epoch ms) and the
  // box renders the cron itself — so the schedule fires in the user's real
  // time, in the box's timezone, with no timezone crossing the wire.
  scheduleCreate(input: {
    fireAt: number;
    prompt: string;
    recurring?: boolean;
    label?: string;
    sessionID: string;
    directory?: string;
    kind?: "prompt" | "notify";
  }): Promise<{ ok: boolean; job?: ScheduledJob; error?: string }>;

  // Routines (manta-server owned; spec 2026-10-30-routines-design.md §5.1).
  routinesSummary(): Promise<RoutinesSummary>;
  routinesGet(id: string, opts?: { beforeSeq?: number; findingsOnly?: boolean }): Promise<RoutineDetail>;
  routinesCreate(input: RoutineInput): Promise<Routine>;
  routinesUpdate(id: string, patch: Partial<RoutineInput>): Promise<Routine>;
  routinesDelete(id: string): Promise<{ deleted: boolean }>;
  routinesRunNow(id: string): Promise<{ run: RoutineRun; alreadyQueued: boolean }>;
  routinesRunGet(runId: string): Promise<{ run: RoutineRun; routine: Routine; prevRunId: string | null; nextRunId: string | null }>;
  routinesMarkRead(runIds: string[] | "all"): Promise<{ updated: number }>;
  routinesMemorySet(id: string, text: string): Promise<{ ok: true }>;
  routinesKeepInSidebar(runId: string): Promise<{ tmuxSession: string; windowIndex: number; sessionID: string }>;
  routinesConvertPreview(followupId: string): Promise<{ instructions: string; memory: string; rewritten: boolean }>;
  routinesConvertCommit(followupId: string, input: RoutineInput & { memory: string }): Promise<Routine>;
  routinesMoveToChat(id: string, target: RoutineMoveTarget): Promise<{ routine: Routine; followup: FollowupRow }>;
  routinesMoveBack(id: string): Promise<Routine>;
  /** The box published a routines change hint (`{kind:"routines.updated"}`); refetch. */
  onRoutinesUpdated(cb: (p: RoutinesUpdatedPayload) => void): () => void;

  // Subscription plan usage (manta-server owned; BET-737). Read-only —
  // snapshots are produced by the box's usage poller (src/server/usage.mjs),
  // never written through this channel. NOT the context-window indicator.
  usageList(): Promise<UsageSnapshot[]>;
  // Usage-limit stopped conversations (BET-1047). list reads the durable
  // box-side record; arm/disarm mark a conversation for (or against) resume;
  // stampLastLooked records when the modal was last closed so "new" badges
  // clear. All mutate the SAME record the indicator + markers read, so they
  // refresh immediately without caching in renderer state.
  usageStoppedList(): Promise<StoppedListResult>;
  usageStoppedArm(conversation: string): Promise<void>;
  usageStoppedDisarm(conversation: string): Promise<void>;
  usageStoppedStampLastLooked(): Promise<void>;
  // WS09: box-computed resume screen view + apply (arm/disarm in one call).
  usageStoppedView(): Promise<UsageResumeView>;
  usageStoppedApply(input: UsageResumeApplyInput): Promise<UsageResumeApplyReply>;
  // WS09: box-computed 90% / limit alerts (snapshot + `usage.alert` frames).
  usageAlerts(): Promise<UsageAlertsList>;
  usageRemindAtReset(input: { key: string; sessionID: string }): Promise<UsageRemindReply>;
  onUsageAlert(cb: (payload: UsageAlertFrame) => void): () => void;
  // WS09: box-owned models table / picker / writes (replaces the client-side
  // config read-modify-write). `models.updated` is a hint frame — refetch.
  modelsTable(): Promise<ModelsTableResult>;
  modelsPicker(): Promise<ModelsPickerResult>;
  modelsSetDefault(input: { key: string | null }): Promise<ModelsWriteReply>;
  modelsSetMain(input: { key: string; on: boolean }): Promise<ModelsWriteReply>;
  modelsSetSub(input: { key: string; on: boolean }): Promise<ModelsWriteReply>;
  modelsRetrySubSync(): Promise<ModelsWriteReply>;
  modelsOptIn(input: { keys: string[] }): Promise<ModelsWriteReply>;
  modelsSetOverride(input: {
    key: string;
    fields: { name?: string; description?: string; context?: string };
  }): Promise<ModelsWriteReply>;
  modelsUnidentified(): Promise<UnidentifiedList>;
  modelsDeclare(input: ModelsDeclareInput): Promise<ModelsDeclareReply>;
  modelsSetPrice(input: ModelsSetPriceInput): Promise<ModelsSetPriceReply>;
  onModelsUpdated(cb: (payload: Record<string, never>) => void): () => void;

  // Session progress (manta-server owned, BET-790). Reads the durable
  // "where are we right now" record for a session, written by the AI's
  // `progress_report` opencode tool. The renderer's job card also gets the
  // child's progress on the delegate job object.
  progressGet(sessionId?: string): Promise<ProgressRecord | null>;
  // BET-791: the box publishes a `progress.updated` hint ({sessionID}) on the
  // /events bus whenever a session's record is written or cleared. Subscribers
  // refetch progressGet() — the payload carries no record. No-op on the
  // preload bridge and on demoApi (Proxy fallback returns a no-op
  // unsubscribe).
  onProgressUpdated(cb: (payload: { sessionID?: string }) => void): () => void;
  // BET-738: the box publishes a `usage.updated` bus event whenever the
  // poller's serialized snapshot set actually changes. Unlike
  // onDelegateUpdated's hint-only payload, this one carries the FULL current
  // UsageSnapshot[] — subscribers apply it straight to the store, no
  // refetch. No-op on the preload bridge and on demoApi (Proxy fallback
  // returns a no-op unsubscribe).
  onUsageUpdated(cb: (payload: { snapshots: UsageSnapshot[] }) => void): () => void;
  // BET-1047: the box publishes `usage-stopped.updated` ({conversation}) on
  // the /events bus whenever the stopped record changes (enrol / arm / disarm
  // / ran / last-looked). Subscribers refetch usageStoppedList() — the payload
  // is a hint, not the record. No-op on the preload bridge and on demoApi.
  onUsageStoppedUpdated(cb: (payload: { conversation?: string }) => void): () => void;

  // Per-session model prefs (BET-1279). Durable box-side record of the
  // per-conversation model selection + recent choices. get reads the whole
  // { sessions, recents }; set upserts/deletes a session's selection and/or
  // replaces recents; seed is the one-shot non-destructive migration. All
  // mutate the SAME store the composer reads, so every device agrees.
  modelPrefsGet(): Promise<ModelPrefsState>;
  modelPrefsSet(input: ModelPrefsSetInput): Promise<void>;
  modelPrefsSeed(input: ModelPrefsSeedInput): Promise<void>;
  // BET-1279: the box publishes `model-prefs.updated` ({sessionId}) on the
  // /events bus whenever the store changes. The payload is a hint only —
  // subscribers refetch modelPrefsGet(). No-op on the preload bridge and on
  // demoApi (Proxy fallback returns a no-op unsubscribe).
  onModelPrefsUpdated(cb: (payload: { sessionId?: string }) => void): () => void;

  // App-control (BET-840/841). The box publishes ONE `appControl` bus kind
  // with an `action` discriminator (switch-model / rename-session /
  // compact-session); the desktop subscribes here once and switches on
  // `action`. No-op on the preload bridge and on demoApi (Proxy fallback
  // returns a no-op unsubscribe).
  onAppControl(cb: (payload: AppControlPayload) => void): () => void;

  // Auto-handoff (spec §15). All eight are `/rpc` channels, implemented once on
  // the box next to the REST routes. rpc errors reject with the box's error
  // code as the message (`busy`, `not_ready`, `already_started`, `expired`, …).
  handoffCreate(input: HandoffCreateInput): Promise<{ handoff: HandoffRecord }>;
  handoffList(input: { sessionId: string }): Promise<HandoffSessionInfo>;
  handoffGet(input: { id: string }): Promise<{ handoff: HandoffRecord }>;
  handoffStart(input: HandoffStartInput): Promise<{ handoff: HandoffRecord }>;
  handoffRetry(input: { id: string }): Promise<{ handoff: HandoffRecord }>;
  /** Re-write a ready/failed handoff in the session itself (the expensive path); only offered while `canRewrite`. */
  handoffRewrite(input: { id: string }): Promise<{ handoff: HandoffRecord }>;
  handoffDraftConsumed(input: { id: string; draftRevision: number }): Promise<void>;
  /** Dismiss a ready/failed card and stop unasked handoff proposals in its session. */
  handoffDismiss(input: { id: string }): Promise<{ handoff: HandoffRecord }>;
  /** Set one session's handoff mode (never the box default). */
  handoffSetMode(input: { sessionId: string; mode: HandoffMode }): Promise<{ mode: HandoffMode }>;
  // The box publishes `{kind:"handoff", payload}` on every record change. No-op
  // on the preload bridge and on demoApi (Proxy fallback returns a no-op
  // unsubscribe).
  onHandoff(cb: (payload: HandoffEventPayload) => void): () => void;

  // Summary model (cold-cache handoff spec Part A): the one model that reads
  // conversation text for handoffs after a long break, session titles and
  // remembered instructions. Status is computed on the box from its last
  // snapshot (fast); `set` rejects with the box's message for an unavailable model.
  summaryModelStatus(): Promise<SummaryModelStatus>;
  summaryModelSearch(input: { query: string }): Promise<{ models: SummaryModelCandidate[] }>;
  summaryModelSet(input: SummaryModelSetInput): Promise<SummaryModelStatus>;

  // Shared knowledge (spec §11.6). `knowledgeSettingsSet` rejects with the box's
  // message for an invalid value; `knowledgeUndo` returns { ok:false, reason,
  // conflictWith? } for an expected refusal.
  knowledgeSettingsGet(): Promise<KnowledgeSettings>;
  knowledgeSettingsSet(input: { patch: KnowledgeSettingsPatch }): Promise<KnowledgeSettings>;
  knowledgeChanges(input?: { cursor?: string }): Promise<KnowledgeChangesPage>;
  knowledgeUndo(input: { id: string }): Promise<KnowledgeUndoResult>;

  // Background work budget (`background:status` RPC): what background work (shared
  // knowledge + the background CTO) has used and why it is paused, if it is. The
  // settings it reads/writes go through configGet / configUpdate (`backgroundWork`).
  // Rejects with "unknown rpc channel" on an older box.
  backgroundStatus(): Promise<BudgetStatus>;

  // Inline media (BET-1148). The box publishes ONE `media` bus kind with an
  // `action` discriminator (begin / show / fail); the desktop subscribes once
  // and switches on `action`. No-op on the preload bridge and on demoApi
  // (Proxy fallback returns a no-op unsubscribe).
  onMedia(cb: (payload: MediaEventPayload) => void): () => void;

  // Inline widgets (BET-1325). The box spine publishes ONE `widget` bus kind
  // with an `action` discriminator (today `show`; future `fail`); the desktop
  // subscribes once and switches on `action`, exactly like `onMedia`.
  onWidget(cb: (payload: WidgetEventPayload) => void): () => void;

  // Secrets (manta-server owned; desktop reaches it over -L 18787). list returns
  // METADATA ONLY (never values). set carries the value renderer → box (never
  // through the AI). Agents read secrets via opencode tools, not these
  // channels.
  secretsList(sessionId?: string, all?: boolean): Promise<SecretMeta[]>;
  secretsSet(input: SecretInput): Promise<{ ok: boolean; meta?: SecretMeta; error?: string }>;
  secretsUpdate(id: string, patch: SecretPatch): Promise<{ ok: boolean; meta?: SecretMeta; error?: string }>;
  secretsSessionInfo(ids: string[]): Promise<Record<string, SecretSessionInfo>>;
  secretsDelete(id: string): Promise<{ deleted: boolean }>;

  // Inbound webhooks (manta-server owned; desktop reaches it over -L 18787).
  // list returns METADATA ONLY (no signing secret). Creation is the AI's job
  // via the global `webhook` opencode tool, not a UI channel.
  webhookList(sessionId?: string): Promise<WebhookMeta[]>;
  webhookDelete(id: string): Promise<{ deleted: boolean }>;

  // Published serve-page registry (manta-server owned; same box, read-only).
  // Returns the box's published pages (subdomain, public url, expiry, created,
  // originating session) so the artifacts panel can render them. Pages are
  // published/stopped by the AI's `serve_page`/`stop_page` opencode tools, not
  // through any UI channel.
  servePageList(): Promise<ServedPageMeta[]>;

  // Returns the box's outbox (~/.manta-outbox) entries — files the AI dropped
  // for the user to retrieve — so the artifacts panel's Files tab can show
  // agent-pushed files alongside user uploads, scoped to `sessionId` (the
  // workspace). Read-only; entries carry an `expiresAt` TTL and are only
  // removed by the box's expiry sweep, never by a download.
  outboxList(sessionId?: string): Promise<OutboxFile[]>;
  artifactsList(opts: { sessionId: string }): Promise<ArtifactsListResult>;

  // Background delegation jobs (manta-server owned). list returns the full
  // job records (filtered by parent session when sessionId is passed; all
  // jobs when omitted — the app-level sidebar poll uses the no-arg form).
  // stop aborts the child session and marks the job `stopped`. delete removes
  // the tmux window + worktree (force:false) and drops the record; a dirty
  // worktree is refused with {ok:false, reason:"dirty"} and the record kept.
  // No create channel — jobs are started by the AI's `delegate` opencode tool.
  delegateList(sessionId?: string): Promise<DelegateJob[]>;
  delegateStart(input: DelegateStartInput): Promise<DelegateStartResult>;
  // P6: focus the job's chat window (re-created, stamped with the child session
  // id, when it was closed). The caller then selects the returned window like
  // any sidebar row; `ok:false` carries a message to show (e.g. the session is gone).
  delegateOpenSession(input: { jobId: string }): Promise<
    { ok: true; tmuxSession: string; windowIndex: number } | { ok: false; error: string }
  >;
  delegateStop(id: string): Promise<{ ok: boolean; error?: string; reason?: string }>;
  /** A task the user paused starts again; a full box answers `{ ok: false, error, retriable: true }` and the task stays paused. */
  delegateResume(id: string): Promise<{ ok: boolean; error?: string; retriable?: boolean }>;
  delegateDelete(id: string): Promise<{ ok: boolean; error?: string; reason?: string }>;
  // BET-418 §A pre-flight approval: the renderer polls pending approvals for
  // the viewed parent session and shows ONE approval card before the job is
  // created. approve carries optional edited tools; decline cancels.
  delegatePendingApprovals(sessionId?: string): Promise<DelegateApproval[]>;
  // `error` (with ok:false) = the box refused the rules; the approval stays pending.
  delegateApprove(id: string, tools?: DelegateApprovalTool[]): Promise<{ ok: boolean; error?: string }>;
  // WS02: is this session a read-only background job, and the bar's copy (the box decides).
  delegateJobForSession(sessionId: string): Promise<DelegateJobForSession>;
  delegateDecline(id: string): Promise<{ ok: boolean }>;
  // Agents, Phase 1.
  agentsList(): Promise<AgentInfo[]>;
  agentsAutonomyGet(): Promise<AutonomySettings>;
  agentsAutonomySet(input: AgentAutonomy): Promise<AutonomySettings>;
  agentsCreate(input: AgentCreateInput): Promise<AgentInfo>;
  agentsDispatch(input: AgentDispatchInput): Promise<{ jobId: string }>;
  /** Opens an agent's conversation in a window: `sessionId` names one of its conversations; none → its current one (or a first). */
  agentsOpenChat(input: { slug: string; sessionId?: string }): Promise<{ tmuxSession: string; windowIndex: number }>;
  /** One field of an agent saved from its profile, through the change flow. `waiting`: an isolation raise, which waits for a click in Needs you. */
  agentsSettingsSet(input: { slug: string; field: AgentSettingsField; value: string | null }): Promise<{ outcome: "saved" | "waiting" | "unchanged"; change: AgentChange | null }>;
  /** New conversation: a new session for the agent in a window — the one carrying `fromSessionId` (re-stamped), else a new one. The old conversation stays listed. */
  agentsClearChat(input: { slug: string; fromSessionId?: string }): Promise<{ sessionId: string; windowIndex: number }>;
  /** Each agent's current (recorded) conversation, slug → session id. */
  agentsChats(): Promise<Record<string, string>>;
  /** Every conversation of every agent, newest first; `lines` adds each one's last line. An older box has no such channel. */
  agentsConversations(input?: { lines?: boolean }): Promise<{ conversations: AgentConversation[] }>;
  /** Delete a whole conversation: its live part (`sessionId`) and every earlier part of its handoff chain; their windows are closed. `earlierParts` is the number the user confirmed: another number than the chain's, or none, and the box refuses and deletes nothing. A part that can't be deleted stays listed and is named in `failed`. */
  agentsDeleteConversation(input: { slug: string; sessionId: string; earlierParts: number }): Promise<{ deleted: string[]; failed: Array<{ id: string; title: string; live: boolean; error: string }>; windowsClosed: number }>;
  /** The models an agent may be pinned to (the Model select), "provider/model" keys; empty when the box can't tell. */
  agentsApprovedModels(): Promise<string[]>;
  // Agents, Phase 4: Manta's proposed / applied agent changes (the card). Errors are thrown sentences.
  agentsChangeFor(input: { sessionID: string; messageID: string; callID: string }): Promise<AgentChange | null>;
  agentsChangeApply(id: string): Promise<AgentChange>;
  agentsChangeDiscard(id: string): Promise<AgentChange>;
  agentsChangeUndo(id: string): Promise<AgentChange>;
  /** Phase 5A: the records an Architect job proposed (its delegate job id, never the child session id). */
  agentsChangesForJob(jobId: string): Promise<AgentChange[]>;
  /** Bus kind `agentChange`, published after every persisted transition (a hint: refetch). */
  onAgentChange(cb: (p: AgentChangeEvent) => void): () => void;
  // Agent screens (docs/superpowers/specs/2026-11-26-agents-screens.md §6.2). Every call takes one object; a refusal is a
  // thrown sentence. An older box answers "unknown rpc channel" — callers say "update the box".
  /** Open questions of running tasks: one chat's (`sessionID`) or every chat's (no argument). */
  agentsQuestions(input?: { sessionID?: string }): Promise<TaskQuestion[]>;
  agentsQuestionAnswer(input: { id: string; answers: string[][] }): Promise<TaskQuestion>;
  agentsQuestionDismiss(input: { id: string }): Promise<TaskQuestion>;
  agentsNeedsYou(): Promise<NeedsYou>;
  /** The Fleet page: what is in progress or paused by the user, and what ended today (Fleet redesign 2026-11-28). */
  agentsTasks(): Promise<FleetTasks>;
  /** The Projects page's refresh icon: rewrite one project's summary now (skips the 15-minute wait). Resolves when the write has settled. */
  agentsProjectSummaryRefresh(input: { slug: string }): Promise<ProjectSummaryRefreshResult>;
  agentsReviewDone(input: { jobId: string }): Promise<{ ok: true }>;
  agentsFleet(): Promise<AgentFleet>;
  agentsFleetSeen(): Promise<{ ok: true }>;
  agentsProfile(input: { slug: string }): Promise<AgentProfile>;
  /** The agent's change records, newest first, at most 50. */
  agentsHistory(input: { slug: string }): Promise<AgentChange[]>;
  agentsChangeRestore(input: { id: string }): Promise<AgentChange>;
  agentsSeatAdd(input: { slug: string; project: string; brief?: string }): Promise<AgentSeat>;
  agentsSeatSet(input: { slug: string; project: string; brief: string }): Promise<AgentSeat>;
  agentsSeatRemove(input: { slug: string; project: string }): Promise<{ ok: true }>;
  agentsRefreshSet(input: { slug: string; enabled: boolean }): Promise<AgentProfile["refresh"]>;
  /** The library entries a task found or saved, plus the basis of its proposals. */
  agentsTaskResearch(input: { jobId: string }): Promise<AgentProfile["research"]>;
  /** The registry's projects, for "Add a seat". */
  agentsProjects(): Promise<{ slug: string; name: string }[]>;
  /** Architect v2 Stage 1: a trial run of a drafted agent — its cases and what each did (never a transcript). */
  agentsTrial(input: { id: string }): Promise<AgentTrial>;
  /** One trial case's redacted transcript, 20 000 characters from `offset`; `nextOffset` is null at the end. */
  agentsTrialTranscript(input: { id: string; case: string; offset?: number }): Promise<{ text: string; nextOffset: number | null }>;
  /** One file of a change record from its snapshots (`path` as in the record's bundles, e.g. "skills/<name>/run.sh"); null = the file didn't exist there. */
  agentsChangeFile(input: { id: string; path: string }): Promise<{ before: string | null; after: string | null; truncated?: boolean }>;
  /** Architect v2 Stage 3: take back one rule an agent learned (`id` = `lr_…`); the answer is the change record that removed it. Its words won't produce it again. */
  agentsLearnedUndo(input: { slug: string; id: string }): Promise<AgentChange>;
  /** The offers stored for one chat (pending and answered, oldest first). Read on chat open and on every reconnect; the bus kinds are only hints. */
  agentsSuggestions(input: { sessionId: string }): Promise<{ offers: AgentSuggestion[] }>;
  /** The card is on screen: stored once (first call wins). */
  agentsSuggestionSeen(input: { id: string; sessionId: string }): Promise<{ ok: true; seenAt: string } | { ok: false; error: string }>;
  /** The user's answer. First answer wins; a repeat returns `already`. */
  agentsSuggestionAct(input: { id: string; action: AgentSuggestionAction }): Promise<AgentSuggestionActResult>;
  /** Bus kinds `agentSuggestion` and `agentSuggestion.resolved` (hints: re-read the chat's offers). */
  onAgentSuggestion(cb: (p: AgentSuggestionEvent) => void): () => void;
  /** Settings → Research sources: the box-wide ordered list (built-ins and the user's own) and the migration's notices. */
  researchSourcesList(): Promise<ResearchSourcesList>;
  /** Save the WHOLE ordered list. A refusal is returned (`{ ok:false, error, id? }`), never thrown. */
  researchSourcesSave(input: { sources: ResearchSourceInput[] }): Promise<ResearchSourcesSaveResult>;
  /** Try a saved source (`id`) or the add form's unsaved one (`source`) with `query` (default "test"). Nothing is stored. */
  researchSourcesTest(input: { id?: string; source?: ResearchSourceInput; query?: string }): Promise<ResearchSourcesTestResult>;
  /** Bus kind `taskQuestion`: a question was asked, answered, dismissed or lost (a hint: refetch). */
  onTaskQuestion(cb: (p: TaskQuestionEvent) => void): () => void;
  /** Bus kind `agentFleet`: jobs, changes, seats or questions changed (a hint: refetch, debounced). */
  onAgentFleet(cb: () => void): () => void;
  // BET-414: the box publishes a `delegate.updated` bus event whenever a job's
  // status/activity changes (created, running, finished, stopped, deleted). The
  // sidebar subscribes so a new job nests under its parent within ~1s instead
  // of waiting for the 30s jobs poll. The payload mirrors the bus event
  // ({ id, status, activity? }); subscribers typically just refetch
  // delegateList() — the payload is a hint, not the full record. No-op on the
  // preload bridge (used only pre-pairing, when no jobs exist) and on demoApi
  // (Proxy fallback returns a no-op unsubscribe).
  onDelegateUpdated(
    // `view`: the job's progress view (DelegateJobProgressView) on a box that computes one; validated by the client.
    cb: (payload: { id: string; status: string; activity?: string; view?: unknown }) => void,
  ): () => void;

  // APNs native-push registration (BET-181). The native iOS app calls this on
  // startup (after permission grant) with the device APNs token. The server
  // upserts it into the apns-tokens registry (de-dupes on token value).
  // Returns { ok, count }.
  pushRegisterApns(token: string): Promise<{ ok: boolean; count: number }>;

  // Auto-update (desktop-only). Main checks for updates on launch and pushes
  // updateAvailable / updateDownloaded events to the renderer. The renderer
  // calls autoUpdateDownload to trigger a manual download, or
  // autoUpdateInstall to restart and install a downloaded update.
  autoUpdateDownload(): Promise<void>;
  autoUpdateInstall(): Promise<void>;
  // Check on demand and RESOLVE with the verdict — the "Check for updates"
  // button in Settings → About. Distinct from the event subscriptions below
  // because a button needs to be able to say "up to date": the events can only
  // report the positive case. Never rejects; a failed check resolves with
  // `error` set so the caller renders a reason instead of a dead spinner.
  // `supported:false` on mobile/web and in an unpacked dev build.
  autoUpdateCheck(): Promise<DesktopUpdateCheck>;
  // Download progress (0-100) for a manual download. Desktop-only; the httpApi
  // shim returns a no-op unsubscribe on mobile.
  onAutoUpdateProgress(cb: (p: { percent: number }) => void): () => void;
  onAutoUpdateAvailable(
    cb: (info: { version: string; releaseName?: string; releaseNotes?: string }) => void,
  ): () => void;
  onAutoUpdateDownloaded(
    cb: (info: { version: string; releaseName?: string; releaseNotes?: string }) => void,
  ): () => void;
  // Fires only for TERMINAL update failures (integrity / permission). Transient
  // network errors are filtered out in main — see src/shared/updateError.mjs.
  // `message` is user-facing copy; `raw` is the underlying updater message.
  onAutoUpdateError(cb: (info: { message: string; raw: string }) => void): () => void;

  // BET-365 / BET-357 §1 — user-initiated reconnect. The events WebSocket
  // auto-reconnects on its own exponential backoff; this method is the manual
  // "Retry now" trigger wired into the ReconnectingBanner. Calling it resets
  // the backoff attempt counter and the total-window deadline, then opens the
  // socket immediately. Safe to call from any state (connected → no-op,
  // reconnecting → jump the queue, closed → re-arm from scratch).
  connectionRetryNow(): void;

  // Typeahead sources.
  // P1: `directory` (the session's) lists that project's own commands and lets
  // the box mark the ones that always run in the background (`background`).
  opencodeCommands(opts?: { directory?: string }): Promise<OpencodeCommand[]>;
  opencodeAgents(): Promise<OpencodeAgent[]>;
  opencodeFindFiles(input: { query: string; directory: string }): Promise<string[]>;
  // BET-1023: configured opencode references (GET /api/reference) + the
  // writer for them (config-file edit + reload; `remove` deletes an alias).
  opencodeReferences(): Promise<OpencodeReference[]>;
  opencodeSetReferences(ops: {
    upsert?: OpencodeReferenceUpsert[];
    remove?: string[];
  }): Promise<{ ok: boolean; error?: string }>;
  // BET-698: server-side conversation search. `scope:"all"` makes the box
  // enumerate every chat window itself (`primarySessionId` = the active
  // conversation, searched first); it returns the hits grouped + labelled
  // (`groups`, always present on a current box — its absence means an older
  // box). `sessionIds` is the legacy explicit scope, kept for older desktops
  // and the CTO engine; no renderer sends it. `supported:false` = the box can't
  // search (needs the Node 24 runtime / opencode.db). `degraded:true` = the
  // search itself failed (show a failure, not "no matches"). `truncated:true` =
  // the search hit its time budget on a very large history and covers only the
  // newest matches.
  opencodeSearchMessages(input: {
    query: string;
    scope?: "all";
    primarySessionId?: string;
    sessionIds?: string[];
  }): Promise<{
    supported: boolean;
    hits: TranscriptHit[];
    groups?: TranscriptHitGroup[];
    truncated?: boolean;
    degraded?: boolean;
  }>;
  // BET-1219: read-only spend/latency ledger over opencode's store.
  // `sinceMs` filters assistant rows to time_created >= sinceMs (default 0 =
  // all). Measurement only — no routing. `supported:false` = the box can't
  // read opencode.db (needs the Node 24 runtime).
  ledgerSummary(opts?: { sinceMs?: number }): Promise<LedgerSummary | { supported: false }>;
  // BET-1333: the Optimizer's memoized read model over the ledger
  // (`optimizer:summary` RPC). No arguments. `supported:false` = the box can't
  // read opencode.db (needs the Node 24 runtime).
  optimizerSummary(): Promise<OptimizerSummary | { supported: false }>;
  // BET-1369: the Optimizer's WINDOWED consumption read (`optimizer:series`
  // RPC). The window is PER-CALL (24h/7d/30d); `optimizer:summary` remains the
  // fixed-30-day shared read whose memo must not be perturbed by the card's
  // selector. `supported:false` = the box can't read opencode.db.
  optimizerSeries(range: OptimizerRange): Promise<OptimizerSeries | { supported: false }>;
  // Sticky-trims spec §6 C1: the per-model price map the optimizer's trim gate
  // uses (`optimizer:prices` RPC), keyed "<providerID>/<modelID>" in $ per
  // million tokens. `unpriced` lists connected models that resolve to no price
  // — the optimizer will not trim them until the user declares one.
  // `supported:false` = the box can't answer (older server).
  optimizerPrices(): Promise<OptimizerPricesResult | { supported: false }>;
  // Sticky-trims spec §6 C6: declare a model's price (opencode's own
  // `provider.<id>.models.<id>.cost`), $ per million tokens. input + output
  // are required; cache fields optional. Resolves {ok:false,error} on a
  // rejected write — callers must show it.
  opencodeSetModelCost(args: ModelCostArgs): Promise<{ ok: true } | { ok: false; error: string }>;

  // Slash-command execution.
  opencodeRunCommand(input: {
    sessionId: string;
    command: string;
    arguments: string;
    model?: PromptModel;
    agent?: string;
    attachments?: PromptAttachment[];
    // K1: see opencodePrompt's `opts.delivery`.
    delivery?: OpencodeDelivery;
    // N2/P5: run in its own background session, without this chat's history; the
    // result comes back to this conversation. Refused for the CTO conversation
    // and for names that are not an opencode command or skill. A Manta-wrapped
    // run resolves `{ jobId }` once its job exists and the launch reached
    // `running` or `uncertain` (an uncertain launch still resolves); an
    // always-background command (N3) resolves void; definite refusals reject.
    background?: boolean;
  }): Promise<void | { jobId: string }>;

  // /clear: create new opencode session in same dir, re-stamp tmux window.
  opencodeClearSession(input: {
    sessionName: string;
    windowIndex: number;
    cwd: string;
    title: string;
  }): Promise<{ newSessionId: string; projects: Project[] }>;

  // Auto-rename: generate a short title via a throwaway opencode session.
  // Returns the RAW model reply ("" on timeout/failure); caller sanitizes.
  // `sessionId` is the chat window's opencode session: the box resolves which
  // model writes the title from it (Summary model, else that session's own).
  opencodeGenerateTitle(input: { directory: string; instruction: string; sessionId: string }): Promise<string>;

  // Subscription provider auth (BET-308 / BET-309): a single discriminated
  // channel that drives the connect/disconnect UI for Claude, Codex, and
  // Kimi. Action discriminated union; see OpencodeProviderAuthRequest in
  // src/shared/types.ts. The `key` action carries an API-key secret
  // renderer → box; the server writes it to opencode's auth store and
  // never echoes it back, not in the return value and not in any log line.
  opencodeProviderAuth(req: OpencodeProviderAuthRequest): Promise<OpencodeProviderAuthResult>;

  // BET-354: cancel an in-flight Claude login session. Drops the
  // server-side metadata; the renderer is responsible for the matching
  // ptyKill(sessionKey). Both calls together release the full session so
  // a fresh start can register under the SAME name.
  claudeLoginCancel(sessionKey: string): Promise<{ ok: boolean }>;
  // BET-421 §E: is the `claude` CLI installed on the box? The connect card
  // runs the lazy installer before sign-in when it isn't.
  opencodeClaudeCliStatus(): Promise<{ installed: boolean; path: string }>;

  // Server version (BET-180): returns the manta-server's package.json version,
  // served in-process via the `server:version` RPC channel (no HTTP round
  // trip). Used by MobileSettings to render "Server vX.Y.Z" under the URL
  // field. Display-only — gating / banner logic lands later.
  //
  // Response also carries `minClient` (BET-225 stage 2 server side): the
  // oldest desktop/mobile client version the current server RPC contract
  // still supports, exported as `MIN_CLIENT` from src/server/version.mjs.
  // The renderer's version-skew guard (BET-225 stage 3 Part C) reads both
  // fields off this single response to decide whether to render the
  // non-dismissible "outdated" banner — no parallel endpoint, no second
  // poll. The interface keeps `version` as the primary field for the
  // BET-180 callers (MobileSettings); new consumers should destructure
  // both.
  //
  // BET-428: response also carries `opencodeVersion` — the pinned OpenCode
  // version the box's release ships (the same string as `/api/version`'s
  // `opencode.version`). Rendered alongside the desktop + server versions in
  // this single round-trip — no new IPC channel.
  getServerVersion(): Promise<{ version: string; minClient: string; opencodeVersion: string; capabilities?: string[] }>;
  // GET /api/version — the capability read (master D25/D1). Unlike the
  // `server:version` RPC it is upgrade-exempt, so it still answers while the box
  // migrates. A body without `capabilities` is an older box (an empty set); a
  // rejection means "could not ask", never "old box".
  apiVersion(): Promise<{ version: string; minClient: string; opencodeVersion: string; capabilities?: string[] }>;
  // "What's new" (spec 2026-11-03-whats-new-modal): the server's own changelog,
  // newest first (at most 10 entries) plus its id, which keys the device's
  // acknowledgements. An older server has no such channel and the call rejects.
  serverChangelog(): Promise<ServerChangelog>;

  // Client version (BET-225 stage 3): returns the desktop app's own version
  // via Electron's `app.getVersion()`. Combined with the server's
  // `minClient` (also from getServerVersion → the response carries both
  // `version` and `minClient` after BET-225 stage 2) by isClientTooOld() to
  // decide whether to render the non-dismissible skew banner. On mobile/web
  // (no Electron preload) httpApi returns a baked-in fallback so the call
  // never rejects — a missing client version means no skew check, never a
  // crash.
  getClientVersion(): Promise<{ version: string }>;

  // Server-update apply (BET-225 stage 3): triggers the box's
  // `scripts/self-update.sh` (git fetch + reset --hard origin/main, or the
  // packaged-install tarball path, + npm ci --omit=dev + systemctl --user
  // restart manta-server). The server returns immediately (fire-and-forget);
  // the restart will kill the process mid-run so a caller awaiting past the
  // RPC send may never see a response. BET-640: the RPC now watches the
  // spawned updater for its early failures and resolves `{ ok:false, error }`
  // when the updater exits non-zero before reaching the restart, `{ ok:true }`
  // otherwise (still-running at the watch window = it reached the restart).
  // Mirror of the desktop `opencode:restart` action — fixed-argv execFile,
  // no injection surface, no caller-supplied input.
  serverUpdateApply(): Promise<{ ok: boolean; error?: string }>;

  // Server-update check on demand: runs the box's update poller's own tick
  // right now and resolves with its verdict. Behind Settings → About's "Check
  // for updates" button, and called once when the desktop connects so a box
  // release is noticed on app open instead of up to a poll interval later.
  // Reuses the poller's tick, so a manual check that finds an update also
  // raises the normal banner (deduped per version) and the two can never
  // report different things.
  serverUpdateCheck(): Promise<ServerUpdateCheck>;

  // Single-CLI update (BET-1162, server half; consumed by BET-1159): upgrade
  // exactly ONE installed box CLI (opencode / claude / codex / kimi) by catalog
  // id. Reuses the cached CLI detector and the shared runUpgrade spawn — no new
  // detection or upgrade mechanism. Resolves with `{ok, before?, after?,
  // changed?, error?}` and never rejects. This is the per-row action the
  // renderer's per-row split (BET-1159) calls.
  serverCliUpdate(
    cliId: string,
  ): Promise<{
    ok: boolean;
    before?: string | null;
    after?: string | null;
    changed?: boolean;
    error?: string;
  }>;

  // Server-update available subscription (BET-225 stage 3): fires when the
  // box's server-update poller sees a newer manifest version. Mirrors the
  // desktopNotify pattern — main subscribes to manta-server's /events SSE,
  // filters on kind === "serverUpdateAvailable", and forwards via IPC. The
  // renderer's UpdateBar component renders a "Server update available:
  // {version}" bar with an "Update & restart" button that calls
  // serverUpdateApply(). Desktop-only wiring (mobile has no IPC); the httpApi
  // shim returns a no-op unsubscribe on mobile.
  onServerUpdateAvailable(
    cb: (payload: ServerUpdateAvailablePayload) => void,
  ): () => void;

  // Server-update progress subscription. While `scripts/self-update.sh` runs
  // on the box, the server tails its log and republishes each `MANTA_PROGRESS
  // <step>/<total> <label>` marker as a `serverUpdateProgress` bus event. The
  // renderer's UpdateBar renders a determinate progress bar from these so the
  // user sees the update advancing instead of a frozen button.
  onServerUpdateProgress(
    cb: (p: { step: number; total: number; label: string }) => void,
  ): () => void;

  // ---- Box upgrade gate (OpenCode V2 cutover C4, contract K3) ----
  // `GET /api/upgrade`. Resolves `null` when the box predates the upgrade API
  // (404) — an old box is never "upgrading", so callers treat null as idle.
  // Rejects on a transport failure (box restarting) so the caller can keep
  // polling; a 401 rejects with AuthRequiredError like every other call.
  upgradeStatus(): Promise<UpgradeStatus | null>;
  // `POST /api/upgrade/retry` / `/rollback`. Never reject on a refusal or a
  // network error — the outcome comes back as `{ok:false, error}` so the gate
  // can show it next to the button that was pressed.
  upgradeRetry(): Promise<UpgradeActionResult>;
  upgradeRollback(): Promise<UpgradeActionResult>;
  // Reclaim disk space (K7). `upgradeReclaimStatus` resolves `null` when the box
  // answers 404 (it predates the route); other failures reject. `upgradeReclaim`
  // never rejects on a refusal or a network error — `{ok:false, error}` — and a
  // 401 throws AuthRequiredError, like every other call here.
  upgradeReclaimStatus(): Promise<ReclaimStatus | null>;
  upgradeReclaim(): Promise<ReclaimResult>;
  // `{kind:"upgrade"}` frames on /events: the whole K3 object on every change.
  onUpgrade(cb: (status: UpgradeStatus) => void): () => void;
  // Fires when ANY data call is answered `503 {upgrade:true}` — the box is in
  // upgrade mode and every route but /auth, /api/version, /api/upgrade*,
  // /events and /push/* is refused. Routes the user to the gate.
  onBoxUpgrading(cb: () => void): () => void;

  // Plugins (BET-189 / BET-190): read the current plugin registry the Mac
  // executor has published. Backed by GET /api/plugins/registry via the
  // `plugins:registry` RPC channel. Returns the rows verbatim — invalid
  // manifests come back with `valid: false` + an `error` string so the UI
  // can show the user why their YAML didn't load.
  pluginsRegistry(): Promise<PluginRegistryRow[]>;

  // ---- Adaptive CTO (BET-1384) ----
  // The engine publishes ONE `{kind:"ctoState"}` bus event on every change
  // (§10.1); the sidebar badge/dot, the Digest-now spinner and the tonight
  // line all render from it, with GET /api/cto/state only for initial mount.
  // No polling.
  onCtoState(cb: (state: CtoState) => void): () => void;
  // GET /api/cto/state — initial-mount read of the same shape the bus event
  // carries. Rejects with nothing on failure; the caller treats a rejection
  // as "no known state" (inert dot, no badge).
  ctoStateGet(): Promise<CtoState>;
  // --- CTO conversation (P3a3, spec §3.1 + §8.3) — the four authenticated
  // `cto:conversation-*` RPC channels over the ONE composed binding+admission
  // runtime. ---
  // Open (or recover) the ONE durable CTO role session. The FIRST open
  // creates it (no model invocation); concurrent opens from desktop and
  // phone return the same binding. The server never opens it on its own.
  ctoConversationOpen(): Promise<CtoConversationOpenResult>;
  // Binding + durable admission queue projection. A pure store read: never
  // creates anything, never invokes the model; safe to poll. Clients render
  // this server-owned queue state instead of draining the queue themselves.
  ctoConversationState(): Promise<CtoConversationState>;
  // Submit a human turn. Durable + deduped by `id` (same id/same payload
  // replays return the existing record; same id/different payload is an
  // actionable error), at most one turn at a time. The server owns the
  // origin ("human"); `agent` rides a CLOSED server-side allowlist of
  // exactly one additional value — the MantaUI plan agent — so a caller may
  // request plan mode the same way an ordinary opencode:prompt already does
  // (passing the plan agent's own name as `agent`); any other value is
  // dropped and the central CTO role agent is stamped instead — the caller
  // still cannot choose an arbitrary agent (P3a3 full-parity widening item
  // 5). `attachments`/`mentions` ride a submission verbatim, hashed into the
  // same idempotency key as `text` (full-parity widening item 1-3). Throws
  // actionable errors (at-cap, stale-generation, binding-unavailable,
  // duplicate-id-different-payload).
  ctoConversationSubmit(input: {
    id?: string;
    text: string;
    expectedGeneration?: number;
    model?: PromptModel;
    attachments?: PromptAttachment[];
    mentions?: PromptAgentMention[];
    agent?: string;
  }): Promise<CtoSubmitReceipt>;
  // The EXPLICIT interruption op (submit never aborts a running turn).
  // Returns the visible request-marker status; for an `unknown` send the
  // queue stays held (barrier retained) until reconciliation proves the
  // outcome — the receipt does NOT mean the queue was released.
  ctoConversationInterrupt(input: { id: string }): Promise<CtoConversationInterruptResult>;
  // POST /api/cto/digest — joins or starts the §5.5 single-flight generation.
  // Returns `{ok:false, error}` on failure so the pane can toast the cause.
   ctoDigestNow(): Promise<{ ok: boolean; error?: string }>;
  // GET /api/cto/health — the §10.5 Health-card P1 stats (composed by the
  // engine from the ledger + budget + segment stores). Read on settings-open.
  // BET-1521: `calibration` carries the §9.5 per-class table payload for the
  // Settings → CTO read-only table (null when the store is absent or fails).
  ctoHealthGet(): Promise<{ stats: CtoHealthStat[]; calibration?: CtoCalibrationTable | null }>;
  // RPC `quota:read` — the persisted budget payload (day buckets + §11.3
  // per-provider quota cache). Read-only; feeds the Tonight's-budget card
  // (§10.5 card 3, BET-1405).
  ctoQuotaRead(): Promise<{
    days?: Record<string, { usd?: number; calls?: number } | undefined>;
    quota?: Record<
      string,
      { provider?: string; mode?: string | null; reserve?: number | null; spendable?: number | null; mape14?: number | null } | undefined
    >;
  } | null>;
  // GET /api/cto/ledger — reverse-chron Activity-ledger drill-down (A12),
  // cursor-paginated with `before` (exclusive ts) and filterable by actor/kind.
  ctoLedgerGet(opts?: {
    before?: number;
    actor?: string;
    kind?: string;
    limit?: number;
  }): Promise<CtoLedgerPage>;
  // POST /api/cto/pause — the §10.6-5 kill switch (manual "Pause everything
  // now"). Idempotent. Returns `{ok:false, error}` on failure.
  ctoPause(): Promise<{ ok: boolean; error?: string }>;
  // POST /api/cto — dispatch an existing cto tool by name through the engine
  // (read tools run confirm-free). The §11 work-lifecycle cards read through
  // it: `work_list` + `work_inspect` are pure store reads, so polling them is
  // safe and no new server surface is added. Returns the tool's own result
  // (`{ok, data}` for reads, `{ok:false, error}` on failure).
  ctoWorkRun(tool: string, args?: Record<string, unknown>): Promise<{ ok: boolean; error?: string; data?: unknown }>;
  // POST /api/cto/resume — lift the kill switch. Idempotent.
  ctoResume(): Promise<{ ok: boolean; error?: string }>;
  // POST /api/cto/cards/dismiss {id} — dismiss one open card (blocker "Dismiss").
  ctoCardDismiss(id: string): Promise<{ ok: boolean; error?: string }>;
  // GET /api/cto/digest — the view read of the latest stored digest (§5.5);
  // `{digest, stale}`. The digest section renders from this.
  ctoDigestGet(): Promise<{ digest: CtoDigest | null; stale: boolean }>;
  // GET /api/cto/cards — the open needs-you cards (§10.3). Backs the Blocker
  // section; the live count rides the ctoState bus event.
  ctoCardsGet(): Promise<{ cards: CtoCard[]; count: number }>;
  // GET /api/cto/finished — the Just-finished rail (§10.4): latest completed
  // turns (A6 one-liners) + finished CTO jobs (D21), cap 6, 24h, newest first.
  ctoFinishedGet(): Promise<{ items: CtoFinishedItem[] }>;
  // POST /api/cto/digest/opened — §14.1 per-item open/expand instrumentation.
  ctoDigestOpened(input: {
    item: string;
    expand?: boolean;
    digestId?: string | null;
  }): Promise<{ ok: boolean }>;
  // POST /api/cto/verdict — §9.5 verdict-ledger write (BET-1391). One path the
  // opencode `cto_verdict` tool and the engine both reach: appends to
  // `verdicts.json` and routes counter effects to the registered sinks.
  ctoVerdict(input: {
    subject: { type: string; id: string; class?: string; sender?: string | { sessionID: string } };
    verdict:
      | "accept"
      | "dismiss"
      | "edit"
      | "veto"
      | "expire"
      | "correct"
      | "open";
    never?: boolean;
  }): Promise<{ ok: boolean; error?: string; effects?: { success?: boolean; rejection?: boolean; access?: boolean; decay?: boolean } }>;
  // GET /api/cto/profile — the §8.5 profile & §3.2 journal drill-down render
  // model, composed server-side (Settings → Internals → Profile & rhythm).
  // Throws on failure (like ctoStateGet) — callers render the error state.
  ctoProfileGet(): Promise<CtoProfileRender>;
  // POST /api/cto/profile/edit — inline profile edit: writes a `stated` value
  // that wins over inference for that dimension (§8.5) + a `correct` verdict.
  // Resolves with the fresh render model (or `{ok:false,error}` on a 400).
  ctoProfileEdit(input: {
    dimension: string;
    value: number | string;
    label?: string;
  }): Promise<CtoProfileRender & { ok: boolean; error?: string }>;
  // POST /api/cto/profile/suppress — delete a sensitive inference: suppresses
  // that inference class for 90 days (§8.5). Resolves with the fresh render
  // model without the suppressed class.
  ctoProfileSuppress(input: { inference: string }): Promise<CtoProfileRender & { ok: boolean; error?: string }>;
  // POST /api/cto/journal/delete — §3.2 per-entry journal delete.
  ctoJournalDelete(input: { id: string }): Promise<{ ok: boolean }>;
  // GET /api/cto/facts — the Blackboard drill-down render (§10.5 row 1):
  // facts per project, active + superseded struck-through, optional
  // bi-temporal asOf. A missing project selects the first known one.
  // Throws on failure (like ctoStateGet) — callers render the error state.
  ctoFactsGet(input?: { project?: string | null; asOf?: number | null }): Promise<CtoFactsRender>;
  // GET /api/cto/facts/archive — read-only paginated archive browser (§6.3).
  ctoFactsArchiveGet(input?: { project?: string | null; before?: number | null; limit?: number }): Promise<CtoFactsArchivePage>;
  // POST /api/cto/facts/correct — the `wrong` action: queues a user
  // supersession (auto-accepted — the user is authoritative) and writes the
  // `correct` verdict on the fact's sender.
  ctoFactCorrect(input: { project: string; factId: string; statement: string }): Promise<{
    ok: boolean;
    error?: string;
    proposalId?: string;
    queued?: boolean;
    supersededBy?: string | null;
  }>;
  // POST /api/cto/facts/pin — the `pin` action: resets the fact's access
  // clock (touchFacts, §6.4).
  ctoFactPin(input: { project: string; factId: string }): Promise<{ ok: boolean; error?: string; touched?: number }>;
  // GET /api/cto/tools — the tool-integrations drill-down render (§10.5
  // row 4): registry + probes joined, plus the never list.
  // Throws on failure (like ctoStateGet) — callers render the error state.
  // Read-only by design: a tool is granted by adding its key to the secret
  // store and revoked by deleting it, so there is no per-tool action here.
  ctoToolsGet(): Promise<CtoToolsRender>;
  // POST /api/cto/facts — §8.2 fact proposal. Used by the decision-card
  // `record-decision` option executor: writes a `decision` fact from the card
  // payload through the gatekeeper so it is a first-class, supersedable fact.
  ctoFact(input: {
    project?: string | null;
    kind?: string;
    statement: string;
    refs?: string[];
    valid_until?: string | null;
    supersedes?: string | null;
  }): Promise<{ ok: boolean; error?: string }>;
  // GET /api/cto/suggest/held — §14.3 silence audit: the held (silent-log)
  // suggestion rows the monthly digest's "I held back N items — review?"
  // aside links to. Reverse-chron, cursor + limit optional.
  ctoHeldList(input?: {
    before?: number;
    limit?: number;
  }): Promise<{ rows: CtoHeldRow[]; count: number }>;
  // POST /api/cto/suggest/held — a judgment on a held suggestion through the
  // B3 verdict route (accept → success/access, dismiss → rejection).
  ctoHeldVerdict(input: {
    id: string;
    verdict: "accept" | "dismiss";
    never?: boolean;
  }): Promise<{ ok: boolean; error?: string }>;
  // GET /api/cto/tonight — BET-1419 (§10.4/§11.4): tonight's queue + the
  // window state machine's current row, for the Tonight drill-down.
  ctoTonightGet(): Promise<{ tasks: CtoTonightTask[]; window: CtoTonightWindow }>;
  // POST /api/cto/tonight — the tonight verbs: add (the queue-tonight option
  // executor), remove, reorder (PINS the order for this window), cancel
  // (Cancel tonight — veto verdict), run-now ("run now instead" override).
  ctoTonightAct(input: {
    action: "add" | "remove" | "reorder" | "cancel" | "run-now";
    task?: {
      name: string;
      prompt?: string;
      project?: string | null;
      value?: number;
      confidence?: number;
      predictedCost?: number;
      refs?: string[];
      cls?: string;
      originId?: string | null;
    };
    id?: string;
    ids?: string[];
  }): Promise<{ ok: boolean; error?: string; task?: CtoTonightTask; pinned?: string[] }>;
}

/**
 * The HONEST subset of `Api` that the Electron preload runtime actually
 * implements (`src/preload/index.ts`'s `api` object literal, exposed as
 * `window.__mantaPreload`).
 *
 * This is the KEY to the "Api type lie" (BET-733 / audit L10): `main.tsx`
 * used to cast `__mantaPreload` to the FULL `Api`, letting renderer code
 * call `window.api.<method>` for methods the preload does NOT have — a
 * compile-legal call that is `undefined` at runtime until httpApi is
 * installed post-pairing (the exact class of bug behind the dead-subscription
 * P0). Typing `__mantaPreload` as `PreloadApi` makes those missing methods a
 * compile-visible absence: anything on `PreloadApi` is guaranteed implemented;
 * anything on `Api` but absent from `PreloadApi` must go through a guard.
 *
 * Enumerated from `src/preload/index.ts`'s object literal. The preload also
 * implements methods NOT in the `Api` contract (pairing / installer / some OS
 * bridges such as `authUnpair`, `readClipboardText`, `readLocalFile`,
 * `onPairLink`, `dialogShowOpenFile`, the `installer*` family) — those are
 * reached via `window.__mantaPreload` (typed `MantaPreload` in
 * `src/renderer/preloadAccess.ts`), never through `window.api`/`Api`, so they
 * don't belong here.
 *
 * Do NOT weaken `Api` — `httpApi` must still be typecheck-enforced against the
 * FULL contract. This type only narrows what the preload bridge claims.
 */
export type PreloadApi = Pick<
  Api,
  | "configGet"
  | "authClaim"
  | "clipboardWriteText"
  | "clipboardReadImage"
  | "onScreenshotDetected"
  | "onDesktopNotify"
  | "getPathForFile"
  | "peekRemoteFile"
  | "openExternal"
  | "revealInFolder"
  | "downloadFileToDownloads"
  | "onServerUpdateAvailable"
  | "autoUpdateDownload"
  | "autoUpdateInstall"
  | "onAutoUpdateAvailable"
  | "onAutoUpdateDownloaded"
  | "onAutoUpdateError"
>;
