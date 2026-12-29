import type { FsResolveInput, FsResolveResult, FsListInput, FsListResult, FsGitStatusResult } from "./fsTypes.js";
import type {
  WorkCounts, WorkHome, WorkProject, WorkActivity, WorkActivityInput, WorkItem, NeedsContext, ArtifactsReady, ArtifactsAll, ArtifactsAllInput, ArtifactGet, ArtifactWrite, ArtifactPageShare, ArtifactFeedbackTarget, ArtifactFeedbackSent,
  WorkChangedHint, ArtifactsChangedHint, NeedsContextHint,
} from "./workTypes.js";
import type { Found, PageChange, PageChangesDoc, PageChangesHint, PageChangesWritten } from "./pageChanges.mjs";
import type { RequestCapabilities, RequestFailure, RequestRead, RequestDetailRead, RequestRef, RequestPage, RequestAnswer, RequestEvidenceItem, RequestListInput, RequestConversationInput, RequestPageInput } from "./requests.js";
import type {
  FollowupRow,
  Routine,
  RoutineDetail,
  RoutineInput,
  RoutineMoveTarget,
  RoutineRun,
  RoutineRunGet,
  RoutinesSummary,
  RoutinesUpdatedPayload,
  SendToChatInput,
  SendToChatResult,
} from "./routines.js";
import type { AskFindInput, AskFound, AsksChangedHint, AsksList } from "./askTypes.js";
import type { SandboxTime, ServersAddCommand, ServersError, ServersList, ServersRemoved, ServersSaved, TimeSteps } from "./servers.js";
import type { LimitKey } from "./limits.mjs";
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
  ProjectSummarySeenReport,
  ProjectSummarySeenResult,
  AgentProfile,
  AgentTrial,
  AgentSeat,
  ItemWaitResult,
  NeedsYou,
  TrackerItemRead,
  TaskQuestion,
  TaskQuestionEvent,
  ResearchSourceInput,
  ResearchSourcesList,
  ResearchSourcesSaveResult,
  ResearchSourcesTestResult,
  ProviderOrderList,
  ProviderOrderSaveResult,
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
  StartTarget,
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
  /** Continuous work (capture, curation), box default model. */
  paused: BudgetPaused | null;
  /** The same for shared knowledge, which has its own share. Missing from an older server. */
  knowledgePaused?: BudgetPaused | null;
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

/** `thread:get` (handoff-thread-1): the sessions that form one conversation, and what its handoff is doing. */
export interface SessionThread {
  /** The oldest session of the conversation. */
  threadId: string;
  liveSessionId: string;
  /** Oldest first, live last (at most 1000 earlier parts). */
  parts: { sessionId: string }[];
  handoff: null | { id: string; state: "suggested" | "waiting" | "running" | "failed"; paused: boolean; reason?: string };
}

export interface HandoffCreateInput {
  sessionId: string;
  trigger: "user" | "button";
  action: "suggest";
  goal?: string;
  /** Hand off by itself (once the turn under way ends) instead of showing a card to review. Send only with `handoff-run-1`. */
  start?: boolean;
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
    /** With `deleteConversation`: delete every part of a conversation that handoffs continued, not just the live one. */
    wholeThread?: boolean;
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
  // Capability `project-start-1`: which of your projects a folder is (or a project's folder), and its workspace. Creates nothing.
  projectsStartTarget(input: { project: string } | { directory: string }): Promise<StartTarget>;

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
  /** Whether a voice call can be started on this box (`voice:status`). An older box has no such channel. */
  voiceStatus(): Promise<{ available: boolean; reason?: "off" | "no_key"; language?: "fr" }>;
  /** The address of the call's WebSocket (`/voice`), signed in like `/events`. */
  voiceUrl(): string;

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
    /** A Blob (a picked File) over 16 MB is sent in pieces without being loaded whole. */
    buffer: ArrayBuffer | Blob;
    signal?: AbortSignal;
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
  // every download (outbox toast Save, inline-media preview + hover overlay)
  // funnels through this; `agentPullFile` delegates to it on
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
    // `held`: a handoff is under way and the box keeps the message for after it (`handoff-queue-1`): it is listed in the
    // pending list, not yet in a transcript. An older box answers without it.
  ): Promise<void | { held?: boolean; messageId?: string; deliveredTo?: string }>;
  // The user's Stop: ends the turn; pending steered input then runs (K5).
  opencodeAbort(sessionId: string): Promise<void>;
  // K4: the session's pending user messages — the box interpreter's snapshot.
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
  // `opts.background` marks the app's own sync (not a person's action): the box reads it on the shared pool, not the interactive lane.
  opencodePermissions(sessionId?: string, opts?: { background?: boolean }): Promise<PermissionRequest[]>;
  opencodePermissionReply(
    requestId: string,
    reply: "once" | "always" | "reject",
    sessionId?: string,
  ): Promise<void>;

  // Question tool — v2 API only. `sessionId` scopes the list the same way
  // permissions are scoped (see opencodePermissions above).
  opencodeQuestions(sessionId?: string, opts?: { background?: boolean }): Promise<QuestionRequest[]>;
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
    // `hold` (#108): present only while the provider's whole plan is held until a
    // stated reset (a "weekly limit reached" refusal); `window` is the limit it named.
    providers: Record<string, { state: string; retryInMs?: number | null; hold?: { window: string | null } }>;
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
  routinesRunGet(runId: string): Promise<RoutineRunGet>;
  routinesMarkRead(runIds: string[] | "all"): Promise<{ updated: number }>;
  routinesMemorySet(id: string, text: string): Promise<{ ok: true }>;
  routinesSendToChat(input: SendToChatInput): Promise<SendToChatResult>;
  routinesConvertPreview(followupId: string): Promise<{ instructions: string; memory: string; rewritten: boolean }>;
  routinesConvertCommit(followupId: string, input: RoutineInput & { memory: string }): Promise<Routine>;
  routinesMoveToChat(id: string, target: RoutineMoveTarget): Promise<{ routine: Routine; followup: FollowupRow }>;
  routinesMoveBack(id: string): Promise<Routine>;
  /** The box published a routines change hint (`{kind:"routines.updated"}`); refetch. */
  onRoutinesUpdated(cb: (p: RoutinesUpdatedPayload) => void): () => void;

  // The user's own servers (#486; shapes in servers.ts). A failed call answers `{ok:false, code, message}`.
  serversList(): Promise<ServersList | ServersError>;
  serversAddCommand(): Promise<ServersAddCommand | ServersError>;
  /** Answers as soon as the removal has begun; the end arrives through the list. */
  serversRemove(id: string): Promise<ServersRemoved | ServersError>;
  /** Saves one limit the user set on the page. */
  serversSetLimit(key: LimitKey, value: number, serverId?: string): Promise<ServersSaved | ServersError>;
  /** Where sandbox time goes, and one task step by step (`src/server/sandboxTime/`). */
  serversTime(): Promise<SandboxTime | ServersError>;
  serversTimeSteps(id: string): Promise<TimeSteps | ServersError>;
  /** The box published `{kind:"servers.changed"}`: read the list again. */
  onServersChanged(cb: () => void): () => void;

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

  /** handoff-thread-1: accepts any session of the conversation. */
  threadGet(sessionId: string): Promise<SessionThread>;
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
  handoffDismiss(input: {
    id: string;
    /** `false` only removes the row; unasked suggestions stay on. */
    silence?: boolean;
  }): Promise<{ handoff: HandoffRecord }>;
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
  // knowledge) has used and why it is paused, if it is. The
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
  // originating session). Pages are
  // published/stopped by the AI's `serve_page`/`stop_page` opencode tools, not
  // through any UI channel.
  servePageList(): Promise<ServedPageMeta[]>;

  // Returns the box's outbox (~/.manta-outbox) entries — files the AI dropped
  // for the user to retrieve, scoped to `sessionId` (the workspace). Read-only; entries carry an `expiresAt` TTL and are only
  // removed by the box's expiry sweep, never by a download.
  outboxList(sessionId?: string): Promise<OutboxFile[]>;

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
  /** Needs you's Open conversation for a question Manta holds: the project's designated thread, else its most recent chat with Manta (null project: the most recent anywhere), else a new one in the project. */
  agentsOpenProjectChat(input: { project: string | null }): Promise<{ sessionId?: string; tmuxSession: string; windowIndex: number }>;
  agentsOpenSessionChat(input: { sessionId: string }): Promise<{ tmuxSession: string; windowIndex: number }>;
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
  /** Needs you: answer a question the work tracker holds, right where it is listed. Exactly one of `answer` / `choice`. `holdSeq` is the token from the read; a hold that moved on is refused `STALE`. A refusal is a result (`ok: false`), a failure to reach the box throws. */
  agentsItemWaitAnswer(input: { waitId: string; holdSeq: number; answer?: string; choice?: string }): Promise<ItemWaitResult>;
  /** Needs you: "this question isn't relevant any more, stop asking it". Same token and refusals as the answer. */
  agentsItemWaitDismiss(input: { waitId: string; holdSeq: number }): Promise<ItemWaitResult>;
  /** View item: one tracked item, read-only (its why, open steps, question and last 20 events). */
  agentsTrackerItem(input: { itemId: string }): Promise<TrackerItemRead>;
  /** The Fleet page: what is in progress or paused by the user, and what ended today (Fleet redesign 2026-11-28). */
  agentsTasks(): Promise<FleetTasks>;
  /** The Projects page's refresh icon: rewrite one project's summary now (skips the 15-minute wait). Resolves when the write has settled. */
  agentsProjectSummaryRefresh(input: { slug: string }): Promise<ProjectSummaryRefreshResult>;
  /** The Projects page tells the box which summaries were on screen (a background report: 1–50 per call, at most one call every 10 s). Never shows anything and never causes a rewrite. */
  agentsProjectSummarySeen(input: { seen: ProjectSummarySeenReport[] }): Promise<ProjectSummarySeenResult>;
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
  /** The connected providers in the order Manta's own jobs follow, and the model each kind of job would use now. */
  providersOrderList(): Promise<ProviderOrderList>;
  /** Save the WHOLE order. A refusal is returned (`{ ok:false, error, stale? }`), never thrown. */
  providersOrderSave(input: { order: string[]; version?: string }): Promise<ProviderOrderSaveResult>;
  /** Settings → Research sources: the box-wide ordered list (built-ins and the user's own) and the migration's notices. */
  researchSourcesList(): Promise<ResearchSourcesList>;
  /** Save the WHOLE ordered list. A refusal is returned (`{ ok:false, error, id? }`), never thrown. */
  researchSourcesSave(input: { sources: ResearchSourceInput[]; version?: string }): Promise<ResearchSourcesSaveResult>;
  /** Try a saved source (`id`) or the add form's unsaved one (`source`) with `query` (default "test"). Nothing is stored. */
  researchSourcesTest(input: { id?: string; source?: ResearchSourceInput; query?: string }): Promise<ResearchSourcesTestResult>;
  /** Bus kind `taskQuestion`: a question was asked, answered, dismissed or lost (a hint: refetch). */
  onTaskQuestion(cb: (p: TaskQuestionEvent) => void): () => void;
  /** Bus kind `agentFleet`: jobs, changes, seats or questions changed (a hint: refetch, debounced). */
  onAgentFleet(cb: () => void): () => void;
  // Work modes (backend spec §6; capability `work-reads-1`). Every read is one /rpc call; a refusal is a thrown sentence. A box without the channel
  // answers "unknown channel" (the screens are not rendered then: see hooks/useWorkModes). They are refetched on the three hints below, never polled.
  /** The sidebar's badges and project glyphs. */
  workCounts(): Promise<WorkCounts>;
  /** The Home cards. */
  workHome(): Promise<WorkHome>;
  /** The whole Overview of one project. */
  workProject(input: { project: string }): Promise<WorkProject>;
  /** "Show all" and the time-range filter: a keyset page of the merged feed. */
  workActivity(input: WorkActivityInput): Promise<WorkActivity>;
  /** The task panel: `item` is an id, or a number (`#n` or n) with `project`. */
  workItem(input: { item: string | number; project?: string }): Promise<WorkItem>;
  /**
   * A failed task's "Run again": the box queues its run again, or for a task a conversation handed over starts its hand-off again as a new run (the failure clears once the new run exists). `queued`: the box is
   * full and the run waits for a slot. A refusal is a thrown sentence (a run is already queued or running, the task is closed, …).
   */
  workRunAgain(input: { item: string | number; project?: string }): Promise<{ ok: true; queued?: boolean }>;
  /** A failed handed-over task's "Resume": the same job, session and branch pick up where they stopped, told they were interrupted (the failure clears once the new round exists). `queued` as for `workRunAgain`. A refusal is a thrown sentence. */
  workResume(input: { item: string | number; project?: string }): Promise<{ ok: true; queued?: boolean }>;
  /** A failed task's "Drop": the box closes it as dropped ("Dropped after a failed run"). A refusal is a thrown sentence. */
  workDrop(input: { item: string | number; project?: string }): Promise<{ ok: true }>;
  /** Write: the project's Overview has been on screen. Monotonic on the box. */
  workLooked(input: { project: string; at: number }): Promise<{ lastLookedAt: number | null }>;
  /** A project's list of asks (side chats). `{enabled: false}` where it is off, and on a box without it. */
  asksList(input: { project: string }): Promise<AsksList>;
  /** Write: this finished line has been on screen. Idempotent; an open ask stays unseen. */
  asksSeen(input: { ask: string }): Promise<{ ok: true }>;
  /** The line a conversation or question card belongs to. Null when none, side chats are off, or the box hasn't got the call. */
  asksFind(input: AskFindInput): Promise<AskFound | null>;
  /** Bus kind `asks.changed`: a line of this project changed. A hint: refetch. */
  onAsksChanged(cb: (p: AsksChangedHint) => void): () => void;
  /** A decision's context (W5b; capability `needs-context-1`). `pending` = not written yet: the caller shows the fallback at once. */
  needsContext(input: { key: string }): Promise<NeedsContext>;
  artifactsReady(input?: { project?: string }): Promise<ArtifactsReady>;
  artifactsAll(input?: ArtifactsAllInput): Promise<ArtifactsAll>;
  artifactsGet(input: { id: string; markSeen?: boolean }): Promise<ArtifactGet>;
  /** Write: the primary action (Copy, Open, Download, Read) succeeded. Idempotent. */
  artifactsSeen(input: { id: string }): Promise<ArtifactWrite>;
  /** Write: Dismiss. Idempotent. */
  artifactsDismiss(input: { id: string }): Promise<ArtifactWrite>;
  /** Write: a page version's public copy (7 days). Each call makes its own link. Capability: a box that has the `page` kind. */
  artifactsSharePage(input: { id: string }): Promise<ArtifactPageShare>;
  /** Where a note about this page goes (its task, the project's chat, or a conversation). */
  artifactsFeedbackTarget(input: { id: string }): Promise<ArtifactFeedbackTarget>;
  /** Write: the note, to the task that made the page (steered while it runs, a new round once it has finished). `messageId` keeps a retry from making a second message. */
  artifactsSendFeedback(input: { id: string; text: string; messageId?: string }): Promise<ArtifactFeedbackSent>;
  /** The notes and changes the box keeps on a page, across its versions (capability `page-changes-1`). `id` is any version of the page. */
  artifactsPageChanges(input: { id: string }): Promise<PageChangesDoc>;
  /** Write: only the changes touched. A sent change is not altered and a page keeps at most 100 unsent ones: both come back in `refused`. The box gives the numbers. */
  artifactsPageChangesWrite(input: { id: string; set: PageChange[]; remove: string[] }): Promise<PageChangesWritten>;
  /** Write: the message with these changes went out. One edited since (another `rev`) stays a draft. */
  artifactsPageChangesSent(input: { id: string; sent: { id: string; rev: number }[]; line: string }): Promise<PageChangesDoc>;
  /** Write: what was measured on version `id`. The box decides each outcome. */
  artifactsPageChangesChecked(input: { id: string; results: Found[] }): Promise<PageChangesDoc>;
  /** Bus kind `page.changes`: a page's kept changes moved. A hint: refetch when `rev` is higher. */
  onPageChanges(cb: (p: PageChangesHint) => void): () => void;
  /** Bus kind `work.changed`: an item, run, mark or status of these projects (none = all) changed. A hint: refetch. */
  onWorkChanged(cb: (p: WorkChangedHint) => void): () => void;
  /** Bus kind `artifacts.changed`: an artifact of this project arrived, was seen or dismissed. A hint: refetch. */
  onArtifactsChanged(cb: (p: ArtifactsChangedHint) => void): () => void;
  /** Bus kind `needs.context`: a decision's context was written. A hint: refetch that key. */
  onNeedsContext(cb: (p: NeedsContextHint) => void): () => void;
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
  // box). `sessionIds` is the legacy explicit scope, kept for older desktops;
  // no renderer sends it. `supported:false` = the box can't
  // search (needs the Node 24 runtime / opencode.db). `degraded:true` = the
  // search itself failed (show a failure, not "no matches"). `truncated:true` =
  // the search hit its time budget on a very large history and covers only the
  // newest matches. `screenId` identifies the search screen and `screenSeq`
  // counts its searches (each higher than the last): the box drops the screen's
  // still-queued searches when one with a higher number arrives.
  opencodeSearchMessages(input: {
    query: string;
    screenId?: string;
    screenSeq?: number;
    scope?: "all";
    primarySessionId?: string;
    sessionIds?: string[];
    /** With `scope: "all"`: also search the earlier parts of each conversation. */
    thread?: boolean;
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
    // result comes back to this conversation. Refused for names that are not an opencode command or skill. A Manta-wrapped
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
  // exactly ONE installed box CLI by catalog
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

  // The box's self-update failed AFTER `serverUpdateApply` had answered ok
  // (`serverUpdateFailed` bus event); `error` is the updater log's last line.
  onServerUpdateFailed(cb: (p: { error: string }) => void): () => void;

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
