// Type-only, erased at compile time (preloadAccess.ts does the same).
import type { AskDoneMetadata, AskFromMetadata, AskMantaMetadata } from "./askTypes.js";
import type { PreflightResult, PreflightFailure } from "../main/installer/preflight.js";
import type { HostFingerprint } from "../main/installer/fingerprint.js";
import type { SshTarget } from "./sshTarget.js";

// ----- Local app config -----
// Source of truth for sessions/windows is tmux on the remote. We only persist
// per-project UI metadata locally (defaultCwd, eventually color/sort/etc).

export type ProjectMeta = {
  tmuxSession: string; // == project name (and the tmux session name on the remote)
  defaultCwd: string;
};

// A forge object reference — the minimal "what is this session about" pointer
// used by the session-link field. `repoKey` is the canonical `host/owner/repo`
// join key from src/shared/forge.mjs (`repoKey()`); `number` is GitHub
// `number` / GitLab `iid`.
export type SessionLinkRef = {
  repoKey: string;
  number: number;
};

// The link field on a session record. Either slot may be absent.
export type SessionLink = {
  issue?: SessionLinkRef;
  pr?: SessionLinkRef;
};

export type AppConfig = {
  /** How many tasks the box runs at once, in its config.json (`jobLimit.mjs`): set in Settings → Servers or by hand. */
  maxRunningJobs?: unknown;
  projects: ProjectMeta[];
  // ----- HTTP/relay transport (M6 onboarding, BET-49) -----
  // Base URL of the manta-server the desktop pairs with, e.g.
  // "http://box.example:8787" (or a relay URL later). Set during onboarding
  // step 1 (pairing) alongside boxId/boxToken. Presence of boxToken — NOT this
  // — is what flips transport mode to HTTP; this is where to reach the box.
  // Absent/empty on legacy SSH configs.
  serverUrl?: string;
  // 32-hex (128-bit) opaque box pseudonym returned by POST /auth/claim.
  // Displayed in QR/UI; maps to nothing human. Absent/empty pre-pairing.
  boxId?: string;
  // 32-hex (128-bit) bearer secret returned by POST /auth/claim. Sent as
  // `Authorization: Bearer <boxToken>` on every HTTP-mode request. Stored
  // plaintext like other manta credentials. When set, transport mode is "http".
  // Absent/empty on legacy SSH configs (which keep using `host`).
  boxToken?: string;
  // True once the user explicitly skipped the onboarding flow, so it doesn't
  // re-trigger on every launch of an otherwise-empty config (no host, no
  // boxToken, no projects). Re-runnable from Settings ("Run setup again").
  // Default false / absent.
  onboardingSkipped?: boolean;
  // ----- Agent → laptop file push (outbox) -----
  // The reverse of drag-and-drop upload: the remote AI drops a file into
  // `~/.manta-outbox/` and the desktop downloads it to the Mac over the direct
  // HTTPS connection (BET-1156 — the download runs through /api/download in
  // main, writing to downloadsDir; the old ssh/scp pull model is gone).
  //
  // Trust flag, analogous to chatAutoAllow. When true, detected outbox files
  // are pulled to `downloadsDir` immediately and the toast is informational
  // ("AI sent you X · Reveal"). When false (default), the toast asks the user
  // to confirm before the pull happens. Off by default — a remote process
  // writing files straight into the user's Downloads is sensitive.
  allowAgentPush?: boolean;
  // Destination directory for agent-pushed files. Absolute path on the Mac.
  // Absent → app.getPath("downloads") (~/Downloads). A leading "~" is NOT
  // expanded here; pass an absolute path or leave empty for the default.
  downloadsDir?: string;
  // BET-427: hours a dragged-in upload's per-batch dir survives on the box
  // before the hourly server-side sweep deletes it. Box-server config key
  // (the box is a persistent systemd service; the desktop is often offline,
  // so the cleanup poller runs on the box and reads box config). Rides the
  // generic configGet/configUpdate channel like every other AppConfig field.
  // `0` disables cleanup (keep everything). Default 24. See
  // src/server/uploads.mjs `startUploadCleanupPoller`.
  uploadCleanupHours?: number;
  // BET-834: hours a voice note's AUDIO survives on the box before the sweep
  // (voiceNotes.mjs `startVoiceSweep`) deletes the file. The transcript and
  // waveform outlive the audio — after expiry the record stays with
  // `audioAvailable:false`. `0` keeps the audio forever. Default 168 (7 days).
  // Rides the same generic configGet/configUpdate channel as other fields.
  voiceNoteTtlHours?: number;
  /**
   * Per-launcher CLI flag values for TUI launch modes (BET-138 refinement).
   * Keyed by launcher id (see src/server/launcherRegistry.mjs), then flag key.
   * Missing keys fall back to each flag's registry `default`. Example:
   *   { claude: { skipPermissions: true } }
   */
  launcherFlags?: Record<string, Record<string, boolean>>;
  // Local port forwarded to the remote `opencode serve` instance for chat-mode
  // windows. Defaults to 14096 to avoid colliding with a user's local opencode
  // running on 4096.
  opencodePort?: number;
  // "Trust" / auto-allow mode for chat-mode windows. When true, the main
  // process auto-replies "always" to every opencode permission.asked event,
  // so tool calls run without prompting. Closest analog to Claude Code's
  // --dangerously-skip-permissions. Off by default.
  chatAutoAllow?: boolean;
  // Auto-handoff mode (docs/superpowers/specs/2026-10-26-auto-handoff.md);
  // the BOX DEFAULT for sessions with no mode of their own (the box defaults it
  // to "suggest"); each session's own mode is set via `handoffSetMode`.
  handoffMode?: "auto" | "suggest" | "off";
  // BET-246: when true, every new chat session (window) auto-creates a
  // sibling git worktree next to the project's repo root, named after the
  // session. The window's `cwd` is set to the new worktree so the AI
  // starts on its own branch. Per-session override available in the
  // new-session dialog (defaults to this value). Only honored when the
  // project's cwd is inside a git repo — otherwise the override is
  // disabled and ignored. Settings-only — no IPC channel of its own,
  // rides the generic configUpdate path.
  worktreePerSession?: boolean;
  // BET-246: when true, closing a chat session that has a MantaUI-created
  // worktree removes the worktree (and best-effort deletes its branch)
  // first. Safe-by-default: a dirty checkout prompts the user before
  // `--force`. Global only (no per-session override). Tracked per-window
  // via the `@manta-worktree-path` tmux user-option — never cleans
  // pre-existing worktrees or the main checkout. Settings-only — rides
  // the generic configUpdate path.
  worktreeCleanOnClose?: boolean;
  // Side chats: the projects that have them (src/server/asks). No setting screen; the app only reads it.
  asks?: { lineProjects?: string[] };
  // Auto-rename chat-mode tmux windows from the conversation. When true,
  // ChatPanel periodically (every Nth user turn) asks opencode to summarize
  // the recent transcript into a 1-2 word title and renames the window via
  // tmuxRenameWindow. Uses a throwaway opencode session (the user's own model;
  // no Groq key needed). ALWAYS overwrites the current name, including names
  // set by hand — so it's OFF by default and opt-in via Settings. See the
  // "Auto-rename" notes in AGENTS.md.
  autoRenameSessions?: boolean;
  // BET-738: show the composer's usage dial even when every window is under
  // the dial's normal 70% threshold. Off by default — the dial's whole point
  // is to be absent unless it matters; this is the opt-out for someone who
  // wants the ambient meter anyway. Settings-only, rides configUpdate.
  alwaysShowUsage?: boolean;
  // BET-782: ids of session-header status items the user has permanently
  // hidden. An id in this array is never rendered, in the header bar or its
  // overflow dropdown. Absent/empty = every registry item is shown. No
  // Settings UI in BET-782 — the field being respected is the deliverable;
  // later issues add the toggle. Rides the generic configGet/configUpdate
  // channel like every other AppConfig field.
  hiddenStatusItems?: string[];
  // BET-789: the one-line "Connect GitHub…" offer under the session header
  // has been permanently dismissed. Per-box boolean; absent = never shown yet
  // (offer appears while the forge is disconnected in a forge-origin session).
  // Rides the generic configGet/configUpdate channel like every other
  // AppConfig field.
  forgeConnectOfferDismissed?: boolean;
  // BET-942: set by Settings → Forge → Disconnect. While true the box's forge
  // credential ladder resolves nothing, even if the gh CLI / env var / stored
  // secret would match. Cleared by a successful device sign-in. Rides the
  // generic configGet/configUpdate channel like the field above.
  forgeDisconnected?: boolean;
  // Global default model for all new and cleared chat sessions. Stored as
  // { providerID, modelID } so the per-session localStorage override and
  // this setting use the same shape. When absent, opencode picks its own
  // default (the first connected provider's default model).
  defaultModel?: { providerID: string; modelID: string };
  // Per-model display overrides (name / description / context size), keyed by
  // "providerID/modelID". Drafted in Settings → Models → edit and applied
  // server-side by listModels() when models are fetched, so the settings
  // table AND the composer model picker both reflect a change on the next
  // load. Stored in config.json like every other AppConfig field. Absent = no
  // display overrides.
  modelOverrides?: Record<string, ModelOverride>;
  // Extra skill registry URLs written to the remote opencode.jsonc as
  // skills.urls. The default registry (https://antoinedc.github.io/manta-skills)
  // is always prepended by the binary once the upstream PR lands; these are
  // user-added extras. Empty array = no user-added registries.
  skillRegistryUrls?: string[];
  // BET-123: models the user has explicitly deactivated from the "every
  // model is auto-registered as a subagent" reconciliation. Entries are
  // "providerID/modelID" strings. A model in this set never gets an
  // opencode.jsonc `agent` block written for it (and any existing block is
  // removed on the next sync) — deactivation is manta-side state, NOT opencode
  // config, so a deactivated model isn't silently re-added on the next
  // reconcile. Reuses the plain configGet/configUpdate channels like every
  // other AppConfig field — no dedicated IPC channel needed. Absent/empty =
  // every known model is registered.
  deactivatedSubagents?: string[];
  // Summary model (cold-cache handoff spec A1). READ-ONLY here: written only by
  // the box's summary-model module; `config:update` strips both keys, so change
  // them with window.api.summaryModelSet, never configUpdate.
  readonly summaryModel?: {
    providerID: string;
    modelID: string;
    source: "auto" | "user";
    pickedAt: number;
  } | null;
  /** True = the user chose "None"; the box never auto-picks a Summary model. */
  readonly summaryModelOptOut?: boolean;
  /**
   * The user's order of providers (opencode provider ids) for Manta's own jobs. Written only by `providers:order-save`
   * (`config:update` strips it); absent = never set.
   */
  readonly providerOrder?: string[];
  // BET-215: models the user has explicitly hidden from the chat main-agent
  // picker. Same shape and opt-out semantics as `deactivatedSubagents` — a
  // model whose "providerID/modelID" key is in this set is filtered out of
  // `ModelPicker`'s groups chokepoint. Unlike subagents, main-availability
  // is purely renderer-side state (there is no opencode.jsonc write) — no
  // reconcile flow. The Default radio in the Settings → AI → Models table
  // disables itself for any row whose Main toggle is off, and turning Main
  // off on the current defaultModel clears defaultModel in the same save
  // (a default must be Main-available). Absent/empty = every known model
  // is selectable as the chat main agent.
  deactivatedMainModels?: string[];
  // BET-1139: models the user has EXPLICITLY opted back in to despite being
  // deprecated (status === "deprecated"). Same shape as `deactivatedMainModels`
  // — "providerID/modelID" strings. A deprecated model is disabled by default
  // in the main picker and skipped by subagent auto-registration; the user's
  // opt-in (persisted here via the generic configGet/configUpdate channels,
  // no new IPC/plumbing) flips both back on for THAT model. Absent/empty =
  // every deprecated model stays disabled. Do NOT conflate with the
  // deactivated sets — those hide/remove; this ENABLES a deprecated default.
  optInModels?: string[];
  // Anthropic prompt cache TTL the USER CHOSE (Settings → Models). ABSENT = never chosen: then a conversation (no parent
  // session, not Manta-internal) gets "1h" and everything else (jobs, subagents, routine runs, one-shots) "5m"; a stored
  // value applies to every session. The request itself is shaped by the manta-claude-max plugin (opencode stamps its cache
  // breakpoints with no ttl, so left alone Anthropic applies 5 minutes — measured on the wire); the context pill's
  // stale-cache prediction follows the same rule per session (src/shared/cacheTtlPolicy.mjs). "1h" is also written into
  // opencode's own config (providers.mjs syncCacheTtl). `null` = never chosen: Settings' "Reset all settings" sends `cacheTtl: null` (the entry's `resetValue`), so a reset restores the per-session default.
  // A stored "5m" from before `cacheTtlChoiceMigrated` was dropped once: the box used to write it by itself.
  cacheTtl?: "5m" | "1h" | null;
  // Internal marker (NOT a Settings entry): set once the box has rewritten a
  // persisted `cacheTtl: "1h"` — the old, never-true default — to "5m". Its
  // whole job is to make that correction one-time, so a user who deliberately
  // re-selects "1h" afterwards keeps it. See migrateCacheTtlDefault in
  // shared/configMigration.mjs.
  cacheTtlDefaultMigrated?: boolean;
  // Internal marker: set once a stored `cacheTtl: "5m"` (never a provable choice) was dropped, so "never chosen" can be told
  // apart from a deliberate "5m". See migrateCacheTtlChoice in shared/configMigration.mjs.
  cacheTtlChoiceMigrated?: boolean;
  // ----- Voice / speech-to-text (Groq) -----
  // API key for api.groq.com. Stored plaintext in config.json, same as other
  // manta credentials (ssh identity path, opencode auth). Settings UI shows
  // a masked password input. Absent → mic button is hidden in the UI.
  groqApiKey?: string;
  // Whisper-family transcription model. Default
  // "whisper-large-v3-turbo" balances latency (~200-500ms for short clips)
  // and accuracy. Override only if you have a reason (e.g. larger-v3 for
  // non-English content where turbo regresses).
  voiceTranscriptionModel?: string;
  // ----- Plugins (BET-183 / BET-185 / BET-190) -----
  // Master switch for the Mac-side plugin executor (capExecutor.ts). When
  // true, this Mac subscribes to manta-server's SSE bus and runs the YAML
  // plugins it finds under ~/.manta/plugins/. Default false (OFF) — toggling
  // takes effect on next app launch. Trust boundary: plugins are user-
  // authored YAML files; each step runs an arbitrary shell command with the
  // user's UID, so the user MUST vet every plugin they install.
  pluginsEnabled?: boolean;
  // ----- Forge rules (BET-797) -----
  // Master switch for the box-side forge event loop. When true, the box can
  // register per-repo webhooks (under ~/.manta/forge-rules/) and ingest forge
  // deliveries. Default false (OFF) — a stale or whimsical toggle change must
  // never quietly voice an agent. Same posture as `pluginsEnabled` and sits
  // alongside it in Settings. With it off the subsystem is dormant: no
  // registration, no ingest routing, no dispatch.
  forgeRulesEnabled?: boolean;
  // BET-409: colour theme. "system" (default) follows the OS prefers-color-scheme
  // media query and re-themes live when it changes; "light"/"dark" pin the theme.
  // Resolved in src/renderer/main.tsx (data-theme on <html>) and live-managed by
  // src/renderer/theme.ts. Settings → General exposes the three options; sub-issue
  // 14 relocates the control. Rides the generic configGet/configUpdate path — no
  // dedicated IPC channel. Absent → "system".
  theme?: "system" | "light" | "dark";
  // BET-414: sidebar pinned windows. Each entry is a stable window id of the
  // form `<tmuxSession>/<windowIndex>` (see windowPinId in chatUtils.ts). The
  // pinned section at the top of the rail renders these rows above the
  // workspace groups; the same row is excluded from its workspace group so it
  // isn't shown twice. Unlimited; stale ids (window killed) are pruned at
  // render. Rides the generic configGet/configUpdate path — no dedicated IPC
  // channel. Absent/empty = no pins.
  pinnedWindows?: string[];
  // Background work budget (spec 2026-11-17): ONE budget for shared knowledge.
  // `level` is the share of plan quota windows background work may use;
  // `dailyCapUsd` (0–100) is the cap on pay-per-token API keys.
  // A partial object is merged by the box.
  backgroundWork?: { level?: "off" | "light" | "normal"; dailyCapUsd?: number; runWhenBusy?: boolean };
  // Agents Phase 3: autonomy settings (spec 2026-11-23-agents-phase3-autonomy.md). Read/written through
  // agents:autonomy-get / agents:autonomy-set only.
  agentAutonomy?: AgentAutonomy;
  // The desktop's IANA timezone as last reported on the presence heartbeat; the
  // box adopts it (src/server/boxTimeZone.mjs). Server-owned — never written by
  // the client. null/absent until a desktop has reported one.
  boxTimeZone?: string | null;
  // ----- Manta Optimizer (BET-1342 / Phase 2) -----
  // Master switch for the optimizer. DEFAULT FALSE. Opt-in: with it OFF the
  // optimizer changes nothing. It does NOT gate Automatic Manta Routing —
  // routing is gated per-conversation by the composer's model picker
  // (modelRouting.preset stays pinned at "balanced" regardless of this flag).
  // The switch being ON changes NO behaviour until the actuation stages land.
  optimizerEnabled?: boolean;
  // ----- Model routing (BET-1215) -----
  // Manta picks the model for a conversation while Auto is on (the per-session
  // gate). Config carries the balance dial; the Auto on/off switch is the
  // composer's model picker, never this block.
  modelRouting?: {
    // Three-way balance dial. Default "balanced".
    preset: "economy" | "balanced" | "performance";
    // Per-agent tier override (config-only — no UI builds this). Absent /
    // partial = fall back to the preset's tier table.
    perAgent?: Record<string, "fast" | "balanced" | "deep">;
    // Per-endpoint identity + price declared by the user. Key: "providerID/modelID".
    declaredModels?: Record<
      string,
      {
        catalogId?: string;
        price?: { input: number; output: number } | "free";
        caches?: false | { read?: boolean; write?: boolean };
      }
    >;
  };
};

// ----- Live tmux state -----
// Returned from the remote on demand; never persisted.

export type TmuxWindow = {
  index: number;
  name: string;
  active: boolean;
  paneCurrentPath: string;
  // For chat-mode windows: the opencode session id stamped on the tmux window
  // as user-option `@manta-session-id`. Null for claude-TUI windows (the default).
  // Presence of this id is THE signal that the renderer should show ChatPanel
  // instead of Terminal for this window.
  opencodeSessionId: string | null;
  // BET-246: absolute path of the worktree MantaUI auto-created for this
  // window (stamped as `@manta-worktree-path`). Null when the window has no
  // manta-owned worktree (e.g. a legacy window, or one created without the
  // checkbox). Clean-on-close gates on this field being set + non-null —
  // a pre-existing worktree is never identified by this stamp, so the
  // renderer can safely remove ONLY what manta created.
  worktreePath?: string | null;
  // handoff-thread-1: the conversation this window holds. Unchanged when a handoff continues it in a new session.
  // Absent on a window without a conversation and on an older box.
  threadId?: string;
  // WS11 D7 (S13): set by the box (sessions-window-status-1) on a window that IS a background job's child —
  // `parentWindowIndex` is the top-level window it nests under, or null when it stays top-level. Null / absent
  // on every other window and on an older box (which sends no nesting, so the rail renders flat).
  job?: { id: string; status: string; parentWindowIndex: number | null } | null;
};

/** `windowStatus` frame / `sessions:window-status` (WS11 D7): one windowed session's rolled-up status. */
export type WindowStatusPayload = {
  /** The session's OWN turn is running. */
  running: boolean;
  /** Work in flight anywhere beneath it (own turn, subagent children at any depth, a running background job). */
  busy: boolean;
  startedAt: number | null;
  attention: "question" | "permission" | null;
  /** The strongest pending ask (question beats permission) among the row's descendants at any depth (subagents,
   *  background jobs), excluding its own `attention`. Absent on an older box. A row is "waiting on you" when
   *  `attention ?? attentionBelow` is non-null. */
  attentionBelow?: "question" | "permission" | null;
  /** Session tree (b): descendants at ANY depth whose own turn is running or that wait on a question /
   *  permission (an older box: direct children whose own turn is running). */
  subagents: number;
  /** Stopped by a provider usage limit. */
  stopped: boolean;
};

export type TmuxSession = {
  name: string;
  attached: boolean;
  windows: TmuxWindow[];
  // BET-348: true iff this session was created by Manta (recorded in the
  // `~/.manta/tmux-sessions.json` sidecar). When false, the session pre-
  // existed on the box (the user started it in their own terminal before
  // opening Manta), and the renderer's Terminal layer attaches via
  // `tmux attach-session -t <session>:<windowIndex>` instead of spawning
  // a fresh shell. Absent / undefined → unknown / pre-sidecar build —
  // treated as false by the renderer (safe default: pre-existing window
  // can be attached; a brand-new session won't be misclassified since
  // the renderer never sees a project before the sidecar entry exists).
  mantaOwned?: boolean;
};

// ----- Derived view used by the UI -----

export type Project = {
  tmuxSession: string;        // also the display name
  defaultCwd: string;         // from local meta, or "~" if unknown
  windows: TmuxWindow[];
  attached: boolean;
  // BET-348: mirror of TmuxSession.mantaOwned. See TmuxSession for the
  // contract — same field, propagated through the server→renderer
  // listing so the renderer can decide between `ptySpawn` with a
  // tmuxTarget (pre-existing tmux window) and without (Manta-created
  // window, spawn a fresh shell/launcher). False / absent means
  // "not Manta-owned" — safe because the renderer treats both the
  // unknown and the known-false cases the same way.
  mantaOwned?: boolean;
  // Session tree, stage (b) (docs/superpowers/specs/2026-11-05-session-tree.md §3, §10): the project's rows as
  // the box decided them — roots in display order, each with its descendants. EVERY window of the project
  // appears exactly once as a node (window rows), plus virtual rows (shown sessions with no window). Absent on an
  // older box: the client then renders `windows` + `job.parentWindowIndex` exactly as before.
  tree?: SessionTreeNode[];
  // The workspace's one conversation (live feedback, phase 3; contract C1). Present for every workspace the box has a conversation for;
  // absent on an older box, with topics switched off, or for a brand-new empty workspace — the sidebar then draws that workspace as it
  // always did. The Manta conversation is carried on the agents' workspace entry (`manta-agents`) with `kind: "manta"`.
  conversation?: {
    sessionId: string;            // the live session of the workspace's conversation (follows its handoff chain)
    windowIndex: number | null;   // its window in THIS workspace, when one is open; null → open it with `sessions:materialize`
    kind: "project" | "workspace" | "manta";  // a registered project, a workspace with no project, Manta's own conversation
    slug?: string;                // the project of a `kind: "project"` conversation; absent for the other kinds and on an older box
    dot: "waiting" | "running" | "idle";      // waiting: an open question/permission or a waiting topic; running: its turn or active topic work; else idle
  };
};

/** What a session row is (consolidated work, phase 1). */
export type SessionRole = "chat" | "terminal" | "job" | "subagent" | "routineRun" | "agentConversation" | "topicSource";

/** One row of the session tree (spec §3 / §10). */
export type SessionTreeNode = {
  /** Stable row identity: the conversation key (a handoff chain's OLDEST member id), or
   *  `window:<project>:<index>` for a terminal window or a duplicate window of a session. */
  key: string;
  /** The conversation's canonical (live) session id; null for a terminal window. */
  sessionId: string | null;
  /** `window`: the row has a tmux window (`windowIndex`); `virtual`: a shown session with no window. */
  kind: "window" | "virtual";
  windowIndex: number | null;
  /** The window name, else opencode's session title. */
  title: string;
  /** The background-job record this row is the child of, if any. */
  job: { id: string; status: string; origin: string } | null;
  /** A root with no window and no known parent: work driven from outside Manta (an API script). */
  outside: boolean;
  /** What the session is, decided on the box (`sessionRole`): only `chat` and `terminal` rows are roots in the sidebar. Absent on
   *  an older box (every row then draws as before). */
  role?: SessionRole;
  /** Work is running, paused, waiting on an answer, or a job's result is still being delivered. Absent on an older box. */
  live?: boolean;
  /** True on a chat root that holds no message at all (sent only when true). */
  empty?: true;
  /** True on the project chat's live session node (consolidated work, phase 3; sent only when true). The live work found under
   *  `topicSource` roots of the workspace joins this chat's "Agent work · N" line. Absent on an older box. */
  projectChat?: true;
  /** When the conversation was created (epoch ms); sent with `empty`, so the client can keep a brand-new empty chat. */
  createdAt?: number;
  /** Descendants, each node's children already in display order. Clients flatten them depth-first (pre-order)
   *  under the root, one indentation band, as the sidebar does today. */
  children: SessionTreeNode[];
};

/** `sessions:materialize` (spec §4): open a virtual row — the box makes (or finds) its window. */
export type SessionMaterializeResult =
  | { ok: true; project: string; windowIndex: number; sessionId: string }
  | {
      ok: false;
      /** `handoff`: a handoff of this conversation is in progress (retry shortly); `no-project`: no workspace owns
       *  it; `not-found`: the session no longer exists; `failed`: anything else. */
      reason: "handoff" | "no-project" | "not-found" | "failed";
      /** A safe, user-facing sentence (class 1). */
      message: string;
    };

// Return shape of the tmux:new-session / tmux:new-window RPCs. Carries the
// newly-created window's identity (sessionId + windowIndex) so the caller can
// navigate + send the first prompt to the RIGHT window — instead of
// re-locating it by name, which mixed new sessions up with existing ones on
// name collisions. `projects` is the refreshed listing.
export type TmuxCreateResult = {
  /** The final session (project) name — the box picks it (WS11 D5 / S1). Absent on an older box. */
  name?: string;
  sessionId: string | null;
  windowIndex: number;
  projects: Project[];
};

export type TmuxConfigStatus = {
  mantaManaged: boolean;   // ~/.tmux.conf currently has manta's config
  backupExists: boolean; // ~/.tmux.conf.pre-manta exists (restore is possible)
};

// One entry per `git worktree list --porcelain` block, run from the user's
// chosen project cwd. Empty array if the cwd isn't inside a git repo.
export type WorktreeInfo = {
  path: string;            // absolute path on the remote
  head: string;            // commit sha
  branch: string | null;   // short ref name (e.g. "main", "feature/foo"); null if detached/bare
  bare: boolean;
  detached: boolean;
};

// One entry in a directory listing from fsListDirs. All paths are absolute —
// no tilde ever crosses the RPC boundary in either direction (BET-1072).
export type DirEntry = {
  /** Directory basename, e.g. "projects". */
  name: string;
  /** Absolute path, e.g. "/home/me/projects". */
  path: string;
  /** True when `name` starts with "." — the renderer filters on this. */
  hidden: boolean;
};

export type DirListing = {
  /** The absolute directory that was actually listed (input, tilde-expanded). */
  dir: string;
  /** Every subdirectory of `dir`, sorted by name. Never truncated. */
  entries: DirEntry[];
};

// BET-786: one entry in a repo-probe result. `forge` is the normalised forge
// kind ("github" | "gitlab") from detectForge, null when there is no origin or
// the host is unrecognised; `repoKey` is the canonical `host/owner/repo` key.
export type RepoHit = {
  path: string;                 // absolute path of the repo dir on the box
  name: string;                 // basename of the repo dir
  branch: string | null;        // current branch (null if detached / non-branch)
  originUrl: string | null;     // `git remote get-url origin`, null if none
  forge: string | null;         // "github" | "gitlab" | null
  repoKey: string | null;       // `host/owner/repo` join key | null
  lastCommitAt: number | null;  // mtime ms of .git/HEAD (approximate, for sort)
  /** The slug of your project this repository already is; null: none. Absent on a box without `project-start-1`. */
  project?: string | null;
};

/** `projects:start-target` (capability `project-start-1`): where a new conversation goes. */
export type StartTarget = {
  /** Null: the folder is none of your projects. */
  project: { slug: string; name: string } | null;
  /** The project's folder, or the directory asked about. */
  folder: string;
  /** The workspace to open the conversation in; null: create one on send. */
  tmuxSession: string | null;
};

// BET-786: the gh CLI status probed from the box. Presence + identity only —
// never a token.
export type ForgeCliStatus = {
  installed: boolean;
  authenticated: boolean;
  login: string | null;
};

// BET-786: the forge:probe RPC result. `partial` is true when the scan hit its
// time-box or result cap, so the renderer knows it may be showing an
// incomplete list.
export type ForgeProbeResult = {
  repos: RepoHit[];
  cli: ForgeCliStatus;
  partial: boolean;
  // The box's $HOME, so the renderer can render a repo under it as `~/...`
  // instead of the absolute path. null when not provided (renderer degrades
  // to the absolute path).
  homeDir: string | null;
  /** Where new workspaces go, decided by the box (WS11 D5 / S3). Absent on an older box. */
  proposedRoot?: string;
};

/** `sessions:propose-name` (WS11 D5 / S1): a preview of the name a create would pick. */
export type SessionNameProposal = { name: string; hint: string | null };

/** `sessions:close-preview` (WS11 D6 / S10): the confirm dialog's words and facts, from the box. */
export type SessionClosePreview = {
  title: string;
  body: string;
  confirmLabel: string;
  runningCount: number;
  /** The worktree sentence alone ("Its worktree at X will be removed."), null when nothing will be removed. */
  worktreeLine?: string | null;
  worktrees: { path: string; willRemove: boolean }[];
};

/** `sessions:close` (WS11 D6): what the close did, as data. */
export type SessionCloseResult =
  | { ok: true; removed: string[]; kept: string[]; failed: { path: string; message: string }[]; warnings: string[]; notice: string | null }
  | {
      ok: false;
      needsConfirm: { kind: "worktree-dirty"; path: string; title: string; body: string; removeLabel: string; keepLabel: string };
    }
  | { ok: false; error: string; removed?: string[]; kept?: string[]; failed?: { path: string; message: string }[]; warnings?: string[] };

// ----- Forge clone flow (BET-796) -----

// A normalised repo the clone picker ([S6]) can push to, from the adapter's
// listMyRepos. `pushedAt` is a millis timestamp (most-recently-pushed first).
// NO credential fields ever ride this shape — the renderer only needs the
// clone URL, which git uses box-side.
export type ForgeRepo = {
  name: string;
  fullName: string;
  owner: string;
  description: string | null;
  pushedAt: number | null;
  defaultBranch: string;
  cloneUrl: string;
  url: string;
};

// The GitHub device grant ([S5]) — RENDERER-SAFE by construction: `device_code`
// is the one field that is deliberately ABSENT. `user_code` is what the user
// enters on github.com/login/device; `grantId` is an opaque server-side handle
// the renderer echoes back to poll/cancel. Values are in seconds.
export type ForgeDeviceGrant = {
  grantId: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  pollInterval: number;
};

export type ForgeDeviceStartResult =
  | { connected: true; grant: null }
  | { connected: false; grant: ForgeDeviceGrant; error: null }
  // The box's DEVICE_CLIENT_ID is a placeholder/unset (BET-849) — the device
  // flow would dead-end at GitHub, so the renderer shows a clear "not
  // configured" state instead of launching a guaranteed-failing screen.
  | { connected: false; notConfigured: true; grant: null };

export type ForgeDevicePollResult =
  | { status: "pending"; pollInterval: number }
  | { status: "done" }
  | { status: "expired" }
  | { status: "error"; error: string };

export type ForgeRepoListResult = {
  repos: ForgeRepo[];
  stale: boolean;
  error: string | null;
  /** WS11 D5 (S8): the box's sentence for `error` and whether the credential is missing/dead. Absent on an older box. */
  message?: string;
  needsSignIn?: boolean;
};

export type ForgeCloneStatus = {
  id: string;
  name: string;
  url: string;
  dest: string;
  percent: number;
  bytes: number;
  done: boolean;
  ok: boolean;
  error: string | null;
  cancelled: boolean;
  /** A failed clone's cause and sentence, worded by the box (WS11 D5 / S8); `error` stays the raw git output. */
  errorKind?: "permission" | "disk" | "network" | "destination" | "unknown";
  message?: string;
};

// ----- Forge read path (BET-788) -----

// The normalised CI traffic-light — the same tri-state the shared
// forge.mjs `rollupChecks` produces ("green" | "yellow" | "red" | "none").
// Drives logic (can I merge); the raw per-check list is kept separately for
// display.
export type CheckRollup = "green" | "yellow" | "red" | "none";

// A normalised pull-request, reconciled from a raw forge payload at the
// adapter boundary. `mergeable` is null while the forge is still computing
// it (caller retries — GitHub's `mergeable` is exactly that tri-state).
// `mergeBlockedReason` is a short human string ("checks failing", "conflicts",
// "review required", "draft") or null. `state` is the normalised four-value
// enum: "draft" | "open" | "merged" | "closed".
export type PullRequest = {
  number: number;
  title: string;
  body: string;
  url: string;
  state: "draft" | "open" | "merged" | "closed";
  draft: boolean;
  headRef: string;
  baseRef: string;
  headSha: string;
  author: string;
  reviewers: string[];
  mergeable: true | false | null;
  mergeBlockedReason: string | null;
  unresolvedThreads: number;
};

// A normalised check run (GitHub `check-runs`) or legacy commit status,
// merged into one display-friendly array by the adapter. `conclusion` absent
// (undefined) = still running / pending; `status` is the raw GitHub
// status field for check-runs ("queued" | "in_progress" | "completed").
export type ForgeCheckRun = {
  name: string;
  status?: string;
  conclusion?: string;
  url?: string;
  // The box's classification (WS05 S.1): ok | running | error. Absent from an
  // older box (capability `forge-pr-view-1`).
  tone?: "ok" | "running" | "error";
};

// The box's render-ready view of a PR read (WS05 S.1, capability
// `forge-pr-view-1`): which panel the branch chip opens, the ship gate with its
// copy, the merge gate with its reason, and the checks chip / prompt / log URL.
// Clients render it; none re-derives any of it.
export type ForgePullRequestView = {
  panel: "none" | "no-pr" | "pr";
  chipLabel: string | null;
  ship: {
    state: "has-pr" | "detached" | "unknown" | "on-base" | "no-commits" | "ready";
    copy: string | null;
  };
  merge: null | {
    can: boolean;
    reason: string | null;
    mergeable: { text: string; tone: "ok" | "muted" | "danger" };
  };
  checks: {
    counts: { passed: number; failed: number; running: number };
    chip: null | { glyph: string; label: string; tone: "ok" | "warn" | "danger" };
    failuresPrompt: string | null;
    logsUrl: string | null;
  };
};

// forge:status result — presence + identity ONLY, never a token. `connected`
// is true when the box can resolve a forge token (gh CLI, Manta's own sign-in or a shared secret);
// `login` is the non-secret gh login when available; `kind` is the forge the
// resolved token authenticates to ("github" — the only adapter today);
// `source` is the §3.3 ladder rung the box's credential came from
// ("cli" | "env" | "signin" | "shared") so Settings can say where the token came from.
export type ForgeStatusResult =
  | {
      connected: true;
      login: string | null;
      kind: "github";
      source: "cli" | "env" | "signin" | "shared" | null;
      /** null = not probed; true = probed and accepted; false = probed and
       *  rejected (reachable for a `gh` CLI / env credential or a shared secret
       *  — Manta never deletes those; a rejected Manta sign-in is cleared, so it
       *  reports `connected: false`). */
      valid: boolean | null;
      /** The row's second line, worded by the box (WS11 D3 / X9); absent on an older box. */
      secondary?: string;
    }
  | { connected: false };

// forge:rules-list result — one row per repo with a box-side rules file,
// INCLUDING invalid ones (a rules file that silently fails to load is worse
// than one that loudly refuses). `error` is the validator's message verbatim.
export type ForgeRuleRow = {
  repoKey: string;
  valid: boolean;
  error?: string;
  ruleCount?: number;
};

// forge:disconnect result — clears the box-side forge credential cache.
export type ForgeDisconnectResult = { ok: boolean };

// forge:pull-request result — the normalised PR + its CI for a session cwd.
// `pr` is null (not an error) when the repo has no open PR. `rollup` is the
// traffic-light over `checks`. `stale` is true when any part was served from
// last-known state because the forge was unreachable / rate-limited while the
// box honours its cooling period. `error` distinguishes a repo that isn't a
// known forge ("no_forge") from one the box isn't authenticated to
// ("not_connected") from a plain "no PR" (`error: null`, `pr: null`).
export type ForgePullRequestResult = {
  pr: PullRequest | null;
  checks: ForgeCheckRun[];
  rollup: CheckRollup;
  stale: boolean;
  error: "no_forge" | "not_connected" | null;
  // Branch state for the ship gate (BET-892), so the forge surface can decide
  // whether a "Create pull request" action even makes sense BEFORE anything is
  // clicked. `base` is the repo default branch (resolved box-side), `aheadCount`
  // is commits ahead of `origin/<base>` (null when unknown / not fetched).
  branch: string | null;
  base: string | null;
  aheadCount: number | null;
  // WS05: the box's view. Absent from a box without `forge-pr-view-1`.
  view?: ForgePullRequestView;
};

// A normalised forge review thread (the review pane's "incoming thread").
// Position anchor is forge-neutral — `path`/`line`/`side`, plus `startLine` for
// a multi-line comment. `side` is the forge's word ("LEFT"/"RIGHT" on GitHub);
// the renderer maps it onto the old/new line it renders. `resolved` is read
// (never written — GitHub resolving is GraphQL-only). `comments` is the
// top-level comment followed by its replies, in posting order.
export type ForgeThread = {
  id: string;
  path: string | null;
  line: number | null;
  side: string | null;
  startLine?: number | null;
  resolved: boolean;
  comments: { author: string; body: string; createdAt: string | null }[];
  // WS05 S.2: where the box put this thread (`forge:diff` only).
  placement?: ForgePlacement;
};

// Where the box placed a thread / draft comment: under row `row` of file `file`
// (indices into `ForgeDiffResult.files`), at the top of a file, or unplaced.
export type ForgePlacement =
  | { at: "row"; file: number; row: number }
  | { at: "file"; file: number }
  | { at: "unplaced" };

// One row of the box's structured review diff (WS05 S.2).
export type ForgeDiffRow = {
  kind: "hunk" | "added" | "removed" | "context";
  text: string;
  oldLine: number | null;
  newLine: number | null;
  // The anchor a comment on this row carries; null for hunk headers.
  anchor: { path: string; line: number; side: "new" | "old" | "both" } | null;
};

export type ForgeDiffFile = {
  path: string;
  added: number;
  removed: number;
  rowCount: number;
  truncated: boolean;
  rows: ForgeDiffRow[];
};

// The target of a forge read/write. Either the session's `cwd` (resolved
// box-side to the open PR on the current branch) or an explicit cross-repo
// inbox PR — `repoKey` (host/owner/repo) + `number` (BET-850). The inbox
// "Open review" row action addresses the review pane this way when the PR is
// not the current session's (it may live in a repo the box has not cloned).
export type ForgeRefTarget =
  | { cwd: string }
  | { repoKey: string; number: number };

// forge:diff result — the review pane's read for a session cwd. `diff` is the
// RAW unified diff text consumed verbatim by UnifiedDiff; `threads` are the
// incoming forge threads; `headSha` is the PR head the diff was fetched at (so
// a draft comment keys to the reviewed revision). `error` is "no_forge" for a
// non-github repo, "not_connected" for a box with no token, "no_pr" for a repo
// with no open PR, and null on success.
export type ForgeDiffResult = {
  diff: string;
  threads: ForgeThread[];
  headSha: string;
  stale?: boolean;
  error: "no_forge" | "not_connected" | "no_pr" | null;
  // WS05 S.2 (capability `forge-diff-view-1`): the box's parsed diff, with every
  // thread (in `threads[].placement`) and draft comment placed. `files` absent =
  // an older box. `parseFailed`: the fetch worked but the diff text could not be
  // read (`error` stays null). `message`: plain-word sentence beside `error`.
  files?: ForgeDiffFile[];
  draft?: ForgePlacedDraft | null;
  parseFailed?: boolean;
  message?: string | null;
};

// ----- Work inbox (BET-795) -----

// Why an item is in the inbox. This is the value the row's secondary column
// largely spells out (the box sends the row label: `forge-inbox-view-1`),
// and it is what the row ultimately displays.
export type InboxReason = "assigned" | "review requested" | "checks failing";

// One cross-repo work-inbox row. Three populations, one list: issues assigned
// to you, PRs awaiting your review, your own open PRs whose checks are red.
// `repoKey` is host/owner/repo (the join key). `rollup` is the CI traffic-light
// for a PR row (the checks-red population's reason to be here); "none" for an
// assigned issue. `reason` is the population that claimed it — the merge rule
// gives a PR matching two queries its more urgent reason.
export type ForgeInboxItem = {
  kind: "issue" | "pr";
  repoKey: string;
  number: number;
  title: string;
  url: string;
  state: string;
  rollup: string;
  updatedAt: number;
  reason: InboxReason;
  // The seeded first prompt for "Start a session" — built box-side from the
  // single INBOX_SEED_PROMPT constant so the renderer never constructs its own
  // "Complete {{url}}" copy (one default, not two).
  seed: string;
  // WS05 S.1 row fields (capability `forge-inbox-view-1`). Absent from an older box.
  label?: string;
  identifier?: string;
  secondary?: string;
  repoName?: string;
  tone?: "danger" | "warn" | "muted";
  branchName?: string;
  // The checkout of `repoKey` on the box, joined box-side; null when none.
  localPath?: string | null;
};

// forge:inbox result. `items` are sorted by updatedAt desc. `error` is
// "not_connected" when the box has no GitHub token (items empty) or null.
// `stale` is true when any population was served from last-known state.
export type ForgeInboxResult = {
  items: ForgeInboxItem[];
  stale: boolean;
  error: "not_connected" | null;
};

// ----- Forge write path (BET-794) -----

// forge:ship input — push the current branch then (only after the renderer's
// human confirm card) open a pull request. The PR base is the forge-resolved
// repo default branch — callers never supply one. PRs are always created as
// real (non-draft) pull requests (BET-892).
export type ForgeShipInput = {
  cwd: string;
  title: string;
  body?: string;
  /** "Push anyway": the `secretCheck.sha` the owner was warned about. A newer commit is checked again. */
  pushAnywaySha?: string;
};

/** The push was stopped by the secret check (nothing was sent). The box's words; never a secret's value. */
export type ForgeSecretCheck = { sha: string; title: string; detail: string };

export type ForgeShipResult =
  | { ok: true; pr: PullRequest; url: string }
  | { ok: false; error: string; message?: string; secretCheck?: ForgeSecretCheck };

// forge:ship-preview — the facts the confirm card needs BEFORE anything is
// pushed: the head branch, the base branch (PR target), a best-effort count
// of files changed on the branch, and a **resolved title + body** (design §4.5
// step 1) the confirm card displays as plain text (BET-892 — the title/body
// are edited on GitHub, not in the card). The body honours the repo's PR
// template when one exists.
//
// BET-893: when the caller supplies the session's selected `model` (and the
// calling `sessionId` for transcript context), the box generates the title +
// body with that model OUT OF BAND — a throwaway opencode session, never the
// user's own conversation. With no model, the box falls back to the
// deterministic draft (tip-commit title / template-or-files body).
export type ForgeShipPreviewInput = {
  cwd: string;
  model?: { providerID: string; modelID: string };
  sessionId?: string;
};

export type ForgeShipPreviewResult =
  | { ok: true; head: string; base: string; fileCount: number; title: string; body: string }
  | { ok: false; error: string; message?: string };
// forge:merge input — ALWAYS passes the head SHA the user approved so the API
// cannot merge a commit that landed after the reviewed diff (issue §4).
export type ForgeMergeInput = {
  cwd: string;
  number: number;
  method?: string;
  sha: string;
};

// The distinguished merge-failure kind — status codes, not messages:
// `sha_mismatch` (409: the head SHA moved), `cannot_merge` (405: branch
// protection / draft / conflict), `permission` (403), or a raw `http_N`.
export type ForgeMergeFailureKind =
  | "sha_mismatch"
  | "cannot_merge"
  | "permission"
  | string;

export type ForgeMergeResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; error: string; kind: ForgeMergeFailureKind | null; message?: string };

// ----- Forge draft review (BET-793) -----

// A box-buffered draft review comment. The anchor is forge-neutral — the same
// `{ path, line, side }` the review pane's diff gutter uses, plus `startLine`
// for a multi-line highlight. `side` is the renderer's "new"|"old"|"both":
// adapted → new, removed → old, unchanged context line → both (the renderer's
// gutter emits "both" for a line present in both versions, so GitLab can
// position it with both `new_line` and `old_line` — BET-856). The adapter maps
// it onto the forge's word ("RIGHT"/"LEFT" on GitHub). `body` is the typed
// comment text. The old GitHub `position` field is deliberately never used.
export type ForgeDraftComment = {
  id: string;
  path: string;
  line: number;
  side: "new" | "old" | "both";
  startLine?: number | null;
  body: string;
};

// The box-buffered draft for one PR (spec §3.4①). `verdict` is the pending
// review verdict — the shared ReviewVerdict subset a draft can hold, null until
// chosen. `stale` is true when the PR head moved past the SHA the draft anchored
// to: the content is KEPT (never discarded), the renderer warns.
export type ForgeDraft = {
  key: string;
  repoKey: string;
  number: number;
  headSha: string;
  verdict: "approved" | "changes_requested" | "commented" | null;
  body: string;
  comments: ForgeDraftComment[];
  stale: boolean;
  updatedAt: number;
};

// A draft comment as `forge:diff` returns it, with the box's placement.
export type ForgePlacedDraftComment = ForgeDraftComment & { placement?: ForgePlacement };
export type ForgePlacedDraft = Omit<ForgeDraft, "comments"> & { comments: ForgePlacedDraftComment[] };

// forge:draft-get result — the current draft for a session's PR (null when none).
export type ForgeDraftGetResult = {
  draft: ForgeDraft | null;
  error: "no_forge" | "not_connected" | "no_pr" | null;
  message?: string | null;
};

// forge:draft-comment input — `op` selects add / edit / delete of one comment
// or set-verdict on the draft. `comment` carries the anchor + body for
// add/edit, and the comment id for edit/delete. Fields are intentionally loose
// (optional) — which subset is required depends on `op`, and the box validates
// the payload per op rather than encoding it in the transport type.
export type ForgeDraftCommentInput = {
  op: "add" | "edit" | "delete" | "set-verdict";
  comment?: {
    id?: string;
    path?: string;
    line?: number;
    side?: "new" | "old" | "both";
    startLine?: number | null;
    body?: string;
  };
  verdict?: "approved" | "changes_requested" | "commented" | null;
  body?: string;
} & ForgeRefTarget;

export type ForgeDraftCommentResult =
  | { ok: true; draft: ForgeDraft | null; message?: null }
  | { ok: false; error: string; message?: string };

// forge:draft-submit input + result. Submitting flushes the WHOLE draft as one
// review; the draft is cleared only on success. A failed submit returns a typed
// `kind` (e.g. "http_422") and leaves the draft intact.
export type ForgeDraftSubmitInput = {
  verdict?: "approved" | "changes_requested" | "commented" | null;
  body?: string;
} & ForgeRefTarget;

export type ForgeDraftSubmitResult =
  | { ok: true; message?: null }
  | { ok: false; error: string; kind?: string | null; message?: string };

// forge:thread-reply input + result. A reply targets ONE existing incoming
// thread and posts immediately — it is never buffered in the draft, which
// batches new line comments only.
export type ForgeThreadReplyInput = {
  threadId: string;
  body: string;
} & ForgeRefTarget;

export type ForgeThreadReplyResult =
  | { ok: true; message?: null }
  | { ok: false; error: string; message?: string };


// ----- IPC inputs -----

// BET-138: the pty is a shell-in-cwd (or, for a launcher mode, an AI CLI TUI
// like `claude`) spawned directly in a chat session's working directory — NOT
// a tmux attach. `sessionKey` is the caller-composed
// `${opencodeSessionId}:${modeId}` (modeId = "terminal" or a launcher id from
// src/server/launcherRegistry.mjs) so Terminal mode and each TUI launcher
// mode of the same chat session get independent, kept-warm PTYs.
//
// BET-346: when `tmuxTarget` is set, the server spawns `tmux attach-session
// -t <target>` instead — for a window Manta did NOT create (a pre-existing
// tmux session the user wants to view). Format is `<session>:<windowIndex>`,
// matching killWindow/selectWindow/renameWindow in src/server/tmux.mjs.
// `tmuxTarget` wins over `launcher` if both are supplied. Nothing sets this
// field yet; the renderer follow-up is a separate issue.
export type SpawnOptions = {
  sessionKey: string; // stable per-session-mode id: see comment above
  cwd: string;        // working dir for the shell/CLI (may be tilde-prefixed)
  cols: number;
  rows: number;
  // Present only for a TUI launch mode (absent = plain login shell).
  launcher?: { id: string; flags?: Record<string, boolean> };
  // Present only when attaching to an existing tmux window (a window Manta
  // did not create). WINS over `launcher`. Server-only behavior today; the
  // renderer half to wire this through is the follow-up issue.
  tmuxTarget?: string;
};

export type PtyEvent =
  | { kind: "data"; sessionKey: string; data: string }
  | { kind: "exit"; sessionKey: string; code: number | null };

// One AI CLI TUI launcher available on this box (see src/server/launcherRegistry.mjs
// for the full registry; this is the availability-filtered subset the server
// reports via IPC.launchersList). `flags` is the schema only — the CLI-flag
// mapping (`arg`) stays server-side and never crosses to the renderer.
export type LauncherFlagSchema = {
  key: string;
  label: string;
  type: "boolean";
  default: boolean;
  /** The box-resolved current value (saved choice, else the default). Absent on an older box. */
  value?: boolean;
};

export type AvailableLauncher = {
  id: string;
  label: string;
  flags: LauncherFlagSchema[];
};

// Per-window activity status, derived from periodically capturing pane buffers
// on the remote and looking for claude's busy markers. One entry per existing
// tmux window; absence means "no data yet for this window".
export type WindowStatus = {
  session: string;
  windowIndex: number;
  running: boolean;
  subagents: number;
};

// A desktop OS-notification directive, relayed from manta-server's notification
// router (push.mjs) to the desktop renderer over the -L 18787 forward + IPC.
// The renderer does the final "am I viewing this session right now?"
// suppression and shows it via the Notification API. See docs/manta-tools-notify.md.
export type DesktopNotifyPayload = {
  kind: string; // "decision" | "artifact" | "failure" (work modes S3: the only three pings of the router's own) | "notify"
  title: string;
  body: string;
  sessionId: string | null;
  tag: string;
  urgent?: boolean;
  /** Set on a routine notification (spec §5.4): the click opens the Routines pane at this run. */
  routineRunId?: string;
  /** A decision / artifact / failure ping (S3): the project's slug (null: a decision of no project) and name, and where the ping leads. */
  project?: string | null;
  projectName?: string | null;
  target?: PingTarget;
};

/** Where a ping opens: a decision's Home card (`key`: the card's key, null when the ping counts several or the entry isn't a card), an artifact, or the task of a failure. */
export type PingTarget =
  | { kind: "decision"; key: string | null }
  | { kind: "artifact"; id: string }
  | { kind: "failure"; itemId: string | null; number: number | null; runId: string };

// Payload for the server-update-available push (BET-225 stage 3). Published by
// the server-update poller (src/server/serverUpdate.mjs) on the manta-server bus
// as `{kind:"serverUpdateAvailable", payload: ServerUpdateAvailablePayload}`,
// relayed to the desktop renderer by src/main/serverUpdateForwarder.ts. The
// renderer's UpdateBar component renders a "Server update available: {version}"
// bar with an "Update & restart" button that calls `window.api.serverUpdateApply()`.
export type ServerUpdateAvailablePayload = {
  version: string;
  notesUrl: string | null;
};

// Result of an ON-DEMAND server update check (`server:update-check`). Unlike
// the push payload above this must be able to express "I looked and there is
// nothing", because it answers a button press: `available:false` with no
// version is a real, reportable answer, not a missing one.
//
// `ok` distinguishes that honest "no update" from a check that could not
// COMPLETE. The background poller deliberately swallows a manifest-fetch
// failure into `available:false` (a flaky feed must not crash the box), but
// that same value is `available:false` for "up to date" — so without `ok` the
// renderer would show the reassuring green "you're up to date" after a failed
// on-demand check. `ok:false` lets it render a failure instead. Absent on an
// old server it is treated as `true`.
export type ServerUpdateCheck = {
  available: boolean;
  version?: string;
  notesUrl?: string | null;
  ok?: boolean;
  // Box-side CLI update targets (BET-1096, stage 2 of the unified-update
  // epic). Absent on an older box that predates the CLI probe — consumers
  // must degrade to displaying just the fixed desktop + server targets.
  // `available` above keeps its EXACT original meaning (the box SERVER has an
  // update) — it is load-bearing for the existing poller, banner and push
  // dedup, and must not be redefined to include the CLIs.
  targets?: UpdateTarget[];
};

// Identity of one line in the unified update list (BET-1096). `desktop` and
// `server` are always present; the box CLIs (Claude Code; opencode on older boxes)
// arrive from the box. `available` means an update exists AND we can apply it;
// `ok:false` means we could not determine the state — NEVER render that as
// "up to date". `manual` (no safe upgrade command, or a dev build with no
// updater) surfaces as a link, not a button.
// "codex" and "kimi" are only reported by a box older than the client.
export type UpdateTargetId =
  | "desktop"
  | "server"
  | "opencode"
  | "claude"
  | "codex"
  | "kimi";

export type UpdateTarget = {
  id: UpdateTargetId;
  label: string; // "Manta UI" | "The box" | "opencode" | "Claude Code"
  current: string | null;
  latest: string | null;
  available: boolean; // an update exists AND we can apply it
  ok: boolean; // false = we could not determine. NEVER render as up to date.
  manual: boolean; // no safe upgrade command → link, not a button
  /** A newer version exists and the box installs it by itself (Claude Code): `available` is false. */
  auto?: boolean;
  manualUrl?: string;
  disruption: "none" | "reconnect" | "ends-turns" | "app-restart";
  /**
   * The row wording the BOX computed for a box-side target (WS11 D3 / X3):
   * `server:update-check`'s `view.targets`. Absent on the desktop row (the shared
   * `describeUpdateTarget` words that Electron leg) and on an older box.
   */
  view?: { tone: "ok" | "action" | "muted" | "error"; text: string; hasUpdate: boolean; versionText: string | null };
};

// Result of an ON-DEMAND desktop update check (`autoUpdate:check`).
//
// `supported` is the third state that makes this honest. A dev/unpacked build
// has no updater at all (electron-updater refuses to run against an unsigned
// tree) and a mobile/web client has no desktop to update — in both cases the
// answer is "this question does not apply here", which must NOT be rendered as
// the reassuring "you are up to date". Conflating the two is how a broken
// updater passes for a healthy one.
export type DesktopUpdateCheck = {
  supported: boolean;
  available: boolean;
  version: string | null;
  /** Human-facing failure copy when the check itself could not complete. */
  error?: string;
};

// App-control bus envelope payload (BET-840/841). manta-server publishes ONE
// bus kind, `appControl`, with an `action` discriminator
// (src/server/appControl.mjs). The desktop renderer subscribes once
// (src/renderer/App.tsx) and switches on `action`. `providerID`/`modelID`
// ride the `switch-model` event; `name` rides `rename-session`. Client-
// agnostic by design so the native client can adopt the same bus kind later
// without a server change.
export type AppControlPayload = {
  action: string;
  sessionId?: string;
  providerID?: string;
  modelID?: string;
  name?: string;
};

// ── Bus routing-field casing contract (BET-1328) ─────────────────────────────
// The `media` and `widget` bus kinds both carry routing fields that key
// per-session placeholder state in the renderer: which session owns the box and
// which message produced it. Those fields use DIFFERENT casing on the wire:
//
//   media   → sessionID / messageID   (uppercase `ID`), src/server/media.mjs
//   widget  → sessionId / messageId   (lowercase `d`),  src/server/widgets.mjs
//
// The difference is real and deliberate per kind — the box spine publishes each
// kind in its own casing and the renderer reads exactly that casing. It is
// deliberately NOT normalised (a wire change would be breaking across server +
// clients), so THIS comment is the single source of truth for the routing-field
// names. Every payload type below, and every publisher / reader that emits or
// consumes routing fields, REFERENCES this contract rather than restating the
// naming. If you add a THIRD bus kind with routing fields, reference this
// contract too and type it to EXACTLY the casing the publisher emits — never
// copy the case off a sibling type, or you inherit that kind's casing by
// accident.
// ─────────────────────────────────────────────────────────────────────────────

// BET-1148: inline media bus events (src/server/media.mjs). ONE `media` bus
// kind with an `action` discriminator, published when the media tools land a
// client-visible effect:
//   begin — the model declared it will generate media (reserve the final box).
//   show  — the file exists; swap the media in (carries the box path + mime).
//   fail  — a `begin` was never followed by a `show` (orphan sweep); the
//           placeholder ends as a labelled failure.
// The renderer routes by (sessionID, messageID) and keys its per-session
// placeholder state on `messageID`. Client-agnostic so the native client can
// adopt the same bus kind later. Routing-field casing: upper `ID` per the
// shared contract above.
export type MediaEventPayload = {
  action: string;
  handle?: string | null;
  sessionID?: string | null;
  messageID?: string | null;
  kind?: "image" | "video" | null;
  width?: number | null;
  height?: number | null;
  aspectRatio?: number | null;
  count?: number | null;
  title?: string | null;
  path?: string | null;
  mime?: string | null;
  size?: number | null;
};

// Inline widgets (BET-1325) — the `widget` bus kind the renderer mirrors from
// `media`. The box spine (src/server/widgets.mjs BET-1323) publishes ONE
// `widget` kind with an `action` discriminator (today only `show`; future
// `fail`) carrying the widget's served URL plus the same reserved-box
// dimension fields the media kind uses. The renderer routes by (sessionId,
// messageId) and keys its per-session placeholder state on `messageId`.
//
// Routing-field casing: lowercase `d` (sessionId / messageId) — NOT the media
// kind's uppercase `ID`. See the shared contract above (BET-1328); this type
// mirrors exactly what src/server/widgets.mjs publishes.
export type WidgetEventPayload = {
  action: string;
  id?: string | null;
  url?: string | null;
  title?: string | null;
  width?: number | null;
  height?: number | null;
  aspectRatio?: number | null;
  sessionId?: string | null;
  messageId?: string | null;
};

// SSH installer (BET-355) — push-event shape + state snapshot. These types
// are declared in src/shared/types.ts so both the preload runtime (which
// imports them into src/preload/index.ts) AND the renderer-side accessor
// (src/renderer/preloadAccess.ts) can derive their types from a SINGLE
// source — keeps the two halves of the bridge in lock-step. Lives next to
// the IPC channel constants (above) because they're the wire contract.
export type InstallerStageSnapshotRow = {
  id:
    | "preflight"
    | "download"
    | "extract"
    | "service"
    | "pairing"
    | "done";
  label: string;
  state: "done" | "active" | "pending";
};

export type InstallerEvent =
  | { kind: "line"; handleId: string; text: string }
  | { kind: "stage"; handleId: string; stage: InstallerStageSnapshotRow["id"] }
  // Preflight (phase 1, in main) failed — no install ever started.
  | {
      kind: "preflight-failed";
      handleId: string;
      failures: PreflightFailure[];
    }
  // Preflight hit a never-seen host: ssh offered a fingerprint and bailed
  // (BatchMode=yes). The install PAUSES here — the renderer shows the
  // fingerprint + a "Trust this host" button; the user's answer comes back
  // via installerTrustHost. On trust, main writes the host key to
  // ~/.ssh/known_hosts and re-runs preflight (BET-361).
  | {
      kind: "fingerprint";
      handleId: string;
      fingerprint: HostFingerprint;
    }
  // BET-360/BET-979: a paused install is waiting for a secret the user must
  // type in — an SSH key passphrase, OR the box's sudo password. The kind is
  // carried on the event so ONE renderer card switches its copy. The user's
  // answer comes back via installerAskpassRespond. On submit, main either
  // creates an SSH_ASKPASS session (passphrase) and re-runs preflight, or
  // stages the sudo password (~/.manta-sudo-pass) and continues. A cancel /
  // timeout aborts like a declined trust prompt.
  | {
      kind: "secret";
      handleId: string;
      secretKind: "passphrase" | "sudo-password";
      prompt: string;
    }
  | {
      kind: "done";
      handleId: string;
      code: number | null;
      signal: NodeJS.Signals | null;
      ok: boolean;
    }
  | { kind: "error"; handleId: string; message: string };

export type InstallerState = {
  active: boolean;
  stage: InstallerStageSnapshotRow["id"];
  logTail: string[];
  // Most recent preflight verdict, null before any install started — feeds
  // "Copy diagnostics" with the real values instead of a placeholder.
  preflight: PreflightResult | null;
  // True while the install is PAUSED waiting for the user to trust an
  // unknown host. The renderer re-shows the fingerprint prompt on remount
  // when this is set (BET-361).
  waitingForTrust: boolean;
  // The handle id the paused trust prompt belongs to, or null. Lets a
  // re-mounted renderer route its Trust/Cancel answer to the right install.
  trustHandleId: string | null;
  // The fingerprint being awaited, or null. Mirrors the `fingerprint` event
  // payload so a remount recovers the prompt without a re-send.
  pendingFingerprint: HostFingerprint | null;
  // BET-360/BET-979: True while the install is PAUSED waiting for the user to
  // enter a secret — an SSH key passphrase or the box's sudo password. The
  // renderer re-shows the matching prompt on remount when this is set
  // (mirrors waitingForTrust). `secretKind` tells it which card to draw.
  waitingForSecret: boolean;
  // The handle id the paused secret prompt belongs to, or null.
  secretHandleId: string | null;
  // Which secret is being awaited: "passphrase" | "sudo-password".
  secretKind: "passphrase" | "sudo-password" | null;
  // BET-705 b: the currently-active install's handle id, or null. The renderer
  // restores `activeHandle` from this on remount so Cancel still works after a
  // page refresh (previously activeHandle was never recovered).
  activeHandleId: string | null;
  // BET-705 b: the SshTarget the active install targets, or null. Retained so
  // the auto-claim after `done` resolves against the SAME host even after a
  // renderer remount reset the host picker to a different selection.
  target: SshTarget | null;
};

// Desktop auto-update (electron-updater) payloads, shared by the preload
// bridge, the httpApi delegation, and the renderer.
export type AutoUpdateInfo = {
  version: string;
  releaseName?: string;
  releaseNotes?: string;
};

// A TERMINAL update failure (integrity / permission). `message` is the
// user-facing copy from shared/updateError.mjs; `raw` is electron-updater's
// own message, kept for logs and support reports. Transient failures never
// reach the renderer — main filters them out.
export type AutoUpdateErrorInfo = {
  message: string;
  raw: string;
};

export const IPC = {
  configGet: "config:get",
  configUpdate: "config:update",

  // BET-678: sync cursor snapshot/delta RPC (the single bootstrap + resync).
  syncSnapshot: "sync:snapshot",

  // BET-1453: topology restore (S2a) — read-only preview + apply of the saved
  // chat-window layout (rebuild at the ORIGINAL tmux indices). The only
  // affordance is S3's Settings > General > Backup section.
  tmuxRestorePreview: "tmux:restore-preview",
  tmuxRestoreTopology: "tmux:restore-topology",

  // Project metadata (local-only)
  projectMetaDelete: "project:meta:delete",

  // tmux operations on the remote
  tmuxList: "tmux:list",
  tmuxNewSession: "tmux:new-session",         // creates tmux session + first window
  tmuxNewWindow: "tmux:new-window",
  sessionsProposeName: "sessions:propose-name",
  sessionsClosePreview: "sessions:close-preview",
  sessionsMaterialize: "sessions:materialize",
  sessionsClose: "sessions:close",
  sessionsWindowStatus: "sessions:window-status",
  tmuxRenameSession: "tmux:rename-session",
  tmuxRenameWindow: "tmux:rename-window",
  tmuxKillSession: "tmux:kill-session",
  tmuxKillWindow: "tmux:kill-window",
  tmuxSelectWindow: "tmux:select-window",

  // Git: detect worktrees under a cwd (for auto-populating sessions on project create)
  gitListWorktrees: "git:list-worktrees",
  // BET-246: create / remove a git worktree for a new chat session. The
  // renderer stamps the new path on the tmux window so clean-on-close
  // knows it can remove the worktree later.
  gitAddWorktree: "git:add-worktree",
  gitRemoveWorktree: "git:remove-worktree",

  // Directory autocomplete: given a partial path, list matching subdirectories
  fsListDirs: "fs:list-dirs",
  fsResolvePaths: "fs:resolve-paths",
  fsList: "fs:list",
  fsGitStatus: "fs:git-status",

  // BET-1091: create an empty, git-initialised scratch project directory
  // under `root`, returning the real absolute path for the session-creation
  // flow.
  projectCreateScratch: "project:create-scratch",

  // BET-786: probe the box for git repos + read their origins + detect the gh
  // CLI. Server-side only, cached in server memory for 60s.
  forgeProbe: "forge:probe",
  projectsStartTarget: "projects:start-target",

  // BET-788: forge read path. Both server-side only — the renderer stays
  // ignorant of forge identity; forge:pull-request takes a session cwd and the
  // server resolves cwd → origin → repo. forge:status reports connected/login
  // WITHOUT ever crossing a token.
  forgeStatus: "forge:status",
  forgePullRequest: "forge:pull-request",
  forgeDiff: "forge:diff",

  // BET-795: forge:inbox — the aggregated work inbox (assigned issues + review
  // requests + my red PRs). Box-side only; three cross-repo SEARCH queries.
  forgeInbox: "forge:inbox",

  // BET-794: forge write path. Both box-side only — the renderer never sees a
  // forge token. forge:ship pushes the current branch then opens a PR (only
  // after the renderer's human confirm). forge:merge merges with the head SHA
  // the user approved and surfaces the distinguished failure kind.
  forgeShip: "forge:ship",
  forgeShipPreview: "forge:ship-preview",
  forgeMerge: "forge:merge",

  // BET-798: rules registry + disconnect (Settings [G1]).
  forgeRulesList: "forge:rules-list",
  forgeDisconnect: "forge:disconnect",

  // BET-793: box-buffered draft review. All three are box-side only — the box
  // owns the draft (§3.4①), so a forge token never reaches the renderer.
  // forge:draft-get reads the current draft; forge:draft-comment mutates a
  // comment (add/edit/delete) or sets the verdict; forge:draft-submit flushes
  // the whole draft as ONE review, clearing it only on success.
  forgeDraftGet: "forge:draft-get",
  forgeDraftComment: "forge:draft-comment",
  forgeDraftSubmit: "forge:draft-submit",
  forgeThreadReply: "forge:thread-reply",

  // BET-796: fresh-box clone flow, all box-side (a forge token never reaches
  // the renderer). forge:device-start mints the GitHub device grant (returns a
  // renderer-safe shape, NEVER device_code); forge:device-poll drives the
  // countdown; forge:device-cancel backs out to [S4]. forge:repos lists the
  // clone picker's push-to repos; forge:clone-{start,status,cancel} run a
  // clone on the box with real progress.
  forgeDeviceStart: "forge:device-start",
  forgeDevicePoll: "forge:device-poll",
  forgeDeviceCancel: "forge:device-cancel",
  forgeRepos: "forge:repos",
  forgeCloneStart: "forge:clone-start",
  forgeCloneStatus: "forge:clone-status",
  forgeCloneCancel: "forge:clone-cancel",

  tmuxConfigStatus: "tmux:config-status",
  tmuxSetupConfig: "tmux:setup-config",     // backup user config, install manta's
  tmuxRestoreConfig: "tmux:restore-config", // restore user's backup

  // Clipboard (OSC 52 from remote → Mac system clipboard via Electron main)
  clipboardWriteText: "clipboard:write-text",
  // Read the current clipboard image as PNG ArrayBuffer (null if no image).
  // Called on demand after a screenshotDetected event — not polled.
  clipboardReadImage: "clipboard:read-image",
  // Read the current clipboard TEXT (BET-704: onboarding pair-link
  // clipboard prefill). Called on PairStep mount + window focus — never
  // polled. Only main can touch the OS clipboard.
  clipboardReadText: "clipboard:read-text",
  // Read an arbitrary local (Mac) file's raw bytes. Only main can touch the
  // OS filesystem — this is how the renderer gets bytes for a Desktop
  // screenshot detection (screenshotDetected source:"file") so it can then
  // upload them via uploadBuffer. NOT for remote/box files (see peekRemoteFile).
  readLocalFile: "fs:read-local-file",

  // Drag-and-drop file upload to a per-session remote tmp dir
  uploadFiles: "upload:files",
  // Clipboard-paste upload: send raw bytes from the renderer (e.g. a PNG from
  // the system clipboard) → main writes a temp file → scp to remote.
  uploadBuffer: "upload:buffer",

  // Click-to-peek: pull a remote file local + open in default app
  peekRemoteFile: "peek:remote-file",
  // Open a URL in the user's default browser
  openExternal: "shell:open-external",
  pageOpenLink: "pages:open-link",
  pageLinkClicked: "pages:link-clicked",
  // Comment mode of the open page panel (HTML artifacts step 4): while it is on, the main process's link gate refuses every page link request (windowSecurity.ts createLinkGate)
  pageCommentMode: "pages:comment-mode",

  // Native file-dialog bridge (BET-387). Opens Electron's
  // dialog.showOpenDialog (single file) and returns the chosen path. Used by
  // the custom-host SSH installer panel's "Identity file" Browse button —
  // only main can spawn a native picker, so the renderer asks through this
  // channel. Mirrors peekRemoteFile / revealInFolder (OS-integration-only,
  // never part of window.api / httpApi).
  dialogShowOpenFile: "dialog:show-open-file",

  // ---- Agent → laptop file push (outbox) ----
  // Pull a remote outbox file to the local downloads dir. Returns the saved
  // local absolute path. Deletes the remote source on success (one-shot mailbox).
  agentPullFile: "agent:pull-file",
  // BET-1156: the one desktop download-to-downloads path. Main fetches
  // `/api/download?path=<remotePath>` with the box token and writes the bytes
  // to `downloadsDir` (default `app.getPath("downloads")`), deduping a name
  // collision. Returns the saved local absolute path, or "" on failure. Every
  // desktop download (toast Save, inline-media preview + hover, artifacts
  // panel) funnels through this single bridged path.
  downloadFileToDownloads: "agent:download-to-downloads",
  // Reveal a local file in Finder / the OS file manager.
  revealInFolder: "shell:reveal-in-folder",
  // Windows only: recolour the OS caption-button overlay to follow the theme.
  // A background sync from the renderer, not a user control; a no-op elsewhere.
  setTitleBarOverlay: "window:set-title-bar-overlay",
  // main → renderer push: a new file appeared in the remote ~/.manta-outbox/.
  // Payload: { remotePath, name, size, sessionName?, autoPulled, localPath? }.
  // When config.allowAgentPush is on, main pulls first and sets autoPulled:true
  // + localPath; otherwise it's a confirm prompt (autoPulled:false).
  agentFileReady: "agent:file-ready",

  // ---- opencode chat-mode ----
  ptySpawn: "pty:spawn",
  ptyWrite: "pty:write",
  ptyResize: "pty:resize",
  ptyKill: "pty:kill",
  ptyEvent: "pty:event",

  // Which AI CLI TUI launchers (Claude Code, ...) are available on this box
  // right now — binary on PATH AND its opencode provider connected. Drives
  // the session-mode dropdown's launcher options (BET-138 refinement).
  launchersList: "launchers:list",
  // Flip ONE launch option on the box ({id, key, value}) → the updated launcher row.
  launchersSetFlag: "launchers:set-flag",

  // Per-window activity status, pushed every ~2s from a remote pane-capture poll
  statusEvent: "status:event",

  // Screenshot detection: main → renderer push when a new screenshot is
  // detected (clipboard image or new file on Desktop). Renderer shows a
  // "Add to chat?" toast. Payload: { source: "clipboard"|"file", path?: string }
  // path is only set for file-based detections (Desktop watcher).
  screenshotDetected: "screenshot:detected",

  // Deep-link pairing: main → renderer push when the OS delivers a
  // manta://pair?... URL (protocol handler). Payload: the raw URL string;
  // the renderer validates it with parsePairPayload and routes it into
  // the onboarding PairStep. Invalid URLs are dropped renderer-side.
  pairLinkReceived: "pair:link-received",

  // main → renderer push: the manta-server notification router decided the
  // desktop should show an OS notification. Relayed from the server's
  // `desktopNotify` bus event. Payload:
  // DesktopNotifyPayload. The renderer suppresses it if it's already viewing
  // that session, else shows it via the Notification API + deep-links on click.
  desktopNotify: "desktop:notify",
  // The project the window shows right now (a slug, or null), sent by the renderer to main so the presence beacon carries it (work modes S3/P9): the box sends no ping about a project on screen.
  presenceProject: "presence:project",

  // ---- opencode chat-mode ----
  // Fetch a session's transcript (one-shot HTTP call on the remote).
  // args[1] is an optional {limit} — opencode returns the chronological TAIL.
  opencodeMessages: "opencode:messages",
  // Fetch a single message by id (GET /session/{id}/message/{messageID}, ~20–80ms).
  // Used to splice a finalized/changed message into the renderer's transcript
  // during a live turn instead of re-pulling the whole (up to 3 MB) transcript.
  // Returns null on miss/error so the caller can fall back to a full refetch.
  opencodeMessage: "opencode:message",
  // The box-computed `context` / `cache` payloads for an idle session (WS11 D2):
  // the same objects the live stream frames carry; null before any billed /
  // completed turn.
  opencodeContext: "opencode:context",
  opencodeCache: "opencode:cache",
  // Live SSE stream from opencode, forwarded raw to the renderer. Renderer
  // filters by sessionID in the event payload.
  opencodeEvent: "opencode:event",
  // Stream lifecycle (legacy V1 channels). V2 has ONE global event stream owned
  // by manta-server, so the server registers no handler for these; the renderer
  // calls them through rpcOptional, which treats "no such channel" as a no-op.
  opencodeOpenStream: "opencode:open-stream",
  opencodeCloseStream: "opencode:close-stream",
  // Send a user prompt to a session. Returns when the server has accepted
  // the message (immediate); the assistant response streams via opencodeEvent.
  opencodePrompt: "opencode:prompt",
  // Interrupt the running generation for a session. The user's Stop: V2 then
  // runs pending STEERING input (interrupt?resume=true); queued prompts stay parked.
  opencodeAbort: "opencode:abort",
  // The session's pending user messages (V2 inbox), as the box interpreter's
  // snapshot `{epoch, rev, items}` — never a raw pass-through.
  opencodeInbox: "opencode:inbox",
  // Cancel one pending inbox item; the outcome is decided from authoritative
  // evidence only (`cancelled` | `delivered` | `unknown`).
  opencodeInboxCancel: "opencode:inbox-cancel",
  opencodeInboxSetDelivery: "opencode:inbox-set-delivery",
  // Permission approval flow — tools like Write/Edit/Bash pause until a reply.
  opencodePermissions: "opencode:permissions",
  opencodePermissionReply: "opencode:permission-reply",
  // Question tool flow — Claude asks structured multiple-choice questions.
  // V2: questions are forms — GET /api/session/{id}/form, reply via
  // POST …/form/{formID}/reply, reject via DELETE (see opencode.mjs).
  opencodeQuestions: "opencode:questions",
  opencodeQuestionReply: "opencode:question-reply",
  opencodeQuestionReject: "opencode:question-reject",
  // Model picker: list available models on the remote opencode server (with
  // provider secrets stripped before forwarding).
  opencodeModels: "opencode:models",
  // BET-1244: generic read-only routing decision for either surface (main|sub).
  routingChoose: "routing:choose",
  // BET-1244: Accounts "Try again" — clear a provider's out-of-credit flag.
  accountsRetry: "accounts:retry",
  // BET-1250: per-provider health snapshot for the merged Accounts list.
  accountsHealth: "accounts:health",
  accountsRowStates: "accounts:row-states",
  // BET-1537 (S5): "Send probe" on a custom endpoint row — force a health
  // probe against one endpoint key now, report both branches.
  accountsEndpointProbe: "accounts:endpoint-probe",
  // Multi-account & seats (spec 2026-10-08, §8 contract v2). Every channel takes
  // ONE object argument and answers a view (never a credential).
  accountsList: "accounts:list", // () → { providers: ProviderView[] }
  accountsSetMode: "accounts:set-mode", // ({provider, mode}) → ProviderView | {error}
  accountsSetActive: "accounts:set-active", // ({provider, seatId}) → ProviderView | {error}
  accountsRename: "accounts:rename", // ({provider, kind, id, label}) → ProviderView | {error}
  accountsAddSeat: "accounts:add-seat", // ({provider, accountId?, label?, requestId?}) → {seatId, connect} | {error}
  accountsSeatStatus: "accounts:seat-status", // ({seatId}) → SeatStatusResult
  accountsAddSeatConfirm: "accounts:add-seat-confirm", // ({seatId, newAccount}) → ProviderView | {error}
  accountsCancelSeat: "accounts:cancel-seat", // ({seatId}) → {ok:true}
  // Re-sign an EXISTING seat whose login died (spec 2026-10-15-seat-resign). A
  // separate flow id so a cancel can never touch the seat itself.
  accountsResignSeat: "accounts:resign-seat", // ({provider, seatId}) → ResignSeatResult
  accountsResignStatus: "accounts:resign-status", // ({flowId}) → ResignStatusResult
  accountsResignCancel: "accounts:resign-cancel", // ({flowId}) → {ok:true}
  accountsRemoveSeat: "accounts:remove-seat", // ({provider, seatId}) → ProviderView | {error}
  accountsSessionSeat: "accounts:session-seat", // ({sessionId}) → SessionSeat | null
  // BET-1249: the provider-agnostic model catalogue (models.dev) for the
  // renderer's "Models we couldn't identify" block — resolve opaque endpoint
  // ids and typeahead over every known model. Read-only; entry-level data.
  opencodeModelCatalog: "opencode:model-catalog",
  // Provider management: list/set custom providers + discover models.
  opencodeGetProviders: "opencode:get-providers",
  opencodeSetProviders: "opencode:set-providers",
  opencodeDiscoverModels: "opencode:discover-models",
  // Subagent management: list/set named subagent blocks in opencode.jsonc.
  opencodeGetSubagents: "opencode:get-subagents",
  opencodeSetSubagents: "opencode:set-subagents",
  // BET-123: reconcile the full model list against configured agent blocks +
  // AppConfig.deactivatedSubagents, applying only the diff. Returns the
  // resulting SubagentDef[]. Idempotent — safe to call on every card open.
  opencodeSyncSubagents: "opencode:sync-subagents",
  // Restarts the box's opencode systemd --user service so a subagent/
  // provider config write takes effect (opencode only re-reads `agent`/
  // `provider` blocks at startup). Destructive: drops every in-flight
  // opencode turn across all chat-mode windows. Callers must confirm with
  // the user before invoking this — see SubagentsCard's restart button.
  opencodeRestart: "opencode:restart",
  // What opencode would use if a prompt were sent without a model.
  opencodeDefaultModel: "opencode:default-model",
  // Current VCS branch for a working directory. SSE `vcs.branch.updated`
  // only fires on change, so the chat footer fetches the initial value on
  // mount via this channel.
  opencodeVcsBranch: "opencode:vcs-branch",
  // Session management: list/fork/compact/delete.
  opencodeListSessions: "opencode:list-sessions",
  opencodeForkSession: "opencode:fork-session",     // returns new sessionId
  opencodeCompactSession: "opencode:compact-session",
  // BET-949: read a single session's `agent` field (GET /session/{id}) so the
  // plan-mode toggle can seed from a session already set to plan outside
  // MantaUI, before the honesty sync's first event. Returns the agent name or
  // null when absent/unknown.
  opencodeSessionAgent: "opencode:session-agent",
  // Typeahead sources for the input area (@-mention files/agents, /-commands).
  opencodeCommands: "opencode:commands",
  opencodeAgents: "opencode:agents",
  opencodeFindFiles: "opencode:find-files",
  // BET-1023: configured opencode references (GET /api/reference) + the
  // writer for them (a config-file edit + live reload).
  opencodeReferences: "opencode:references",
  opencodeSetReferences: "opencode:set-references",
  // BET-698: server-side conversation search over opencode's SQLite
  // (messageSearch.mjs). Returns { supported, hits }.
  opencodeSearchMessages: "opencode:search-messages",
  // BET-1219: read-only spend/latency ledger over opencode's store.
  // Returns { supported, ...LedgerSummary }.
  ledgerSummary: "ledger:summary",
  // BET-1333: the Optimizer's memoized read model over the ledger. Returns
  // { supported, ...OptimizerSummary }.
  optimizerSummary: "optimizer:summary",
  // BET-1369: the Optimizer's WINDOWED consumption read. The window is
  // PER-CALL (24h/7d/30d) — `optimizer:summary` remains the fixed-30-day
  // shared read whose memo must not be perturbed by the card's selector.
  optimizerSeries: "optimizer:series",
  // Sticky-trims C1: per-model list prices (+ the unpriced connected models).
  optimizerPrices: "optimizer:prices",
  // Sticky-trims C6: declare a model's list price in opencode's config.
  opencodeSetModelCost: "opencode:set-model-cost",
  // Slash-command execution: invokes POST /session/{id}/command. Distinct
  // from opencode:prompt — the server treats commands specially (templates,
  // configured agent/model, etc.).
  opencodeRunCommand: "opencode:run-command",
  // /clear: drop the current session's history by creating a fresh opencode
  // session in the same directory, then re-stamping the tmux window's
  // @manta-session-id user-option. The renderer notices the new id and
  // unmounts/remounts ChatPanel.
  opencodeClearSession: "opencode:clear-session",
  // BET-421: bare opencode session create/delete with NO tmux window. Used
  // by the onboarding verifier to spin up an ephemeral session, send one
  // probe prompt, confirm a real assistant reply, and delete the session
  // — leaving no project and no session behind on the box. Mirrors the
  // throwaway-session pattern opencode:generate-title already uses
  // server-side, exposed here so the renderer can drive the staged UI.
  opencodeCreateEphemeralSession: "opencode:create-ephemeral-session",
  opencodeDeleteSessionRaw: "opencode:delete-session-raw",
  // Auto-rename: generate a short 1-2 word title for a session by spawning a
  // throwaway opencode session, prompting it to summarize the conversation,
  // then deleting it. Returns the RAW model reply (renderer sanitizes). Used
  // by ChatPanel when AppConfig.autoRenameSessions is enabled.
  opencodeGenerateTitle: "opencode:generate-title",
  // ---- subscription provider auth (BET-308 / BET-309) ----
  // Single discriminated channel for connecting/disconnecting the paid
  // subscription providers (Claude via the local CLI plugin, Codex via
  // opencode's native ChatGPT OAuth, Kimi via an API key). One channel,
  // not five: every action shares the same renderer→server hop and the
  // action discriminator (`status` / `start` / `code` / `key` /
  // `disconnect`) routes to the matching opencode.mjs proxy. Policy —
  // which method index to use, which UI to render — lives in
  // src/server/subscriptionProviders.mjs; this channel is purely the wire.
  // `key` carries the API-key secret renderer→box; the server writes it
  // into opencode's auth store and never echoes it back, not in the
  // return value and not in any log line.
  opencodeProviderAuth: "opencode:provider-auth",
  // BET-354: explicitly cancel an in-flight Claude login session. Called
  // from the renderer's claude connect card when the user hits ×/Cancel
  // or retries after a failure. Drops the server-side metadata; the
  // renderer is responsible for the matching pty:kill (the pty bus is
  // shared with every other terminal, so cancellation here + pty:kill
  // there = full teardown).
  claudeLoginCancel: "claude:login-cancel",
  // BET-421 §E: probe whether the `claude` CLI is installed on the box, so
  // the connect card can run the lazy installer before sign-in when it
  // isn't. Returns { installed, path }.
  opencodeClaudeCliStatus: "opencode:claude-cli-status",

  // ---- voice (Groq STT + lightweight classifier) ----
  // Renderer captures audio via MediaRecorder, ships the ArrayBuffer to
  // main/server, which posts multipart to api.groq.com so the API key never
  // touches the renderer process. Same channel + shape on desktop and
  // mobile transports. Returns the raw transcript.
  voiceTranscribe: "voice:transcribe",
  // BET-837: list a session's voice notes (metadata only — no audio bytes).
  // Audio rides the REST GET /api/voice/<id>; this channel returns the notes
  // a client renders as text-first bubbles. Same shape as voice:transcribe
  // (single round trip over /rpc, JSON only).
  voiceListNotes: "voice:list-notes",

  // ---- onboarding pairing (BET-49) ----
  // Exchange a 6-digit pairing code for the box's { boxToken, boxId } via
  // POST <serverUrl>/auth/claim, and on success persist { serverUrl, boxId,
  // boxToken } to config (which flips transport mode to "http"). Distinct from
  // the mobile client's own claim (renderer/api/httpApi submitPairingCode →
  // localStorage): desktop main owns the fetch so it can write config.json.
  // Input: { serverUrl, code }. Result: the classified ClaimOutcome
  // (src/shared/claim.mjs) — never throws for a normal auth failure.
  authClaim: "auth:claim",
  // Mint a one-time pairing code for mobile device pairing (BET-80).
  // POST <serverUrl>/auth/pair → { pairing_code, box_id, expiresAt }
  // The desktop renders the code in a QR (manta://pair?id=<boxId>&token=<code>)
  // and lets the mobile app scan it. Main owns the fetch over the SSH tunnel.
  // Result: { pairingCode, boxId, expiresAt } or { error }.
  authPair: "auth:pair",
  // BET-357 §2: "Remove this box from the device that holds the current
  // box_token". The desktop Settings → Connection → "Remove box" action
  // triggers this channel. Main does DELETE <serverUrl>/auth/revoke with the
  // current box_token as Bearer (see src/main/unpair.ts + src/server/auth.mjs
  // revoke), then ALWAYS clears the local config entry — including the
  // unreachable-box path, which still succeeds locally per the spec.
  // Input: none (main reads serverUrl/boxToken from the live config). Result:
  // an UnpairOutcome (src/shared/unpair.mjs) — a structured note that the
  // renderer's Settings panel surfaces as either a clean success or a
  // "remote revocation didn't happen, but local credentials are gone" note.
  authUnpair: "auth:unpair",

  // ---- scheduled prompts (manta-server owned) ----
  // Schedules are a manta-SERVER concept (durable jobs fired by the always-on
  // box process), NOT an opencode concept — so they get their own channels
  // that hit manta-server's /api/schedule rather than routing through the
  // opencode client. Created by the remote AI's global `schedule` opencode
  // tool; listed/deleted by the ScheduledTasksCard UI. Desktop reaches the
  // server store over its existing SSH -L 18787 forward (src/main/schedule.ts);
  // mobile is in-process (src/server/rpc.mjs → schedule.mjs).
  scheduleList: "schedule:list", // (sessionId?) → ScheduledJob[]
  scheduleDelete: "schedule:delete", // (id) → { deleted: boolean }
  scheduleCreate: "schedule:create", // (input) → { ok, job?, error? } (BET-739 usage reset actions)

  // ---- the user's own servers (manta-server owned; #486, shapes in shared/servers.ts) ----
  serversList: "servers:list", // () → ServersList | ServersError
  serversAddCommand: "servers:addCommand", // () → ServersAddCommand | ServersError
  serversRemove: "servers:remove", // ({ id }) → ServersRemoved | ServersError
  serversSetLimit: "servers:setLimit", // ({ key, value, id? }) → ServersSaved | ServersError
  serversTime: "servers:time", // () → SandboxTime | ServersError
  serversTimeSteps: "servers:timeSteps", // ({ id }) → TimeSteps | ServersError

  // ---- routines (manta-server owned; docs/superpowers/specs/2026-10-30-routines-design.md §5.1) ----
  routinesSummary: "routines:summary", // () → RoutinesSummary
  routinesGet: "routines:get", // (id, {beforeSeq?, findingsOnly?}) → RoutineDetail
  routinesCreate: "routines:create", // (RoutineInput) → Routine
  routinesUpdate: "routines:update", // (id, Partial<RoutineInput>) → Routine
  routinesDelete: "routines:delete", // (id) → { deleted }
  routinesRunNow: "routines:run-now", // (id) → { run, alreadyQueued }
  routinesRunGet: "routines:run-get", // (runId) → { run, routine, prevRunId, nextRunId }
  routinesMarkRead: "routines:mark-read", // (runIds | "all") → { updated }
  routinesMemorySet: "routines:memory-set", // (id, text) → { ok }
  routinesSendToChat: "routines:send-to-chat", // ({ runId, text, files? }) → { ok, sessionId, messageId, chatName }
  routinesConvertPreview: "routines:convert-preview", // (followupId) → { instructions, memory, rewritten }
  routinesConvertCommit: "routines:convert-commit", // (followupId, RoutineInput & {memory}) → Routine
  routinesMoveToChat: "routines:move-to-chat", // (id, target) → { routine, followup }
  routinesMoveBack: "routines:move-to-routines", // (id) → Routine

  // ---- subscription plan usage (manta-server owned; BET-737) ----
  // Read-only: the current UsageSnapshot[] cache maintained by the usage
  // poller (src/server/usage.mjs). NOT the context-window indicator — see
  // the UsageSnapshot/UsageWindow doc comment above for that boundary.
  usageList: "usage:list", // () → UsageSnapshot[]
  // Multi-account: the per-seat snapshots behind the provider aggregate above.
  usageListSeats: "usage:list-seats", // () → UsageSnapshot[] (each with seatId/accountId/…)

  // ---- usage-limit stopped conversations (manta-server owned; BET-1047) ----
  // Durable box-side record of conversations stopped by a plan-usage limit
  // (src/server/stoppedStore.mjs). list → { records, lastLooked }; arm /
  // disarm / stamp-last-looked mutate the record and publish
  // `usage-stopped.updated`. Single source for the sidebar indicator + the
  // resume modal.
  usageStoppedList: "usage-stopped:list", // () → { records, lastLooked }
  usageStoppedArm: "usage-stopped:arm", // (conversation) → void
  usageStoppedDisarm: "usage-stopped:disarm", // (conversation) → void
  usageStoppedStampLastLooked: "usage-stopped:stamp-last-looked", // () → void
  // WS09 box views (09-models-usage.md "Server-first")
  usageStoppedView: "usage-stopped:view", // () → UsageResumeView
  usageStoppedApply: "usage-stopped:apply", // ({selected, dryRun?}) → UsageResumeApplyReply
  usageAlerts: "usage:alerts", // () → UsageAlertsList
  usageRemindAtReset: "usage:remind-at-reset", // ({key, sessionID}) → UsageRemindReply
  modelsTable: "models:table", // () → ModelsTableResult
  modelsPicker: "models:picker", // () → ModelsPickerResult
  modelsSetDefault: "models:set-default", // ({key|null}) → ModelsWriteReply
  modelsSetMain: "models:set-main", // ({key,on}) → ModelsWriteReply
  modelsSetSub: "models:set-sub", // ({key,on}) → ModelsWriteReply
  modelsRetrySubSync: "models:retry-sub-sync", // () → ModelsWriteReply
  modelsOptIn: "models:opt-in", // ({keys}) → ModelsWriteReply
  modelsSetOverride: "models:set-override", // ({key,fields}) → ModelsWriteReply
  modelsUnidentified: "models:unidentified", // () → UnidentifiedList
  modelsDeclare: "models:declare", // ({key,catalogId}|{key,form}) → ModelsDeclareReply
  modelsSetPrice: "models:set-price", // ({providerID,modelID,draft}) → ModelsSetPriceReply

  // ---- per-session model prefs (manta-server owned; BET-1279) ----
  // Durable box-side record of per-conversation model selection (provider+
  // model, variant, fast flavour) + the recent-choices list
  // (src/server/modelPrefs.mjs). get → { sessions, recents }; set upserts /
  // deletes a session's selection and/or replaces recents; seed is the
  // one-shot non-destructive migration each client runs. Mutations publish
  // `model-prefs.updated` ({sessionId} hint); clients refetch.
  modelPrefsGet: "model-prefs:get", // () → { sessions, recents }
  modelPrefsSet: "model-prefs:set", // ({ sessionId?, selection?, recents? }) → void
  modelPrefsSeed: "model-prefs:seed", // ({ sessions?, recents? }) → void

  // ---- session progress (manta-server owned; BET-790) ----
  // Read-only: the durable progress record for a session (written by the AI's
  // `progress_report` opencode tool → POST /api/progress). Desktop + mobile
  // reach it over the same /rpc surface.
  progressGet: "progress:get", // (sessionId?) → ProgressRecord | null

  // ---- secrets (manta-server owned) ----
  // A secure key→value store on the box. The user adds/edits secrets in the
  // SecretsCard UI; the VALUE never leaves the box and is never returned here
  // (list yields metadata only). The remote AI reads secrets through its global
  // `secret_list` / `secret_provide` opencode tools (POST /api/secrets/provide,
  // which materializes the value to a 0600 file and returns only the path) —
  // NOT through these UI channels. Desktop reaches the server store over its
  // SSH -L 18787 forward (src/main/secrets.ts); mobile is in-process
  // (src/server/rpc.mjs → secrets.mjs).
  secretsList: "secrets:list", // (sessionId?, all?) → SecretMeta[]
  secretsSet: "secrets:set", // (SecretInput) → { ok, meta? , error? }
  secretsUpdate: "secrets:update", // (id, SecretPatch) → { ok, meta?, error? }
  secretsSessionInfo: "secrets:session-info", // (ids: string[]) → Record<id, SecretSessionInfo>
  secretsDelete: "secrets:delete", // (id) → { deleted: boolean }

  // ---- inbound webhooks (manta-server owned) ----
  // External actors POST to a public /hook/<token> route to wake a chat session
  // with an event (the push counterpart to scheduled polling). CREATED by the
  // remote AI's global `webhook` opencode tool (which gets the URL + signing
  // secret); the UI only LISTS + REVOKES (the secret is shown once at create,
  // never re-exposed). Desktop reaches the server store over its existing
  // SSH -L 18787 forward (src/main/webhook.ts); mobile is in-process
  // (rpc.mjs → webhooks.mjs).
  webhookList: "webhook:list", // (sessionId?) → WebhookMeta[]
  webhookDelete: "webhook:delete", // (id) → { deleted: boolean }

  // ---- published serve-page registry (manta-server owned) ----
  // Read-only: returns the box's published-page registry so the artifacts
  // panel can render it. Pages are published/stopped by the AI's global
  // `serve_page` / `stop_page` opencode tools (POST /api/serve-page), not by
  // a UI channel. Desktop + mobile both reach the server store over /rpc
  // (httpApi); a read has no server write counterpart.
  servePageList: "serve-page:list", // () → ServedPageMeta[]

  // Registry of the box's ~/.manta-outbox mailbox (files the AI dropped for
  // the user to retrieve). Read-only. The source file is
  // removed on download (one-shot mailbox), so an entry can drop out on its
  // own. Mirrors src/shared/types.ts OutboxFile / src/server/outbox.mjs
  // listOutbox rows.
  outboxList: "outbox:list", // () → OutboxFile[]

  // ---- background delegation jobs (manta-server owned) ----
  // Background jobs are started by the AI's global `delegate` opencode tool
  // (POST /api/delegate); the UI only LISTS / STOPS / DELETES via these
  // channels (no create channel — see src/server/rpc.mjs). Each job is a real
  // chat-mode tmux window + opencode session in its own git worktree, so it
  // already appears in the sidebar; the jobs card manages the lifecycle and
  // the per-row activity summary. Desktop + mobile both reach the server
  // store over /rpc (httpApi). list returns the full job record; stop aborts
  // the child session and marks the job `stopped`; delete removes the tmux
  // window + worktree (force:false — refuses a dirty worktree with
  // {ok:false, reason:"dirty"}) and drops the record.
  delegateList: "delegate:list", // (sessionId?) → DelegateJob[]
  delegateStart: "delegate:start", // ({prompt, sessionID, directory, model?}) → { ok, error? } — BET-795 inbox Delegate in background
  delegateOpenSession: "delegate:open-session", // ({ jobId }) → { ok: true, tmuxSession, windowIndex } | { ok: false, error } — focuses (or re-creates) the job's chat window
  delegateStop: "delegate:stop", // (id) → { ok: boolean, error?: string, reason?: string }
  delegateResume: "delegate:resume", // (id) → { ok: true, job } | { ok: false, error, retriable? } — a paused task starts again in its worktree
  delegateDelete: "delegate:delete", // (id) → { ok: boolean, error?: string, reason?: string }
  delegatePendingApprovals: "delegate:pending-approvals", // (sessionId?) → DelegateApproval[]
  delegateApprove: "delegate:approve", // ({id, tools?}) → { ok: boolean, error?: string } — error = the box refused the rules (the approval stays pending)
  delegateJobForSession: "delegate:job-for-session", // ({ sessionId }) → DelegateJobForSession — is this session a read-only background job, and the bar's copy
  delegateDecline: "delegate:decline", // (id) → { ok: boolean }

  // ---- Agents, Phase 1 (spec docs/superpowers/specs/2026-11-22-agents-phase1.md) ----
  agentsList: "agents:list", // () → AgentInfo[]
  agentsCreate: "agents:create", // (AgentCreateInput) → AgentInfo; throws with a human message
  agentsDispatch: "agents:dispatch", // (AgentDispatchInput) → { jobId }; throws with a human message
  agentsOpenChat: "agents:open-chat", // ({ slug, sessionId? }) → { tmuxSession, windowIndex }; throws with a human message
  agentsOpenSessionChat: "agents:open-session-chat", // ({ sessionId }) → { tmuxSession, windowIndex }: opens that very chat in a window of its project's workspace (Needs you, a question whose chat was closed); throws with a human message, e.g. the chat is gone
  agentsOpenProjectChat: "agents:open-project-chat", // ({ project: slug | null }) → { sessionId?, tmuxSession, windowIndex }: the project's designated thread, else its most recent chat with Manta, else a new one; throws with a human message
  agentsSettingsSet: "agents:settings-set", // ({ slug, field, value }) → { outcome, change }; a refusal is a sentence
  agentsClearChat: "agents:clear-chat", // ({ slug, fromSessionId? }) → { sessionId, windowIndex } — "New conversation"
  agentsChats: "agents:chats", // () → { [slug]: sessionId } (each agent's recorded conversation)
  agentsDeleteConversation: "agents:delete-conversation", // ({ slug, sessionId, earlierParts }) → { deleted, failed, windowsClosed }: the whole conversation (every part of its handoff chain)
  agentsConversations: "agents:conversations", // ({ lines? }) → { conversations: AgentConversation[] }, newest first
  agentsApprovedModels: "agents:approved-models", // () → string[] ("provider/model" keys the Model select offers)
  // ---- Topics in the project chat (consolidated work, phase 3; wire shapes in topicsWire.ts). Every channel takes a SESSION id; an older box rejects "unknown rpc channel" ----
  topicsThread: "topics:thread", // ({ sessionId }) → TopicThread
  topicsList: "topics:list", // ({ sessionId, include: "older" }) → { supported: true, topics } | { supported: false }
  topicsMembership: "topics:membership", // ({ sessionId }) → TopicMembership
  topicsMove: "topics:move", // ({ sessionId, messageId, toTopicId | null }) → TopicMoveResult
  topicsUndoMove: "topics:undo-move", // ({ undoToken }) → { ok: true } | { ok: false, error }
  topicsSeen: "topics:seen", // ({ sessionId, at, outcomeTopicIds? }) → { ok: true }
  // ---- Agents, Phase 3 (spec docs/superpowers/specs/2026-11-23-agents-phase3-autonomy.md) ----
  agentsAutonomyGet: "agents:autonomy-get", // () → AutonomySettings; an older box rejects "unknown rpc channel"
  agentsAutonomySet: "agents:autonomy-set", // (AgentAutonomy) → AutonomySettings; throws with a human message

  // ---- APNs native-push registration (BET-181) ----
  // iOS Capacitor app registers its APNs device token so the server can
  // fan out native pushes alongside Web Push (VAPID). Server-side store
  // lives in src/server/push.mjs (apns-tokens.json). Same 6-site pattern
  // as schedule:* — desktop preload invokes the IPC channel, httpApi.ts
  // POSTs /rpc/push:register-apns on the mobile/web transport. Both
  // transports call the same push.addApnsToken() on the server side.
  // Renderer's window.api.pushRegisterApns(token) → Promise<{ok, count}>.
  pushRegisterApns: "push:register-apns", // (token) → { ok: boolean, count: number }

  // ---- auto-update (electron-updater) ----
  // Desktop-only. Main checks for updates on launch, downloads silently in the
  // background, then pushes updateAvailable / updateDownloaded events to the
  // renderer. The renderer shows a "Restart to update" prompt when the download
  // completes. The renderer calls autoUpdateDownload / autoUpdateInstall to
  // trigger the download and the restart, respectively.
  autoUpdateDownload: "autoUpdate:download",          // renderer → main: trigger download
  autoUpdateInstall: "autoUpdate:install",            // renderer → main: trigger restart+install
  autoUpdateAvailable: "autoUpdate:available",        // main → renderer: an update is available
  autoUpdateDownloaded: "autoUpdate:downloaded",      // main → renderer: update is ready to install
  // renderer → main: check NOW and RESOLVE with the verdict. Distinct from the
  // event channels above on purpose: a user who presses "Check for updates"
  // needs a definite answer including "you are up to date", and the event pair
  // can only ever report the positive case (`update-not-available` was
  // log-only). electron-updater's checkForUpdates() already resolves with
  // `{isUpdateAvailable, updateInfo}`, so the awaited round-trip is exact
  // rather than a timeout-and-guess over events.
  autoUpdateCheck: "autoUpdate:check",                // () → DesktopUpdateCheck
  // main → renderer: download progress (0-100) while a manual download runs.
  // Without it a large DMG/ZIP download looks like a dead button for minutes.
  autoUpdateProgress: "autoUpdate:progress",          // main → renderer push
  // main → renderer: an update failed TERMINALLY (integrity/permission — see
  // shared/updateError.mjs). Transient network errors are NOT forwarded. This
  // channel exists because a silent `console.warn` on updater errors let two
  // releases (0.0.13, 0.0.14) ship with an unusable update feed and nobody
  // noticed — the app simply stopped updating without ever saying so.
  autoUpdateError: "autoUpdate:error",

  // ---- server version (BET-180, BET-428) ----
  // Returns the manta-server's package.json version (read once at server startup,
  // served by GET /api/version for non-renderer clients AND by this in-process
  // RPC channel for the renderer — single source of truth on the box, never
  // drifts between surfaces). Display-only foundation for client/server skew
  // detection; gating / banner / force-update logic lands in a later phase.
  // BET-428 added `opencodeVersion` (the pinned OpenCode version the release
  // ships) so Settings → About can render it without a new IPC channel.
  getServerVersion: "server:version",                 // () → { version: string, minClient: string, opencodeVersion: string, capabilities?: string[] }

  // ---- server self-update apply (BET-225 stage 3) ----
  // Trigger the server's `scripts/self-update.sh` (git fetch + reset --hard
  // origin/main + npm ci --omit=dev + systemctl --user restart manta-server).
  // The handler is fire-and-forget — the restart will kill the process
  // mid-run, so any caller that awaits past the RPC send may never see a
  // response. Modeled on `opencode:restart` (single-purpose server action).
  serverUpdateApply: "server:update-apply",           // () → void

  // ---- server update check on demand ----
  // Runs the server-update poller's own tick immediately and returns its
  // verdict, so Settings → About's "Check for updates" button (and the
  // desktop's check-on-connect) never has to wait out the poll interval. Shares
  // the poller's tick rather than re-implementing fetch+compare, so the button
  // and the banner can never disagree.
  serverUpdateCheck: "server:update-check",           // () → ServerUpdateCheck

  // ---- single-CLI update (BET-1162, server half; consumed by BET-1159) ----
  // Upgrade exactly ONE installed box CLI by
  // catalog id, reusing the cached CLI detector + the shared runUpgrade spawn.
  // Returns {ok, before?, after?, changed?, error?} — never rejects. This is
  // the per-row action behind BET-1159 (renderer per-row split).
  serverCliUpdate: "server:cli-update",               // (cliId: string) → CliUpdateResult

  // ---- client version (BET-225 stage 3) ----
  // Returns the desktop app's own version via Electron's `app.getVersion()`
  // (which reads the same package.json the server uses). Renderer combines
  // this with the server's `minClient` (from getServerVersion) via
  // isClientTooOld() to decide whether to render the non-dismissible skew
  // banner. Renderer-only — httpApi returns a baked-in fallback on
  // mobile/web where there's no Electron app to ask.
  clientVersion: "client:version",                    // () → { version: string }

  // ---- server-update available push (BET-225 stage 3) ----
  // Mirrors the desktopNotify pattern: main subscribes to manta-server's
  // /events SSE stream, filters on kind === "serverUpdateAvailable", and
  // forwards the payload to the renderer via this IPC channel. The renderer
  // subscribes through `onServerUpdateAvailable` (httpApi) and renders the
  // shared UpdateBar component (same component as the desktop
  // `autoUpdateDownloaded` prompt, just a different message + button label).
  serverUpdateAvailable: "server:update-available",   // main → renderer push

  // ---- plugins (BET-189 / BET-190) ----
  // The renderer reads the plugin registry via this channel (the Settings →
  // Plugins tab polls every 10s while open). Backed by
  // GET /api/plugins/registry on the server side; the Mac executor's PUT
  // publishes the entries. Same 6-site wiring as schedule:*
  // (types → shared/api → httpApi → rpc.mjs → server/plugins.mjs).
  // → PluginRegistryRow[]
  pluginsRegistry: "plugins:registry",
  // `pluginsEnabled` is a Mac-machine-local toggle (BET-207): it controls
  // whether THIS Mac runs plugins, so it persists to the Mac-local config
  // (read by capExecutor at start time) — NOT the box config that
  // `configGet`/`configUpdate` round-trip through httpApi. Routed via the
  // preload bridge (window.__mantaPreload.pluginsSetEnabled / pluginsGetEnabled)
  // exactly like configGet, which is also handled locally in main on
  // HTTP mode so the renderer can read Mac-local state without an httpApi
  // round-trip to the box.
  pluginsSetEnabled: "plugins:set-enabled",  // (value: boolean) → void
  pluginsGetEnabled: "plugins:get-enabled",  // () → boolean

  // ---- SSH installer (BET-355 — Stage 4) ----
  // The desktop can drive a box install over SSH — pick a host alias from
  // the user's ssh_config, watch preflight + install progress, end up paired
  // with no terminal interaction. The whole flow lives in src/main/installer/
  // (the architectural rule: SSH is installer-only, never reachable from the
  // running app). Channels are the renderer's only handle on the installer
  // module; events stream back on `installerEvent`.
  //
  // Renderer's view of the world:
  //   listHosts        → SshHostEntry[]  — populate the alias picker
  //   installStart({alias})
  //                   → { handleId }   — runs preflight (phase 1, in main)
  //                                      then the install; renderer listens
  //                                      to `installerEvent` until it exits.
  //   installCancel({handleId})
  //                   → void          — SIGTERM the in-flight install; safe
  //                                      even if the handle is already done
  //   installMintAndClaim({alias, claimUrlOverride?})
  //                   → ClaimOutcome   — runs `manta pair` over SSH on the
  //                                      already-installed box, claims the
  //                                      resulting code, and persists the
  //                                      box credentials through the
  //                                      existing claim path (single
  //                                      config writer per BET-355
  //                                      constraint #4).
  //   installState()  → { active, stage, logTail, preflight } — renderer
  //                                       queries on mount to recover state.
  //   installGetDiagnostics({preflight, stage, logTail, alias})
  //                   → string         — redacted diagnostics blob for the
  //                                      "Copy diagnostics" action.
  installerListHosts: "installer:list-hosts",
  installerStart: "installer:start",
  installerCancel: "installer:cancel",
  installerMintAndClaim: "installer:mint-and-claim",
  installerState: "installer:state",
  installerGetDiagnostics: "installer:get-diagnostics",
  // installerTrustHost (BET-361): the renderer's answer to a paused
  // `fingerprint` event — trust=true writes the host key to
  // ~/.ssh/known_hosts and resumes the install; trust=false (or a cancel)
  // aborts with a preflight-failed event.
  installerTrustHost: "installer:trust-host",
  // installerAskpassRespond (BET-360): the renderer's answer to a paused
  // `passphrase` event. passphrase=non-empty string → main creates an
  // askpass session and re-runs preflight with SSH_ASKPASS enabled;
  // passphrase=null → the user cancelled → the install aborts with a
  // preflight-failed event (same shape as a declined trust prompt).
  installerAskpassRespond: "installer:askpass-respond",
  // installerEvent is the main → renderer push channel (mirrors the
  // pairLinkReceived pattern). Payload is a discriminated union:
  //   { kind: "line", handleId, text }
  //   { kind: "stage", handleId, stage }
  //   { kind: "preflight-failed", handleId, failures }
  //   { kind: "fingerprint", handleId, fingerprint }   (BET-361 — pause for trust)
  //   { kind: "secret", handleId, secretKind, prompt } (BET-360/979 — pause for key passphrase or sudo password)
  //   { kind: "done", handleId, code, signal }
  //   { kind: "error", handleId, message }
  installerEvent: "installer:event",
} as const;

// BET-698: a ⌘F conversation search hit returned by the server-side
// messageSearch query (`opencode:search-messages`). Crosses the wire, so it
// lives in shared/types (moved verbatim from the deleted renderer
// searchTranscript — the UI is unchanged); `sessionId` is new (the server
// returns a flat list the client groups by).
export type TranscriptHit = {
  sessionId: string;
  /** `thread: true` searches only: the live session of the hit's conversation (the one to open). */
  openSessionId?: string;
  messageId: string;
  role: "user" | "assistant";
  pre: string;
  match: string;
  post: string;
  timeCreated: number | null;
};

// WS06 (server-first): the box groups and labels the hits of
// `opencode:search-messages` (`groups`). `label` is the only title policy —
// "<workspace> › <name>", or the session id when either is unknown; clients
// show it verbatim.
export type TranscriptHitGroup = {
  sessionId: string;
  isCurrent: boolean;
  workspace: string | null;
  name: string | null;
  label: string;
  hits: TranscriptHit[];
};

// BET-1219: read-only spend/latency ledger over opencode's store
// (`ledger:summary` RPC). Crosses the wire, so it lives in shared/types.
// The four cacheShare fractions sum to ~1 (±0.001): each is that bucket's
// share of the summed billed token cost proxy (input + output + cacheRead +
// cacheWrite). Arrays are sorted by cost descending. p50Ms/p90Ms are null
// below 5 timed turns. `supported:false` = the box can't read opencode.db.
export type LedgerSummary = {
  supported: boolean;
  totals: { turns: number; cost: number; input: number; output: number; cacheRead: number; cacheWrite: number };
  cacheShare: { output: number; cacheRead: number; cacheWrite: number; input: number };
  byModel: {
    key: string; // "providerID/modelID"
    turns: number;
    cost: number;
    costPerTurn: number;
    outPerTurn: number;
    tokensPerSec: number;
    p50Ms: number | null;
    p90Ms: number | null;
  }[];
  byAgent: { agent: string | null; isChild: boolean; turns: number; cost: number; costPerTurn: number }[];
  byProject: { directory: string; turns: number; cost: number }[];
  // false: the box ran out of time, the figures cover only the turns since `coveredFromMs`. Absent on an older box.
  complete?: boolean;
  coveredFromMs?: number;
  // WS09 SF-M6: box-computed render model; absent on an older box.
  view?: LedgerView;
};

// BET-1333: the Manta Optimizer's P1.1 read model (`optimizer:summary` RPC).
// Crosses the wire, so it lives in shared/types. `totals`/`cacheShare` reuse
// the ledger `aggregate` shape; `dailySeries` is a zero-filled local-day
// tokensSent graph over `windowDays`, oldest→newest; `bySession` is the top 20
// sessions by cost. BET-1335 fills the `counterfactual` placeholder: each
// `dailySeries` day gains a `maskedTokens` (0 where no counterfactual) = the
// observe-mode "what manta WOULD trim" line; each top-20 `bySession` entry
// gains `savedPct`; and the `counterfactual` key itself holds the raw store
// fields. BET-1336 fills the `windows` placeholder: the quota-window usage
// list with a per-window `forecastPct` (the forecast-at-reset tick; null when
// history is too thin). `ttl` is the measured effective Anthropic prompt-cache
// TTL (BET-1340): `measuredMs` is what the ledger shows actually happened,
// `confidence` is "measured" when enough idle-gap observations exist and
// "default" otherwise, `observations` is how many pairs the measurement used,
// and `configuredMs`/`matched` compare it against what opencode is set to
// send (null when there is no readable configured TTL). The renderer shows the
// Cache-hit detail ("TTL 5m measured" / "TTL 1h measured" / "TTL 5m default")
// from `measuredMs` + `confidence` (BET-1341). `ttl` is null only when the
// summary builder has no measurement at all.
// `supported:false` = the box can't read opencode.db.
export type OptimizerSummary = {
  supported: boolean;
  windowDays: number;
  totals: { turns: number; cost: number; input: number; output: number; cacheRead: number; cacheWrite: number };
  cacheShare: { output: number; cacheRead: number; cacheWrite: number; input: number };
  // Sticky-trims (v3): `actualTrimmedTokens` = really removed from requests,
  // `potentialTrimmedTokens` = simulated while the switch is off — never pooled.
  // `maskedTokens` is an ALIAS of potentialTrimmedTokens (pre-v3 name).
  dailySeries: {
    day: string;
    tokensSent: number;
    actualTrimmedTokens: number;
    potentialTrimmedTokens: number;
    maskedTokens: number;
  }[]; // "YYYY-MM-DD", oldest→newest
  bySession: { sessionID: string | null; turns: number; cost: number; tokensSent: number; savedPct: number }[];
  ttl: {
    measuredMs: number;
    confidence: "default" | "measured";
    observations: number;
    configuredMs: number | null;
    matched: boolean | null;
  } | null;
  counterfactual: {
    dailySeries: {
      day: string;
      actualTrimmedTokens: number;
      potentialTrimmedTokens: number;
      maskedTokens: number;
    }[];
    // Per-session running total of tokens ACTUALLY removed (maskedTokens = alias).
    bySession: Record<string, { actualTrimmedTokens: number; maskedTokens: number }>;
  } | null;
  windows: {
    provider: string;
    planLabel?: string;
    windowLabel: string;
    kind?: string;
    pct: number;
    resetsAt: number | null;
    forecastPct: number | null;
    // BET-1347: per-window pacing pressure for the chip under the gauge.
    // `tokensPerPct` null → no pressure signal yet (neutral chip).
    deficit: number | null;
    tokensPerPct: number | null;
  }[];
  // BET-1347: the optimizer's trust surface — every parameter change it made
  // on its own, with the evidence used. Most recent first, capped at 50.
  activity: {
    entries: {
      id: string;
      ts: number;
      kind: "tune" | "eco" | "compaction" | "guardrail" | "seat-move";
      subject: string;
      from?: string | number;
      to?: string | number;
      verdict: "kept" | "rolled-back" | "applied";
      evidence: Record<string, string | number>;
      revertedAt?: number;
    }[];
  };
  // BET-1347: the "X of Y in background" compaction stat, or null until the
  // scheduler has attempted a compaction (never a fabricated zero).
  compaction: { background: number; total: number } | null;
  // BET-1347: metered (pay-per-token) endpoints — a slim role+price row with
  // NO gauge (a metered endpoint has no window and never resets, so there is
  // nothing to fill). [] → the section is absent.
  metered: {
    name: string;
    role: string;
    price: string;
  }[];
  // WS09 SF-M7: box-computed render model; absent on an older box.
  view?: OptimizerSummaryView;
};

// BET-1369: the window selector on the optimizer card. The window is PER-CALL:
// `optimizer:series` reads only the requested span — it does NOT parameterise
// `optimizer:summary` (whose single 10 min memo is shared by four consumers
// besides this card).
export type OptimizerRange = "24h" | "7d" | "30d";

// BET-1369: the windowed consumption series (`optimizer:series` RPC), matched
// to optimizer/series.mjs's buildOptimizerSeries return. `series` is zipped on
// bucket key so the sent/trim lines are always the same length; `t` is the
// epoch-ms START of each bucket (the renderer never re-parses a date string).
// `supported:false` = the box can't read opencode.db.
//
// Sticky trims (v3): ACTUAL (really removed from requests) and POTENTIAL
// (simulated while the switch is off) are separate and never pooled. Raw usage
// = tokensSent + actualTrimmedTokens only; potential is its own line.
// `maskedTokens` is an ALIAS of potentialTrimmedTokens (the pre-v3 name).
// `counterfactualAvailable` is true when any bucket has actual or potential > 0.
export type OptimizerSeries = {
  supported: boolean;
  range: OptimizerRange;
  bucket: "hour" | "day";
  startMs: number;
  endMs: number;
  series: {
    t: number;
    tokensSent: number;
    actualTrimmedTokens: number;
    potentialTrimmedTokens: number;
    maskedTokens: number; // alias of potentialTrimmedTokens
  }[];
  counterfactualAvailable: boolean;
  totals: {
    turns: number;
    cost: number;
    tokensSent: number;
    actualTrimmedTokens: number;
    potentialTrimmedTokens: number;
    maskedTokens: number; // alias of potentialTrimmedTokens
    // Tokens the ACTUAL trims forced to be re-cached ("re-cache cost" in
    // tokens; its dollars are already netted into saved.usd).
    rewarmTokens: number;
  };
  // The window's savings: the SUM of per-report dollars priced AT INGEST with
  // each report's own rates (usd = trimmed×r − rewarm×(w−r)); nothing is
  // re-priced or imputed. An ESTIMATE (hook-time, not billing-verified).
  //   usd          — ACTUAL, net of re-cache cost. May be NEGATIVE (a re-cache
  //                  that hasn't paid back yet); never clamped. null = reports
  //                  exist but none could be priced ("not priced"); 0 with
  //                  basis "measured" = nothing trimmed in the window.
  //   potentialUsd — the simulated (POTENTIAL) set, same rules.
  //   pricedShare  — share of the ACTUAL reports that were priced (REPORT-count
  //                  weighted; 1 for an empty window).
  //   basis        — "measured" (all priced) | "partial" | "unpriced".
  saved: {
    usd: number | null;
    potentialUsd: number | null;
    pricedShare: number;
    basis: "measured" | "partial" | "unpriced";
  };
  // WS09 SF-M7: box-computed render model; absent on an older box.
  view?: OptimizerSeriesView;
};

// Sticky-trims C1 (`optimizer:prices` RPC; the same body minus `unpriced` is
// served at GET /api/optimizer/prices to the plugin). Per-model list prices in
// $/Mtok, already normalised: `cacheWrite` defaulted to `input` when the source
// has no write premium, tiers sorted ascending by `minPromptTokens` (a tier
// applies when the prompt is STRICTLY GREATER than its minPromptTokens; the
// highest applying tier wins). `cacheWrite1h` appears only for a model Manta
// configures for the 1-hour cache: the record's own 1-hour write price, else
// Anthropic's published 1-hour tariff of 2 × input (base and per tier).
export type OptimizerPriceRates = {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h?: number;
};
export type OptimizerPriceRecord = OptimizerPriceRates & {
  tiers?: (OptimizerPriceRates & { minPromptTokens: number })[];
  source: "config" | "catalog";
};
export type OptimizerPrices = {
  // ms epoch of the price-catalogue copy (0 when none); the plugin enforces the
  // 7-day staleness rule locally from this.
  fetchedAt: number;
  // Keyed "<providerID>/<modelID>"; only USABLE records (input > 0, cacheRead > 0).
  models: Record<string, OptimizerPriceRecord>;
  // Connected models ("<providerID>/<modelID>") that resolve to no usable price.
  unpriced: string[];
};

// Sticky-trims C6 (`opencode:set-model-cost`): declare a model's list price in
// opencode's own config ($/Mtok, finite ≥ 0; input + output required).
export type OpencodeSetModelCostInput = {
  providerID: string;
  modelID: string;
  cost: { input: number; output: number; cache_read?: number; cache_write?: number };
};
export type OpencodeSetModelCostResult = { ok: true } | { ok: false; error: string };

// A secret's METADATA — what the UI and `secret_list` see. NEVER carries the
// value (manta-server strips it; only secret_provide materializes the value, to a
// 0600 file on the box). Store: ~/.manta/secrets.json.
export type SecretScope = "shared" | "session" | "project";
export type SecretMeta = {
  id: string; // 8-char hex store id (used for delete)
  key: string; // env-var-style name, e.g. "GITHUB_PAT"
  scope: SecretScope; // shared = every session; session = one sessionID; project = one workspace
  sessionID: string | null; // set when scope === "session"
  project: string | null; // set when scope === "project": the name it is shown under
  // Project entries in the all=true listing: the workspaces whose pick would replace this one. Absent from an older box.
  replaceableFrom?: string[];
  hint: string; // optional human usage note (safe to show the agent)
  hasValue: boolean; // a value is stored (always true for persisted secrets)
  createdAt: number | null;
  updatedAt: number | null;
  // Highest-precedence tier this entry shadows in a session-scoped listing
  // (null/absent = overrides nothing; always null in the includeAll listing).
  overrides?: "project" | "shared" | null;
};

// A published serve-page registry entry — what the read-only `serve-page:list` RPC channel returns. `url` is "" when the box has no
// addressable base URL (publicBaseUrl() returned falsy); `sessionID` is the
// opencode session that called `serve_page`. Store: ~/.manta/serve-page.json.
export type ServedPageMeta = {
  subdomain: string;
  url: string;
  expiresAt: number | null;
  createdAt: number;
  sessionID: string | null;
};

// One entry in ~/.manta-outbox (the mailbox the AI drops files into for the
// user to retrieve). Mirrors
// src/server/outbox.mjs `listOutbox` rows. `sessionID` is the workspace the
// file belongs to (the subdir name = the opencode session that pushed it);
// `expiresAt` is its TTL (mtime + TTL, default 7 days) — files are NOT deleted
// on download, only swept once the TTL elapses.
export type OutboxFile = {
  path: string;
  name: string;
  size: number;
  sessionID: string | null;
  mtime: number;
  expiresAt: number | null;
  messageID: string | null;
  // true when pushed by the inline-media tools; suppress the agentFile toast
  media?: boolean;
};

// Input shape for secretsSet (UI → store). The value travels renderer → IPC →
// box, never through the AI transcript. For scope === "project", the server
// resolves the project name from sessionID when `project` is omitted.
export type SecretInput = {
  key: string;
  value: string;
  scope: SecretScope;
  sessionID?: string | null;
  project?: string | null;
  hint?: string;
};

// Patch for secretsUpdate (UI → store). Absent value = keep the stored one;
// scope and owner are immutable.
// Whether the opencode session a secret is scoped to still exists. Only a
// definitive "missing" means the chat is gone; "unknown" = couldn't tell.
export type SecretSessionInfo = { state: "found" | "missing" | "unknown"; title: string | null };

export type SecretPatch = { key?: string; value?: string; hint?: string };

// An inbound webhook's METADATA — what the UI and `webhook_list` see. NEVER
// carries the signing secret (returned once at create, then stripped). Store:
// ~/.manta/webhooks.json.
export type WebhookMeta = {
  id: string; // 8-char hex store id (used for delete)
  label: string; // human label, e.g. "CI build done"
  url: string | null; // public delivery URL (https://app.mantaui.com/hook/<token>)
  unsigned: boolean; // true = no HMAC signature required (discouraged)
  sessionID: string | null; // the session this hook wakes
  instructions: string; // standing directive prepended to each delivery
  createdAt: number | null;
  lastDeliveredAt: number | null; // ms epoch of the last successful delivery
  deliveries: number; // total deliveries
};

// A durable scheduled-prompt job (manta store: ~/.manta/schedule.json).
export type ScheduledJob = {
  id: string; // 8-char hex
  cron: string; // 5-field expression (local time)
  prompt: string;
  recurring: boolean;
  label: string;
  // BET-739: "prompt" (default; fires sendPrompt) or "notify" (fires a push).
  // Absent on legacy jobs — treat as "prompt".
  kind?: "prompt" | "notify";
  sessionID: string;
  directory: string;
  createdAt: number;
  lastFiredMinute: string | null;
  // Set when this follow-up is a routine that was moved into the chat (routines spec §8.2).
  routineId?: string;
};

// Subscription plan usage (BET-737) — the rolling 5-hour session window +
// the weekly cap for a connected AI provider (Claude Max/Pro, Codex, Kimi For
// Coding). Server-side: src/server/usage.mjs (poller) + src/server/
// usageAdapters/*.mjs (one file per provider, all routing their raw payload
// through normalizeWindow). In-memory only — the poll interval IS the cache
// TTL, there is no disk store. Read via the `usage:list` RPC channel;
// live-updated via the `usage.updated` bus event.
//
// THIS IS NOT THE CONTEXT-WINDOW INDICATOR (SessionHeader.tsx ContextPill,
// per-conversation). This is per-SUBSCRIPTION plan usage — never share code,
// colour scale, or placement with the context pill.
export type UsageWindow = {
  kind: "session" | "weekly" | string; // open set — a daily window just works
  label: string; // "5h"
  pct: number; // 0-100, ALWAYS present (derived when the provider reports only absolutes)
  used?: number; // absolute count when the provider exposes one
  limit?: number; // absolute cap when the provider exposes one
  resetsAt?: number; // epoch ms
  startedAt?: number; // epoch ms — when this window opened; absent when the
  // provider does not report one (never guess it from resetsAt minus a window length)
  spanMs?: number; // the window's length in ms, when the provider reports it (codex limit_window_seconds; claude 5 h / 7 d)
  binding?: boolean; // the provider says this window bites first
  // A model-scoped window (Team plans): the model display name it applies to
  // ("Fable"). Absent for account-wide windows. `kind` is then
  // "weekly_scoped:<name lowercased>".
  scope?: string;
  // Model-name tokens this window applies to (lowercase, alphanumeric — the form
  // `windowAppliesToModel` matches against the model id). Absent ⇒ falls back to
  // `scope`, and with neither the window applies to every model.
  models?: string[];
  // `false` when the provider says this window is not in force. It is shown
  // greyed ("not active") and must never drive exhaustion, seat load, or the
  // dial. Absent means active.
  active?: boolean;
  // True when this reading describes a window whose reset instant has already
  // passed: the provider has not published the new window's numbers yet, so
  // `pct` still belongs to the window that just ended. Set by the poller
  // (src/server/usage.mjs), never by an adapter. Consumers must not raise an
  // alert from a stale window; the dial carries the last reading forward and
  // labels it "resetting…" rather than blanking.
  stale?: boolean;
  // WS09 SF-M18: box-computed colour band for `pct` (<70 under · 70–89 warn ·
  // 90–99 danger · ≥100 over). Absent on an older box → neutral rings.
  tone?: "under" | "warn" | "danger" | "over";
};
export type UsageSnapshot = {
  provider: string; // adapter id: "claude" | "codex" | "kimi" | "opencode-go"
  // opencode providerIDs this snapshot covers (e.g. ["anthropic"]) — match the
  // active model's providerID against THIS, never `provider`. The adapter id
  // and opencode's providerID are different namespaces on purpose.
  providerIDs: string[];
  planLabel?: string; // "Max 20x", "Pro", "Allegretto"
  // ORDERED SHORTEST-FIRST — the session (5h) window before the weekly one.
  // The composer dial reports windows[0] as "your usage right now", so an
  // adapter that emits weekly first makes the dial lie. Every adapter in
  // src/server/usageAdapters/ upholds this.
  windows: UsageWindow[];
  extras?: { label: string; value: string }[]; // credits balance, model pools…
  balance?: number; // account credit in dollars; may be NEGATIVE (overdrawn).
  // Absent = unknown, never 0.
  overagePrice?: number; // $ per unit beyond the included allowance, when published
  exhausted?: boolean; // the provider will refuse work now
  fetchedAt: number; // epoch ms of the successful fetch
  // Multi-account: set on PER-SEAT snapshots only (`usage:list-seats` and the
  // `seatSnapshots` field of the `usage.updated` bus payload). The provider
  // aggregate in `snapshots` / `usage:list` never carries them.
  accountId?: string;
  accountLabel?: string;
  seatId?: string;
  seatLabel?: string;
};

// One row of the durable box-side record of conversations stopped by a
// plan-usage limit (src/server/stoppedStore.mjs, BET-1047). The SINGLE source
// for the sidebar indicator, the row markers and the resume modal; it lives on
// the box so all three survive an app restart. Input to the renderer, never
// derived — the renderer only reads it, arms/disarms it, and stamps
// last-looked.
export type StoppedRecord = {
  workspace: string; // the project/workspace the conversation lives in
  conversation: string; // the opencode session id (row identity + grouping)
  provider: "claude" | "codex" | "kimi" | "opencode-go"; // the meter that gates the resume
  model?: string; // the model that was in flight (pinned on the continuation)
  window: UsageWindowKind | null; // "session" | "weekly" | "monthly", when named
  stoppedAt: number; // epoch ms — ordering + "new since you last looked"
  cachedTokens?: number; // cached-token count at that moment (cold-cache cost)
  armed?: boolean; // whether the user chose to resume it
  attempts?: number; // so a permanently-refused conversation stops looping
};
export type UsageWindowKind = "session" | "weekly" | "monthly" | string;

// ---- Multi-account & seats (spec 2026-10-08 §8, contract v2) ----
// What `accounts:*` returns. Server: src/server/accounts*.mjs. These are VIEWS:
// no credential, token or credential path ever appears in one.

/** The subscription providers that can hold several seats (adapter ids, the
 *  same namespace as UsageSnapshot.provider — NOT opencode providerIDs). */
export type SeatProviderId = "claude" | "codex";

export type SeatState = "ok" | "expired" | "signed-out" | "unknown";

export type SeatView = {
  id: string;
  label: string;
  email: string | null;
  status: SeatState;
  /** This seat is the box's current login (removing it switches the box to another seat first). */
  live: boolean;
  /** Latest per-seat reading; [] when none. */
  windows: UsageWindow[];
  /** seatLoad() of the windows (§5.1); null when unknown. */
  load: number | null;
  fetchedAt: number | null;
  /** Conversations currently assigned to this seat. */
  conversations: number;
  /** Some of the seat's weekly room cannot be spent before it resets (seat-placement spec §2.3). */
  slack?: boolean;
  /** When the seat's earliest weekly window resets (epoch ms), or null when unknown. */
  deadlineAt?: number | null;
};

export type AccountView = {
  id: string;
  label: string;
  orgName: string | null;
  plan: string | null;
  seats: SeatView[];
};

export type ProviderView = {
  provider: SeatProviderId;
  mode: "auto" | "manual";
  activeSeatId: string | null;
  /** The seat-routing plugin has been seen on a request (§4). */
  routingActive: boolean;
  /** Auto: the seat a new conversation / a move would go to. */
  nextSeatId: string | null;
  accounts: AccountView[];
};

export type AccountsError =
  | "unknown-seat"
  | "invalid-label"
  | "live-seat"
  | "unknown-provider"
  | "login-failed"
  | "last-seat"
  | "no-replacement"
  | "duplicate-login"
  | "different-org"
  | "different-account"
  | "unknown-flow";

/** A mutation answers the refreshed provider, or a class-1 safe error code. */
export type ProviderViewResult = ProviderView | { error: AccountsError; message?: string };

/** `connect` of accounts:add-seat — the SAME shape the existing connect flow
 *  (`opencode:provider-auth` start) answers: `claude-login` carries a
 *  sessionKey for the terminal pane; the OAuth shapes carry url/instructions. */
export type SeatConnect = {
  shape: SubscriptionConnectShape;
  url?: string;
  instructions?: string;
  methodIndex?: number;
  sessionKey?: string;
  startedAt?: number;
  cwd?: string;
};

export type AddSeatResult = { seatId: string; connect: SeatConnect } | { error: AccountsError; message?: string };

export type SeatStatusResult = {
  state: "pending" | "ok" | "failed";
  /** pending only: the login arrived and the box is saving the seat. */
  phase?: "finishing";
  error?: "duplicate-login" | "login-failed" | "different-org";
  seat?: SeatView;
  /** The org the new login belongs to (different-org). */
  orgName?: string;
  /** The box's sentence for a failure (WS11 D4); absent on an older box. */
  message?: string;
};

/** accounts:resign-seat — a sign-in flow for an EXISTING seat. `flowId` keys
 *  resign-status / resign-cancel; the seat keeps its id, label and assignments. */
export type ResignSeatResult = { flowId: string; connect: SeatConnect } | { error: AccountsError; message?: string };

export type ResignStatusResult = {
  state: "pending" | "ok" | "failed";
  /** different-account: the login belongs to another account than the seat's;
   *  the seat was left untouched. */
  error?: "login-failed" | "different-account" | "unknown-flow";
  /** The seat's own email, for the different-account message. */
  expectedEmail?: string | null;
  /** The email the user actually signed in with (different-account). */
  gotEmail?: string | null;
  /** The refreshed seat on ok. */
  seat?: SeatView;
  /** The box's sentence for a failure (WS11 D4); absent on an older box. */
  message?: string;
};

/** The conversation's current seat (null from the server = no assignment). */
export type SessionSeat = {
  provider: SeatProviderId;
  seatId: string;
  seatLabel: string;
  accountLabel: string;
  lastMove?: {
    from: string;
    fromLabel: string;
    at: number;
    reason: string;
    /** Optional (not in contract v2): a cross-org move re-sent the history. */
    crossOrg?: boolean;
    resentTokens?: number;
    /** Phase 4: the reading that drove an automatic move ("5h at 91%"). */
    trigger?: SeatMoveTrigger | null;
    /** WS11 D4 (K5), worded by the box: the notice sentence, the dial line (no age), the re-sent figure. */
    text?: string;
    line?: string;
    resentText?: string | null;
  };
};

/** What pushed a conversation off its seat: which window and how full it was
 *  (`kind` "session" = the 5h window, "weekly"; the server may add others). */
export type SeatMoveTrigger = { kind: "session" | "weekly" | string; pct: number };

/** Bus `accounts.updated` / `accounts.moved` payloads. Every field after
 *  `reason` is optional — an older box sends only the first five. */
export type AccountsUpdatedPayload = { provider?: SeatProviderId };
export type AccountsMovedPayload = {
  sessionId?: string;
  provider?: SeatProviderId;
  from?: string;
  to?: string;
  /** "manual" | "load" | "exhausted" | "unusable" (kept open: unknown strings render generically). */
  reason?: string;
  fromLabel?: string;
  toLabel?: string;
  trigger?: SeatMoveTrigger | null;
  /** The move crossed orgs, so the history was re-sent. */
  crossOrg?: boolean;
  /** WS11 D4 (K5), worded by the box. Absent on an older box. */
  text?: string;
  line?: string;
  resentText?: string | null;
};

/** `accounts:row-states` (WS11 D4 / K2): every Accounts row's words and control, built on the box. */
export type AccountsRowStates = {
  rows: Record<
    string,
    {
      text: string;
      tone: "ok" | "warn" | "danger" | "quiet";
      control: "retry" | "disconnect" | "connect" | "none";
      registerLine: string | null;
    }
  >;
};

// The list-level read of the stopped record: the records plus the modal's
// "last looked" timestamp (stamped when the modal closes so "new" badges
// clear).
export type StoppedListResult = {
  records: StoppedRecord[];
  lastLooked: number | null;
};

// ---- per-session model prefs (BET-1279) ----
// Durable box-side record of per-conversation model selection + recent model
// choices (src/server/modelPrefs.mjs). Mirrors the on-disk store exactly:
// `variant` is OMITTED when absent (never null), a session record has no
// `fast` field, and `recents[]` DOES carry `fast` + a base `modelID` (the iOS
// ModelChoice shape). Read via `model-prefs:get`; not to be constructed by the
// renderer (declarations only this ticket).
export type ModelPrefsSelection = {
  providerID: string;
  modelID: string;
  variant?: string;
  fast?: boolean;
};
export type ModelPrefsSessionRecord = {
  providerID: string;
  modelID: string;
  variant?: string;
  updatedAt: number;
};
export type ModelPrefsState = {
  sessions: Record<string, ModelPrefsSessionRecord>;
  recents: ModelPrefsSelection[];
};
export type ModelPrefsSetInput = {
  sessionId?: string;
  selection?: ModelPrefsSelection | null;
  recents?: ModelPrefsSelection[];
};
export type ModelPrefsSeedInput = {
  sessions?: Record<string, ModelPrefsSelection>;
  recents?: ModelPrefsSelection[];
};

// A background-delegation job record (manta store: ~/.manta/delegate-jobs.json).
// Mirrors the shape persisted by src/server/delegate.mjs. The UI reads this
// via the `delegate:list` RPC channel (filtered by parent session when a
// sessionId is passed); stop/delete via `delegate:stop` / `delegate:delete`.
// `status` is "running" | "done" | "failed" | "stopped". `activity` is the
// per-row summary the server computes on a 10s poll (no model call) — the
// renderer renders it verbatim and never computes it. `worktree`/`branch` are
// null when the parent cwd was not a git repo (the job ran in the parent cwd).
export type ProgressState = "working" | "blocked" | "done" | "failed";
// Durable, session-scoped "where are we right now" status (BET-790, spec §6.1).
// One record per session, replace-never-append; `step` is monotonic. Written by
// the AI's `progress_report` opencode tool → POST /api/progress and read by the
// renderer via `progress:get` (or attached to a delegate job via its child).
export type ProgressRecord = {
  sessionID: string;
  label: string;
  step: number | null;
  total: number | null;
  state: ProgressState;
  detail: string;
  updatedAt: number; // epoch ms
};
// "queued": a chat's launch that found the box full, waiting for a slot (no session, worktree or window yet; it holds no slot).
export type DelegateJobStatus = "queued" | "running" | "paused" | "done" | "failed" | "stopped";
// P4: how far a V2 job's launch got. "uncertain" = a POST's outcome is unknown
// (timeout / network / 5xx): the job is kept and reconciled, never rolled back,
// and its card says "Couldn't confirm this started — open the session to check".
export type DelegateLaunchState = "creating" | "submitting" | "running" | "uncertain";
// P4: who reports the job's result to its parent. "opencode" = a child V2
// started and reports itself (Manta only tracks the row); "manta" = Manta posts
// the one result.
export type DelegateCompletionOwner = "manta" | "opencode";
// P4: whether Manta's own result post (completionOwner "manta") reached the parent.
export type DelegateCompletionDelivery = "pending" | "delivered" | "abandoned" | "deferred" | "not-needed" | "withheld";
export type DelegateJob = {
  /** A failed task being recovered (capability `failure-recovery-1`); `status` stays "failed". */
  recovery?: import("./workTypes").Recovery;
  id: string; // 8-char hex
  // Agents: set on jobs started for an agent (@mention or lead handoff).
  agentName?: string; // the agent's display name
  request?: string; // the user's request (@mention) or the handoff title
  requestedBy?: "manta"; // present when the lead handed the work off
  name: string; // slug of the first 4 words of the prompt (names the branch and window — not for display)
  // The task's plain-language title, for every row and card that shows it. The box writes it (a handoff's own title, or one made once
  // from the prompt when the task starts, else the first sentence of what was asked). Absent on an older box: fall back to `name`.
  title?: string;
  prompt: string;
  model: string | null;
  parentSessionID: string; // the opencode session that called delegate
  parentDirectory: string;
  childSessionID: string | null; // the job's own opencode session (null until created)
  tmuxSession: string | null;
  windowIndex: number | null;
  worktree: string | null; // absolute path, or null (not a git repo)
  branch: string | null;
  baseSha: string | null;
  status: DelegateJobStatus;
  activity: string | null; // server-computed one-line summary (running jobs only)
  createdAt: number;
  startedAt: number;
  finishedAt: number | null;
  result: string | null; // last assistant text (done only)
  error: string | null; // failure / stop / timeout reason
  filesChanged: number | null; // committed + uncommitted (done only)
  // BET-790: the child session's live progress record (null when the child
  // never reported / has no session / finished). Drives the job card's label.
  progress?: ProgressRecord | null;
  // BET-418 §A: true once the terminal cleanup removed the tmux window +
  // worktree; false when a dirty worktree kept both (record is retained so
  // the window stays recognisable as a job). Undefined for pre-§B records.
  cleanedUp?: boolean;
  // P4 — all optional, absent on records from before Stage B.
  // "delegate" | "subagent" | "command" (a background slash command, wrapped or V2-native)
  // | "observed" (a session Manta only watches — started by a script or another tool).
  origin?: string;
  // "v2" = a real V2 child session; absent / "legacy" = the pre-V2 engine.
  engine?: "v2" | "legacy";
  completionOwner?: DelegateCompletionOwner;
  // Resume counter; `childSessionID` may change across attempts, the job id never does.
  // Also the round number of a `delegate_send` continuation (a NEW record on the same session).
  attempt?: number;
  // One run = one record: the id of the record this run continues, and — on the
  // OLD record — the id of the newer run. A superseded record is never shown.
  continues?: string | null;
  supersededBy?: string | null;
  launchState?: DelegateLaunchState;
  // When the command was sent to the child (never rewritten for an attempt).
  submittedAt?: number | null;
  // The id the result is posted under (minted once); retrying a post is harmless.
  completionMessageId?: string | null;
  completionDelivery?: DelegateCompletionDelivery | null;
  // A routine run's own task (routines as background jobs of the project chat): the run it belongs to. Its end posts the routine's findings card or nothing.
  routine?: { routineId: string; runId: string };
  // Agent screens (spec §6.1): the first round's job id, shared by continuations. Older records: use
  // rootJobOf(job) = job.rootJobId ?? job.architect?.rootJobId ?? job.id.
  rootJobId?: string;
  // Set when this launch placed the agent in a project it had no seat in.
  seatAdded?: { project: string; projectName: string };
  // Agent chat tasks (docs/superpowers/specs/2026-11-28-agent-chat-tasks.md §6.8): a task an agent started from its OWN conversation
  // carries the project it runs in and where it started (`project` is the card's chip; Fleet shows it in that project). `seatOwed`
  // is the seat a launch not yet confirmed will get (never on the wire for long: it is settled into `seatAdded`).
  project?: { slug: string; name: string };
  startedFrom?: "agent-chat" | "lead-handoff"; // "lead-handoff": the lead handed it to a project other than its chat's
  seatOwed?: { project: string; projectName: string };
  // Whether the job can edit files ("worktree": in its own checkout when the folder is a git repository with a commit, else in the folder) or is read-only in the folder ("none").
  isolation?: "worktree" | "none";
  // Never post this job's result (refresh tasks); inherited by continuations.
  deliverResult?: false;
  // The agent the job's session runs (shown in its result).
  agent?: string | null;
  // The box's reading of the record (delegate:list decoration, WS02): the status
  // word ("unknown" when empty) and the terminal summary line ("<branch> · N files changed").
  statusLabel?: string;
  summary?: string;
  // A queued task: its place among all queued work (1 = next), and the plain words for it ("Waiting for a slot · 3rd in line").
  queuePosition?: number;
  waiting?: string;
  // The model the task ran on ("provider/model"): the one its newest round was sent on (Auto's pick included), else the one asked for.
  // null when none was recorded. Absent on an older box.
  modelUsed?: string | null;
  // The model the launch NAMED ("provider/model"); absent when it named none, so Auto chose `modelUsed`. Already on the wire (the record's own field).
  requestedModel?: string | null;
  // Liveness + progress (spec 2026-11-14-background-job-liveness-and-progress §5.3).
  // Absent on an older box.
  view?: DelegateJobProgressView;
};

// The job's progress as the box computes it (spec 2026-11-14 §5.3). Every time
// is a box-epoch ANCHOR; clients derive ages with `skew = asOf - localNow`.
// Accept a view only when `rev.epoch` is greater, or equal with a greater `rev.n`.
export type DelegateJobProgressState = "working" | "needs-decision" | "done" | "failed" | "stopped" | "paused";
export type DelegateJobProgressView = {
  rev: { epoch: number; n: number };
  asOf: number;
  state: DelegateJobProgressState;
  headline: string; // ≤120, plain text, may be ""
  headlineSource: "model" | "checklist" | "tool" | "activity" | "none";
  steps: {
    done: number;
    total: number;
    current: string | null;
    items: Array<{ text: string; status: "done" | "current" | "pending" }>; // ≤30; [] for "reported"
    source: "checklist" | "reported";
    planRevision: number;
    grewAt: number | null;
  } | null;
  bar: number | null; // 0..1
  live: { tool: string; target: string; startedAt: number } | null;
  startedAt: number | null;
  endedAt: number | null;
  lastProgressAt: number | null; // quantized to 30 s; null unless running
  ceilingAt: number | null; // null unless running and Manta-owned
  milestones: Array<{ at: number; text: string }>; // newest first, ≤8
  files: { changed: number | null } | null;
  usage: { tokens: number; costUsd: number | null; costPartial: boolean } | null;
  model: string | null;
};

// delegate:job-for-session — the box decides whether a session is a read-only
// background job and writes the bar's copy.
export type DelegateJobView = {
  id: string;
  status: string;
  statusLabel: string;
  /** "Read-only — this is a background job running <model>." */
  headline: string;
  /** Running → the live activity; terminal → "<branch> · N files changed" (+ the reason). */
  statusLine: string;
  /** "It reports to <window>." / "It reports to a session that's closed." */
  parentLine: string;
  stoppable: boolean;
  parent: { sessionId: string; name: string; project: string; windowIndex: number } | null;
};
export type DelegateJobForSession = { readOnly: false } | { readOnly: true; job: DelegateJobView };

/**
 * One conversation with an agent (docs/screens/agents/conversations-combined-v2-decisions.md): an OpenCode session in the agent's home
 * folder. A conversation continued after a context handoff is ONE entry (`id` is its live end, `parts` how many sessions it spans).
 * Nothing is stored per conversation: `projects` is derived from the tasks it started.
 */
export interface AgentConversation {
  id: string;
  slug: string;
  /** OpenCode's own title; "" until it has one (the UI words an untitled one). */
  title: string;
  createdAt: number | null;
  updatedAt: number | null;
  parts: number;
  /** The earlier sessions of a continued conversation, oldest first. */
  earlierIds: string[];
  /** The projects of the tasks started here, the newest task's first; [] when it only talked; null when the box couldn't read its tasks. */
  projects: Array<{ slug: string; name: string }> | null;
  /** The one line it says now / its last words — only when asked for (`lines`). */
  line?: string;
}

// Agents, Phase 1 — a named agent package under ~/.manta/agents/<slug>/.
export type AgentIsolation = "worktree" | "none";
export interface AgentInfo {
  slug: string;
  name: string;
  description: string;
  isolation: AgentIsolation;
  model: string | null; // "provider/model" or null (Auto/default)
  effort?: string | null; // the default effort, a level of `model`; absent = the model's own default
  color: string | null;
  builtIn: boolean;
  error?: string; // set ⇒ the package failed to parse and the agent is not usable
  // Agents Phase 2: "lead" only for the valid lead package (slug LEAD_SLUG + `role: lead`).
  role: AgentRole;
  useWhen: string | null; // "Use when …" routing line (≤ 200 chars)
  notFor: string | null; // "Not for …" routing line (≤ 200 chars)
  notice: string | null; // non-error hint shown under the row (e.g. the `manta` upgrade collision)
  // Agent screens: the projects (registry slugs) the agent is seated in; absent on an older box → treat as [].
  seats?: string[];
}
// Agents Phase 3: autonomy settings.
export type AutonomyLevel = "auto" | "tell" | "ask" | "never";
export type AutonomyMode = "cautious" | "balanced" | "autonomous";
export type AutonomyKind =
  | "edit_code"
  | "handoff"
  | "merge"
  | "deploy"
  | "publish"
  | "send_external"
  | "delete_data"
  | "spend"
  | "settings"
  | "agent_change"
  | "learn_preference";
export interface AgentAutonomy {
  mode: AutonomyMode;
  overrides: Partial<Record<AutonomyKind, AutonomyLevel>>;
}
export interface AutonomySettings extends AgentAutonomy {
  effective: Record<AutonomyKind, AutonomyLevel>;
}
/** An action a specialist's task did ("told") or was blocked from ("blocked"). `summary` is a fixed label, never user arguments. */
export interface AutonomyAction {
  kind: AutonomyKind | "protected";
  level?: "ask" | "never";
  summary: string;
  /** "agent" = from the task's own "Actions from your list" section; absent = from a recorded command (Phase 3c). */
  source?: "agent";
}
// Agents Phase 5A (docs/superpowers/specs/2026-11-24-agents-phase5-builder.md §6): the Architect.
export type AgentRole = "lead" | "architect" | "specialist";
/** An extra research source in the Architect's frontmatter (§4.3a). Exactly one of `command` / `url`. */
export interface ArchitectSource {
  id: string;
  name: string;
  description: string;
  /** Default true. */
  private?: boolean;
  command?: string[];
  url?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
}
export type AgentChangeOrigin =
  | { kind: "chat" }
  | { kind: "job"; jobId: string; rootJobId: string; attempt: number }
  | { kind: "restore"; fromChangeId: string }
  /**
   * Architect v2 Stage 0: a new shipped version of a built-in agent; `templateHash` = sha256 of the shipped file set. On a
   * conflict card `shipped` is the shipped agent.md (the card's file keeps the user's own instructions; the shipped ones are
   * there to merge by hand) and `shippedFiles` any other shipped file the user's own could not be merged with.
   */
  | { kind: "template-update"; templateHash: string; shipped?: string; shippedFiles?: Record<string, string> }
  /** Architect v2 Stage 3: a rule Manta learned from the user's corrections was written (or taken back); see `AgentChange.learned`. */
  | { kind: "learned" }
  /** The user saved one field of the agent from its profile's Settings tab (`agents:settings-set`). */
  | { kind: "settings"; field: string }
  /** Research layer: the Architect's `sources:` moved out of its agent.md into Settings → Research sources, once, at boot. */
  | { kind: "migration" };
export interface AgentChangeEvidence {
  claim: string;
  /** null for a private source. */
  quote: string | null;
  url: string | null;
  private: boolean;
}
export interface AgentChangeAdmission {
  rule: string;
  verdict: "general" | "scoped" | "excluded";
  why: string;
  /** Architect v2 §3.2: the old rule this one replaces (it is gone from the new text) / rewords (it was in the old text). One of the two at most. */
  replaces?: string;
  revises?: string;
}
// Architect v2 Stage 1 (docs/superpowers/specs/2026-11-27-architect-v2.md §3, §6.1): the problem a proposal answers, and its trial.
export interface AgentProblem {
  /** A quote of the request the task was given (10 to 600 characters). */
  userWords: string;
  statement: string;
  shapes: { shape: string; wouldBuild: string }[];
  chosen: number;
  why: string;
}
export interface TrialCaseResult {
  name: string;
  expect: "does" | "declines";
  state: "queued" | "running" | "done" | "failed" | "timed-out" | "aborted";
  finalAnswer: string | null;
  tools: string[];
  filesChanged: number;
  /** Permission denials: what the agent tried that its test-run rules stopped. */
  refused: string[];
  /** Questions the agent would have asked a user (answered by the server with a fixed sentence). */
  wouldAsk: string[];
  durationMs: number | null;
  /** Why a case did not run or did not start (a budget refusal, a workspace problem); null otherwise. */
  error?: string | null;
}
export interface AgentTrial {
  id: string;
  rootJobId: string;
  agentSlug: string | null;
  draftHash: string;
  createdAt: number;
  cases: TrialCaseResult[];
}
export interface TrialVerdict {
  case: string;
  pass: boolean;
  quote: string;
  note: string;
}
// Architect v2 Stage 2 (§4, §6.1): skills an agent carries, where a copied one came from, and what a proposal changes in them.
export interface SkillProvenance {
  url: string;
  sourceId: string;
  repo: string;
  /** The commit or tag it was taken at. */
  ref: string;
  /** SPDX id. */
  licence: string;
  licenseSourceId?: string;
  taken: "whole" | "part";
  registry?: { installs: number | null; stars: number | null };
}
/** Architect v2 Stage 3 (§5.1): a preference an agent learned from the user's corrections. `scope`: a project slug, or `_all` for every project. */
export interface LearnedRule {
  id: string; // "lr_<8 hex>"
  scope: string;
  rule: string;
  why: string;
  whyIsInferred: boolean;
  /** The user's own words (or the line of a commit they made) the rule rests on. */
  quote: string;
  createdAt: number;
  /** The task whose outcome taught it (its root job id), when known. */
  sourceJobId: string | null;
  /** Kept in the history but no longer given to the agent (the agent has more than 30 rules in that scope). */
  archived: boolean;
}
export interface AgentSkillInfo {
  name: string;
  description: string;
  files: number;
  bytes: number;
  /** Null for a skill written for this agent (it has no SOURCE.md). */
  provenance: SkillProvenance | null;
}
/** What one proposed skill change does, for the card: paths are relative to the skill's folder; `scripts` are the COPIED script files among them. */
export interface SkillChange {
  name: string;
  op: "add" | "replace" | "remove";
  paths: string[];
  provenance: SkillProvenance | null;
  scripts: string[];
}
/** The searches an Architect proposal says it ran before adding a skill, and the skills it looked at (checked against the box's record). */
export interface SkillSearchRecord {
  queries: { source: string; query: string }[];
  candidates: { ref: string; installs: number | null; stars: number | null; licence: string | null; verdict: "used-whole" | "used-part" | "rejected"; why: string }[];
}
// Agents Phase 4 (docs/superpowers/specs/2026-11-23-agents-phase4-architect.md §2.1): Manta creates / edits agents.
export interface AgentDraftCreate {
  name: string;
  description: string;
  isolation: "worktree" | "none";
  instructions: string;
  useWhen?: string | null;
  notFor?: string | null;
  model?: string | null;
  color?: string | null;
  /** Phase 5A: accepted only on an update of the Architect (always a click). */
  sources?: ArchitectSource[] | null;
}
/** Update: at least one field; omitted = unchanged; null = clear (nullable fields only). */
export type AgentDraftUpdate = Partial<AgentDraftCreate>;
/** `failed` = the file was written but activating it (sync / config reload) failed; Retry only re-activates. */
/** `held` = proposed by the Architect, waiting for its task to end; `applying` = being written (crash journal). */
export type AgentChangeState = "held" | "applying" | "applied" | "pending" | "discarded" | "undone" | "expired" | "conflict" | "failed";
export interface AgentChange {
  id: string;
  kind: "create" | "update";
  slug: string | null;
  agentName: string;
  sessionID: string;
  messageID: string;
  callID: string;
  state: AgentChangeState;
  needsClick: boolean;
  reason: "ask" | "lead" | "isolation" | "core" | "unfinished" | "plan" | "script-flagged" | "script-unchecked" | "change-flagged" | "change-unchecked" | "routine-create" | "checkup" | null;
  before: string | null;
  after: string;
  createdAt: number;
  decidedAt: number | null;
  error: string | null;
  // Phase 5A. Records written before 5A read as origin {kind:"chat"}, mode null, releasedAt = createdAt,
  // decidedBy null, summary null, empty arrays.
  origin: AgentChangeOrigin;
  mode: "build" | "plan" | "routine" | "checkup" | "unknown" | null;
  releasedAt: number | null;
  decidedBy: "auto" | "click" | null;
  summary: string | null;
  evidence: AgentChangeEvidence[];
  admission: AgentChangeAdmission[];
  /** One task's proposals are released all-or-nothing: set on every record of a group that was rolled back, not applied, or failed. `error` says why. */
  groupAborted?: boolean;
  /** Architect v2 Stage 1: absent on older records. */
  problem?: AgentProblem;
  /** The lead made this change itself after an Architect proposal of the same chat for the same agent didn't land: that proposal's id, whose research (basis, evidence, problem, fit check) this record carries. */
  researchFrom?: string;
  trial?: { id: string; verdicts: TrialVerdict[] };
  /** Instructions size (characters of the body) before → after; `sizeBefore` is null for a new agent. */
  sizeBefore?: number | null;
  sizeAfter?: number;
  /** Architect v2 Stage 2: the skills this change adds, replaces or removes, and the search that came first. Absent on older records. */
  skillsDiff?: SkillChange[];
  skillSearch?: SkillSearchRecord;
  /** The agent's brief for the project the task was started in, part of this change (applied, held and undone with it). `previous`: the brief that is there now, when one is. */
  brief?: { project: string; projectName: string; text: string; previous: { text: string; addedBy: "user" | "mention" | "handoff" | "chat" | "architect" } | null };
  /** Architect v2 Stage 3: what a learned-preference record added, took back (`removedId`), or what a proposal folded into the instructions (`foldedIds`). */
  learned?: { added?: LearnedRule; removedId?: string; foldedIds?: string[]; removed?: LearnedRule[]; archivedIds?: string[]; retired?: LearnedRule[]; kept?: string[] };
  /** The independent script review (a tool-less session on another model reads the scripts as data): "error" = it failed, timed out or couldn't be read. Absent until it has run, and when there are no scripts. */
  scriptReview?: { verdict: "clean" | "flagged" | "error"; reasons: string[]; model: string | null; at: number };
  /** Security review H4: the independent review of a routine round's change (instruction diff and changed skill texts vs. the round's purpose); `carried`: the folded learned rules it confirmed. */
  contentReview?: { verdict: "clean" | "flagged" | "error"; reasons: string[]; carried: string[]; model: string | null; at: number };
}
/** The profile fields `agents:settings-set` can save (the @handle is read-only). */
export type AgentSettingsField = "name" | "description" | "useWhen" | "notFor" | "model" | "effort" | "isolation";
export interface AgentChangeEvent {
  id: string;
  sessionID: string;
  slug: string | null;
  origin: AgentChangeOrigin;
}
export interface AgentCreateInput {
  name: string;
  description: string;
  /** Omitted = the default (it can edit files). */
  isolation?: AgentIsolation;
}
export interface AgentDispatchInput {
  sessionId: string;
  directory: string;
  slug: string;
  text: string;
  /** Uploaded files `text` names as `@path`: the box keeps them and points the task at the kept copies. */
  files?: string[];
}

// A pre-flight approval requested by a `delegate` call when trust mode is OFF
// and the model declared `tools` (BET-418 §A). The renderer shows ONE card
// (Start / Edit access / Not now); approve/decline resolve the held delegate
// call. `tools` is the access the model declared ({permission, pattern}).
export type DelegateApprovalTool = {
  permission: string; // opencode category, e.g. "bash", "write"
  pattern: string; // glob, e.g. "pytest *", "**/*.ts"
  action?: "allow" | "deny";
};
export type DelegateApproval = {
  id: string; // 8-char hex
  parentSessionID: string;
  name: string;
  prompt: string;
  tools: DelegateApprovalTool[];
  createdAt: number;
};

// BET-795: the work inbox's "Delegate in background" starts a background job
// through the existing delegate engine. `sessionID` is the parent (active)
// chat session the job nests under; `directory` is the repo the worktree is
// created in; `prompt` is the seeded instruction. Mirrors the /api/delegate
// POST body. Result is { ok } or { ok:false, error } (e.g. no parent session,
// at the running-tasks limit, or the caller isn't a chat session).
export type DelegateStartInput = {
  prompt: string;
  sessionID: string;
  directory: string;
  model?: { providerID?: string; modelID?: string } | null;
};
export type DelegateStartResult = { ok: boolean; error?: string };

// ----- Agent → laptop file push (outbox) -----

// main → renderer push when a file is detected in the remote ~/.manta-outbox/.
// One per detected file. The toast (store-backed, rendered by the active
// ChatPanel) either confirms the pull (autoPulled:false) or just announces a
// completed pull (autoPulled:true, localPath set).
export type AgentFileReady = {
  // Absolute remote path of the outbox file (source of the scp pull).
  remotePath: string;
  // Basename, for display + the saved local filename.
  name: string;
  // Byte size from the remote `stat`, for display. 0 if unknown.
  size: number;
  // tmux/project session inferred from the outbox subdir (~/.manta-outbox/<session>/…),
  // or null when the file was dropped at the outbox root.
  sessionName: string | null;
  // True when allowAgentPush was on and main already pulled the file.
  autoPulled: boolean;
  // Saved local absolute path — only set when autoPulled is true.
  localPath?: string;
};

// Result of the native file-dialog bridge (IPC.dialogShowOpenFile, BET-387).
// `canceled:true` covers both an explicit cancel and a no-selection close;
// otherwise `path` is the single absolute path the user picked. Mirrors the
// subset of Electron's OpenDialogReturnValue the renderer actually reads.
export type OpenFileResult =
  | { canceled: true }
  | { canceled: false; path: string };

// ----- Onboarding pairing (BET-49, BET-198 — relay dropped) -----

// Input for the desktop auth:claim channel. The mobile/web client always
// supplies a non-empty `serverUrl` (direct-HTTPS pairing, BET-49). The desktop
// onboarding shell accepts EITHER `serverUrl` OR `boxId` (the box-form pair
// URL shape; BET-198 dropped the relay proxy and replaced it with the direct
// hostname `https://<boxId>.boxes.mantaui.com`). When `boxId` is set,
// `serverUrl` is left empty so httpApi (mobile-only) sees an unchanged type
// signature; the deep-link / setup screen then resolves the boxId to a direct
// hostname AFTER a successful claim via `boxDirectUrl(boxId)` in
// src/shared/transport.mjs.
//   • serverUrl non-empty → POST <serverUrl>/auth/claim { code } (BET-49).
//   • boxId set, serverUrl "" → claims against the box's own /auth/claim,
//     then persists serverUrl = `boxDirectUrl(boxId)` (BET-198).
// `code` is the 6-digit pairing code (either flow). The typed OUTCOME lives in
// src/shared/claim.mjs (ClaimOutcome) — imported by preload/main directly so
// types.ts stays dependency-free.
//
export type AuthClaimInput = {
  serverUrl: string;
  boxId?: string;
  code: string;
};

// Result of POST /auth/pair — a one-time pairing code the desktop renders as a
// QR for mobile scanning. `expiresAt` is an ISO-8601 timestamp (server-side
// clock); the desktop computes the remaining seconds for the UI countdown.
// `error` is non-null only on failure (network, 403 from a non-loopback
// address, 429 rate limit, 5xx).
export type AuthPairResult =
  | { ok: true; pairingCode: string; boxId: string; expiresAt: string }
  | { ok: false; error: string };

// One row of the plugin registry (BET-189 / BET-190). The Mac executor
// PUTs these to the server on (re)connect + on every fs.watch burst; the
// renderer reads the same shape via the `plugins:registry` channel to
// render the installed-plugins list in Settings → Plugins. `valid:false`
// rows are intentionally surfaced so the user can SEE why their YAML
// didn't load — there's no other place this info appears.
export type PluginRegistryInputRow = {
  id: string;
  description: string;
  type: "string" | "number" | "boolean" | "enum";
  default?: unknown;
  values?: string[];
};
export type PluginRegistryRow =
  | {
      name: string;
      description: string;
      inputs: PluginRegistryInputRow[];
      valid: true;
      yaml: string;
      stepCount: number;
      timeoutMs: number | null;
    }
  | {
      name: string;
      description: string;
      inputs: PluginRegistryInputRow[];
      valid: false;
      error: string;
      yaml: string;
      stepCount: number;
      timeoutMs: number | null;
    };

// ----- opencode message + part types (subset for Phase 1) -----
//
// Mirrors the shape of `GET /session/{id}/message` on the opencode server:
// each entry is { info: Message, parts: Part[] }. We keep the type surface
// narrow on purpose — only the fields the renderer actually reads. The full
// schemas live at http://<server>/doc and have many more fields we ignore.

export type OpencodeRole = "user" | "assistant";

// Token accounting surfaced by the running indicator / context bar. Lives here
// (shared, not renderer/chatShared) because it also types the `tokens` field
// on OpencodeMessageInfo below — previously the renderer read tokens off an
// explicit `as unknown as { tokens?: TokenUsage }` cast because the field
// wasn't declared; declaring it kills those casts (BET-733 / audit L10).
// `src/renderer/chatShared.tsx` re-exports this so existing renderer imports
// are unchanged.
export type TokenUsage = {
  total?: number;
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
};

export type OpencodeMessageInfo = {
  id: string;             // msg_...
  sessionID: string;      // ses_...
  role: OpencodeRole;
  // User messages produced by a slash command carry its origin (K6). Stamped
  // by the box from its durable command-origin record; absent when unknown.
  command?: { name: string; arguments: string };
  // A user message that a program sent, not a person (a schedule, hook, other chat, plugin, tracker item): who, as the box recorded it
  // (docs/screens/background-messages/wire-contract.md). Absent on a person's message, an unknown sender and an older box. `kind` is open:
  // a client ignores a kind it does not know.
  origin?: { kind: string; ref?: string };
  // True on a background child's result message (a `background-result` part,
  // OpencodeBackgroundResultPart below) — not something the model said.
  background?: true;
  // Manta's own message about a side chat, in the main conversation (askTypes.ts): the finish sentence.
  askDone?: AskDoneMetadata["askDone"];
  // Inside a line's conversation: where in the main conversation a user message was written, and a message that is Manta's or the box's words, not the user's.
  askFrom?: AskFromMetadata["askFrom"];
  askManta?: AskMantaMetadata["askManta"];
  // The user message an assistant message answers (V2 timeline: the last user message before it). The topics focus derives
  // an assistant reply's topic from this. Absent on a user message and on a message the box could not place.
  parentID?: string;
  // Renderer-only: a user row the panel appended for a send the box has not
  // confirmed yet. Never sent by the box.
  optimistic?: true;
  time?: { created?: number; completed?: number };
  // assistant-only fields surfaced here for the model/cost line in the UI:
  modelID?: string;
  providerID?: string;
  // AssistantMessage.tokens from the OpenAPI doc — carried on the wire for
  // assistant messages; used by the context bar / turn footers. Optional
  // because user messages (and older/streaming snapshots) don't carry it.
  tokens?: TokenUsage;
};

// Generic part shape. Each part carries id/messageID/type plus arbitrary
// type-specific fields. The renderer narrows on `type` and casts to a richer
// shape in-place — there are 12 known variants in opencode today and we don't
// want to maintain a full discriminated union here.
export type OpencodePart = {
  type: string;
  id: string;
  messageID: string;
  // text-bearing variants ("text", "reasoning") have a string text field;
  // surfaced here for convenience.
  text?: string;
  // text-part specific
  synthetic?: boolean;
  ignored?: boolean;
  // anything else (tool state, file refs, diffs, ...) — caller casts.
  [k: string]: unknown;
};

// A background child's result, as the parent's transcript shows it (spec N4).
// Mapped from V2's `synthetic` record with metadata.source "subagent";
// `jobId` is present when Manta posted it (metadata.manta.jobId), `name` is
// the "/command args" display name when known, `text` is the inner text of
// the <subagent> envelope.
export type OpencodeBackgroundResultPart = {
  id: string;
  messageID: string;
  sessionID: string;
  type: "background-result";
  childSessionId: string;
  jobId?: string;
  state: string;          // "completed" | "failed" | "cancelled" | other
  name?: string;
  agent?: string;
  text: string;
  // The job ended while its model state was "blocked" (spec 2026-11-14 A5):
  // shown as "Needs a decision". Absent → false.
  endedBlocked?: boolean;
  // Agents Phase 3: a specialist task's "Tell me" actions and actions blocked by the autonomy settings (absent = none).
  toldActions?: AutonomyAction[];
  blockedActions?: AutonomyAction[];
  // Phase 3c: Ask/Never actions the task reported doing, or whose command matched in a completed call (absent = none).
  exceededActions?: AutonomyAction[];
};

// A topic's outcome card (consolidated work, phase 3): box-authored, carries the topic id only; the card draws from `topics:thread`.
export type { OpencodeTopicOutcomePart } from "./topicsWire";

/** A truncation as the BOX words it (canonical `view.truncation` and the live `truncation` frame carry the same). */
export type TruncationView = { kind: "output-cap" | "context-wall" | "tool-cutoff"; label: string; hint?: string };

/** What the box decided a message MEANS (`{view:true}` on `opencode:messages` / `opencode:message`, WS11 D8+). */
/** One canonical inline media entry the box reconstructed from the transcript (`view.media`, WS11 D9). `id` is the
 *  identity rule: `media:h:<handle>` or `media:s:<messageId>:<path>`. `aspectRatio`/`count` are the begin's reserved box. */
export type MediaViewEntry = {
  id: string;
  kind: "image" | "video";
  path: string | null;
  mime: string | null;
  width: number | null;
  height: number | null;
  aspectRatio: number | null;
  count: number | null;
  size: number | null;
  title: string | null;
  handle: string | null;
};

/** One inline HTML snippet (`widget_show`) the box found in the transcript (`view.widgets`, HTML artifacts step 2): where it is served and the agent's starting size. Additive: an older client ignores it. */
export type WidgetViewEntry = {
  id: string;
  url: string;
  title: string | null;
  width: number | null;
  height: number | null;
  aspectRatio: number | null;
};

/** A run's revision: the interpreter's process `epoch`, the ledger membership `gen`, and a per-session `seq` (WS11 D11). */
export type RunRev = { epoch: string; gen: number; seq: number };

/** What the box says a run of tool calls IS: its summary wording, tone, and the latest unfinished call (present tense). */
export type RunSummaryView = {
  label: string;
  calls: number;
  failed: number;
  tone: "ok" | "warn" | "running";
  live: { kind: string; label: string } | null;
};
export type RunSegmentView = RunSummaryView & { id: string };
export type RunView = RunSummaryView & {
  id: string;
  ownerMessageId: string;
  rev: RunRev;
  /** Only when reasoning split the run (a client with reasoning shown draws one row per segment). */
  segments?: RunSegmentView[];
};
/** A reference to a run whose full view rides on its placement message; never overwrites a stored value. */
export type RunRef = { id: string; rev: RunRev; ref: true };

/** `part.view` for a tool/patch part (and, D9, a media file part). */
export type PartView = {
  activity?: { kind: string; status: string; label: string; target: string; counted: boolean };
  runId?: string;
  segmentId?: string;
  gen?: number;
  media?: { kind: "image" | "video"; path: string };
};

export type MessageView = {
  /** The finished turn this message ends: duration / tokens / the verb seed. Never on a lone `getMessage`. */
  turn?: { durationMs: number | null; tokens: number | null; verbSeedId: string };
  truncation?: TruncationView;
  /** Ready inline media this message OWNS (a begin's message, else the show's), in first-sight order. */
  media?: MediaViewEntry[];
  /** The inline HTML snippets this message made (`canonicalWidgetEntries`): kept as long as the conversation, so a reload draws them. */
  widgets?: WidgetViewEntry[];
  /** handoff-thread-1: this message holds the handoff text that started its session. */
  handoff?: true;
  /** The runs this message touches (the full view on the run's placement message, a RunRef elsewhere). */
  runs?: Array<RunView | RunRef>;
};

export type OpencodeMessage = {
  info: OpencodeMessageInfo;
  // OpencodePart is open (index signature), so an OpencodeBackgroundResultPart
  // is already a member; renderers narrow on `type === "background-result"`.
  parts: OpencodePart[];
  /** Present only when the request asked for `{view:true}` and the box has something to say. */
  view?: MessageView;
};

// Generic SSE event envelope, mirroring opencode's `Event` union. The
// renderer switches on `type` and reads `properties` for the payload.
export type OpencodeEvent = {
  id?: string;
  type: string;
  properties: Record<string, unknown>;
};

// ── Box-side interpreted stream events (BET-551 / §17) ──
//
// The box is now the single interpreter of the opencode session stream
// (src/server/streamInterp.mjs). It publishes derived events on the existing
// /events bus with `{ kind: "stream", sub, sessionId, payload }`, where `sub`
// names the derivative and `payload` carries its typed value. The renderer
// consumes these via `onStreamEvent` instead of re-deriving them from raw
// `opencode` events (S1b). These types mirror the emissions in streamInterp.mjs.

export type StreamFlushPayload = {
  messageID: string;
  partID: string;
  field: "text" | "reasoning";
  text: string;
};

export type StreamRunningPayload = {
  running: boolean;
  // Raw session.status type ("busy" | "working" | "retry" | "idle"), additive.
  type?: string | null;
  // Epoch ms of the idle→busy edge; null when not running.
  since?: number | null;
};

export type StreamTurnCompletePayload = {
  complete: boolean;
  running: boolean;
  since?: number | null;
};

export type StreamTodosPayload = {
  active: Array<Record<string, unknown>> | null;
  visible: { visible: Array<Record<string, unknown>>; hiddenPending: number; hiddenDone: number } | null;
  allTerminal: boolean;
  anyTerminal: boolean;
};

export type StreamTruncationPayload = {
  kind: string;
  label: string;
  /** The explanation (WS11 D8); absent on an older box. */
  hint?: string;
  messageID?: string;
};

export type StreamQuestionsPayload = { questions: unknown[] };

export type StreamSubagentChildPayload = { childSessionId: string };

export type StreamSubagentPayload = Record<string, unknown>;

export type StreamToolStartedPayload = {
  sessionId: string;
  /** The tool PART id; identical on started / output / ended. */
  idx: string;
  callID: string;
  toolName: string | null;
  toolPresentationHint: string | null;
  status: string;
};

export type StreamToolOutputPayload = { sessionId: string; idx: string; text: string };

export type StreamToolEndedPayload = {
  sessionId: string;
  idx: string;
  ok: boolean;
  truncated?: boolean;
};

export type StreamPlanModePayload = { on: boolean };

export type StreamPermissionsPayload = { permissions: unknown[] };

/** `session.error`, minus the intentional `MessageAbortedError` (never emitted). `name` is opencode's raw error name, unchanged. */
export type StreamSessionErrorPayload = {
  name: string | null;
  message: string;
  /** The original provider message, present only when `message` was humanized (unwrapped) from it. */
  rawMessage?: string;
  /** The box's sentence for the banner + the reconnect target when it is a credential failure (absent on an older box). */
  display?: {
    text: string;
    reconnect: { providerID: string; label: string; accountsId: string } | null;
  };
};

// ── Slice A frames (OpenCode V2 migration, phase 1) ──
// Pinned in docs/superpowers/specs/2026-10-16-opencode-v2-phase1-frames-phase3-plugins.md.
// Together with the frames above they cover every raw opencode event the desktop
// renderer consumes, so a client can stop reading raw `opencode` events.
// `sessionId` on the envelope is the session the event belongs to (child sessions
// included — the client filters), except `childSession`, which is published under
// the PARENT's id.

/** `retry`: session.status type "retry" → value; the next busy/idle → `null` (cleared). */
export type StreamRetryPayload = {
  attempt: number;
  message: string;
  next?: number;
  action?: { title: string; message: string; label: string; link?: string };
  /** The box's copy for the retry card (absent on an older box). */
  headline?: string;
  caption?: string | null;
  body?: string | null;
} | null;

/** `stepEnded`: session.next.step.ended. `tokens` is all zeros when the event carried no usage. */
export type StreamStepEndedPayload = {
  messageID: string;
  tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } };
  cost?: number;
  finish?: string;
};

/**
 * `context`: the context window breakdown, measured by the box against the
 * session's SELECTED model (WS11 D2). `limit`/`model`/`basis` are absent on an
 * older box (whose breakdown is against the last reply's model).
 */
export type StreamContextPayload = {
  freshInput: number;
  cacheRead: number;
  cacheWrite: number;
  totalInput: number;
  pct: number | null;
  hasLimit: boolean;
  segments: { kind: "fresh" | "cacheRead" | "cacheWrite"; pct: number }[];
  limit?: number | null;
  model?: { providerID: string; modelID: string } | null;
  basis?: "selected" | "default" | "last-used" | null;
};

/**
 * `cache`: prompt-cache staleness. `staleAt` is the epoch-ms instant the cache
 * goes cold (null = nothing to warn about; absent on an older box) — the client
 * compares it with its own clock (WS11 D2).
 */
export type StreamCachePayload = {
  isStale: boolean;
  idleMs: number;
  staleTokens: number;
  ttlMs: number;
  lastCompleted?: number | null;
  staleAt?: number | null;
};

/** `toolBoundary`: a tool part reached a terminal status (once per part) — the queued-prompt drain trigger. */
export type StreamToolBoundaryPayload = {
  messageID: string;
  partID: string;
  callID: string;
  tool: string;
  status: "completed" | "error";
};

/** `compaction`: session.next.compaction.{started,delta,ended}. `text` is the initial text on started, the chunk on delta; `reason` only on started (additive to the pinned shape: the CompactionCard renders it). */
export type StreamCompactionPayload = {
  phase: "started" | "delta" | "ended";
  text?: string;
  reason?: string;
  /** On `ended`: the first non-blank line of what the compaction streamed (written by the box). */
  firstLine?: string | null;
};

/** `transcriptStale`: session.compacted — refetch the transcript. */
export type StreamTranscriptStalePayload = Record<string, never>;

/** `messageChanged`: a message (or one of its parts) changed — refetch it. Coalesced to ≤1 frame per message per 100 ms, trailing edge guaranteed. */
export type StreamMessageChangedPayload = { messageID: string };

/** `commandExecuted`: the origin of a slash-command user message — emitted by the box once it has correlated the command's user message (K6). */
export type StreamCommandExecutedPayload = { messageID: string; name: string; arguments: string };

/** Prompt delivery mode (V2 inbox): `steer` joins the running turn at its next step, `queue` waits for the turn to end. */
export type OpencodeDelivery = "steer" | "queue";

/** K2 — one pending user message in a session's V2 inbox. `id` is the user message id it will become. */
export type OpencodeInboxItem = {
  id: string;
  text: string;
  delivery: OpencodeDelivery;
  createdAt: number;
  attachmentCount: number;
};

/** K3 — the `inbox` frame payload / the `opencode:inbox` result: the FULL list of pending user items, oldest first. `epoch` is minted once per manta-server process; `rev` increases on every change within an epoch. */
export type OpencodeInboxSnapshot = { epoch: string; rev: number; items: OpencodeInboxItem[] };

/** K4 — the result of `opencode:inbox-cancel`. Only `cancelled` lets a client restore the text; `item` is the pre-cancel copy and is present only then. */
export type OpencodeInboxCancelResult = {
  outcome: "cancelled" | "delivered" | "unknown";
  item?: OpencodeInboxItem;
  /** The box's sentences (absent on an older box): a neutral notice, an error to show, and the text that may go back into the composer. */
  notice?: string | null;
  error?: string | null;
  restoreText?: string | null;
};

/** N1 — the result of `opencode:inbox-set-delivery`. `changed` only when the box observed V2 confirm the requested delivery; `delivered` when the item had already been sent. */
export type OpencodeInboxSetDeliveryResult = {
  outcome: "changed" | "delivered" | "unknown";
  notice?: string | null;
  error?: string | null;
};

/** `optimizer.compacted`: a background compaction of the open conversation. `text` is the box's full line, shown verbatim (absent on an older box). */
export type StreamOptimizerCompactedPayload = {
  beforeTokens: number | null;
  afterTokens: number | null;
  away: boolean;
  text?: string;
};

/** `inbox`: the interpreter's full pending-user-message list for a session (K3). */
export type StreamInboxPayload = OpencodeInboxSnapshot;

/** `childSession`: a subagent session was created; published under the PARENT's sessionId. */
export type StreamChildSessionPayload = { childSessionId: string; parentSessionId: string };

/** `aborted`: session.error MessageAbortedError (user Stop or a queued-drain abort). Not an error — no banner on iOS; the desktop shows its "aborted" banner unless it issued the abort itself. Payload is empty. */
export type StreamAbortedPayload = Record<string, never>;

/** `attention`: what the turn is blocked on (question wins over permission); `null` when nothing is pending. */
export type StreamAttentionPayload = { kind: "question" | "permission" | null };

// The box's authoritative "what is running right now" frame, replayed to every
// new /events subscriber (BET-922). A session absent from `sessions` is NOT
// running.
export type RunningSetPayload = {
  sessions: Array<{ sessionId: string; since?: number | null; type?: string | null }>;
  /** The box's interpreter process id (WS11 D11): run values of any other epoch are retired. */
  epoch?: string;
};

/** The live `toolRuns` frame (WS11 D11). Desktop uses `runs`/`closed`/`rebuilt`/`retired`; the phone also draws `layout`/`parts`. */
export type StreamToolRunsPayload = {
  epoch: string;
  full: boolean;
  gen: number;
  rebuilt?: true;
  retired?: string[];
  layout: unknown[];
  runs: RunView[];
  closed: string[];
  parts: unknown[];
};

export type StreamEnvelope = {
  sub:
    | "flush"
    | "running"
    | "turnComplete"
    | "todos"
    | "truncation"
    | "questions"
    | "permissions"
    | "subagent.child"
    | "subagent"
    | "context"
    | "cache"
    | "autoRename"
    | "optimizer.compacted"
    | "toolStarted"
    | "toolOutput"
    | "toolEnded"
    | "planMode"
    | "sessionError"
    | "retry"
    | "stepEnded"
    | "toolBoundary"
    | "compaction"
    | "transcriptStale"
    | "messageChanged"
    | "commandExecuted"
    | "inbox"
    | "childSession"
    | "attention"
    | "windowStatus"
    | "toolRuns"
    | "aborted"
    // Client-synthesised (never sent by the box): the events socket reconnected,
    // so every open panel must resync (see httpApi `fireResync`). `sessionId` is "".
    | "resync";
  sessionId: string;
  payload: unknown;
};

// Slash command exposed by opencode (`/init`, user-defined templates, etc.).
// V2 returns no `template`; the origin of a command's user message comes from
// the box (`info.command` on the message + the `commandExecuted` frame).
export type OpencodeCommand = {
  name: string;
  description?: string;
  source?: string;        // "command" | "project" | "global"
  argumentHint?: string;
  agent?: string;
  model?: string;
  template?: string;
  // Set only when manta-server can prove the definition always runs in a
  // background child session (spec N3); absent = unknown / foreground.
  background?: true;
};

// Agent definition exposed by opencode (build/plan/general-purpose + user
// subagents). Used for @-mention typeahead.
export type OpencodeAgent = {
  name: string;
  description?: string;
  mode?: string;          // "primary" | "subagent"
  native?: boolean;
  builtIn?: boolean;
};

// A configured opencode reference as read back from GET /api/reference
// (BET-1023). Alias is the @-mention name; exactly one of `path` (local
// directory) or `repository` (+ optional `branch`) describes the target.
// `description` advertises the reference to the agent.
export type OpencodeReference = {
  name: string;
  path?: string;
  repository?: string;
  branch?: string;
  description?: string;
  /** hidden references are omitted from @ autocomplete (opencode semantics). */
  hidden?: boolean;
};

// The user's editable view of a reference in Settings (BET-1023). Mirrors
// OpencodeReference but flattened for the add-form; `target` is the combined
// path-or-repository field, classified into path/repository on save.
export type ManagedReference = {
  alias: string;
  target: string;
  description?: string;
};

// A reference the renderer asks the server to write, following the
// setProviders/setSubagents writer contract (config-file edit + reload).
// Exactly one of `path` / `repository` must be set.
export type OpencodeReferenceUpsert = {
  alias: string;
  path?: string;
  repository?: string;
  branch?: string;
  description?: string;
};

// A custom provider entry as seen by the renderer (API key value is never
// forwarded — only whether one is set).
export type ProviderEndpoint = {
  id: string;            // opencode provider id, e.g. "my-provider"
  name: string;          // display name, e.g. "My provider"
  baseURL: string;       // e.g. "https://api.example.com/v1"
  hasApiKey: boolean;    // true if an apiKey is set; the value never leaves main
  enabledModels: string[]; // model ids present in this provider's opencode `models` map
};

// Result of probing a provider's baseURL/key for available models.
export type DiscoverResult =
  | { ok: true; models: { id: string }[] }
  | { ok: false; error: "unreachable" | "unauthorized" | "bad_response"; detail?: string };

// Input the renderer sends to set/replace a single provider. apiKey is optional:
// omitted/undefined means "keep the existing key"; empty string means "no key".
export type ProviderInput = {
  id: string;
  name: string;
  baseURL: string;
  apiKey?: string;
  enabledModels: string[];
};

// A configured subagent block from opencode.jsonc. Projected by readAgentBlocks.
export type SubagentDef = {
  name: string;          // agent name, e.g. "fast"
  model: string;         // "providerID/modelID", e.g. "anthropic/claude-haiku-4"
  description: string;   // human description, e.g. "Fast worker for mechanical tasks"
};

// Input the renderer sends to set/replace a single subagent.
export type SubagentInput = {
  name: string;
  model: string;
  description: string;
};

// Trimmed view of an opencode model from GET /api/model. The wire format
// includes provider auth (`options.aisdk.provider.apiKey`) — opencode.ts
// strips that field before this leaves the main process.
// Input modalities a model accepts/produces. Open-ended: "text" | "image" |
// "pdf" | "video" | "audio" | any provider-specific or custom value.
export type InputModality = string;

// Model capabilities. The box normalizes `capabilities.input` / `.output` to
// arrays of strings, but a client may be talking to an OLDER box (the desktop
// app and the box update on separate tracks), so both shapes reach clients —
// the provider's raw object-of-flags form and the canonical array form.
// `readModalities` (src/shared/modelGuide.mjs) is the ONLY supported way to
// read these two fields. `toolcall`/`reasoning`/`attachment` pass through as
// booleans. `toolcall` matches the upstream opencode capability name (the
// router's filterByConstraints checks `capabilities.toolcall`), so the box
// must NOT rename it to `tools` (BET-1228).
export type OpencodeModelCapabilities = {
  toolcall?: boolean;
  reasoning?: boolean;
  attachment?: boolean;
  input?: InputModality[] | Record<string, boolean>;
  output?: InputModality[] | Record<string, boolean>;
};

export type OpencodeModel = {
  id: string;            // e.g. "claude-opus-4-7"
  providerID: string;    // e.g. "anthropic"
  family?: string;
  name: string;          // human-readable, e.g. "Claude Opus 4.7"
  status?: "active" | "deprecated" | (string & {});
  enabled?: boolean;
  // `limit.context` is `number | null` where `null` = "the provider gave no
  // limit; do NOT fabricate one". `output` is only present when the provider
  // reported a positive finite value.
  limit?: { context: number | null; output?: number };
  // Price in $ per 1M tokens, as reported by the provider. Each field is
  // `number | undefined`: undefined (or a field absent from `cost`) means the
  // price is UNKNOWN, which is deliberately distinct from 0 (free) — the
  // router treats unknown as free but the distinction is load-bearing for a
  // later issue in the routing epic (BET-1228).
  cost?: {
    input?: number; // $ per 1M input tokens
    output?: number; // $ per 1M output tokens
    cacheRead?: number; // $ per 1M cached-read tokens
    cacheWrite?: number; // $ per 1M cache-write tokens
  };
  // REQUIRED after normalization (always at least `{}`).
  capabilities: OpencodeModelCapabilities;
  variants?: Array<{ id: string }>;
  // User-supplied display override (via Settings → Models → edit). Set by the
  // server at listModels() time from AppConfig.modelOverrides; absent when the
  // model has no override. Supersedes the static modelGuide blurb in the
  // settings table.
  description?: string;
};

// A per-model display override. Keyed by "providerID/modelID" in
// AppConfig.modelOverrides and applied to OpencodeModel at listModels() time,
// so BOTH the Settings model table and the composer's ModelMenu/ModelPicker
// (which source from opencodeModels()) reflect it on the next fetch. Each
// field is optional; an omitted field falls back to the provider's own value /
// the static modelGuide blurb. `context` is the context window size in tokens.
export type ModelOverride = {
  name?: string;
  description?: string;
  context?: number;
};

// Trimmed session list entry from GET /session. `model` is the last model used
// on this session (per-prompt metadata, not a session setting).
export type OpencodeSessionListItem = {
  id: string;
  slug?: string;
  projectID?: string;
  directory?: string;
  title?: string;
  parentID?: string;
  cost?: number;
  tokens?: { input: number; output: number };
  model?: { id: string; providerID: string; variant?: string };
  time?: { created?: number; updated?: number };
};

// Pending permission request emitted when a tool (Write/Edit/Bash/etc) needs
// user approval. `tool.callID` links back to the matching ToolPart in the
// transcript. `patterns`/`always` carry the scope opencode would grant if the
// user picks "always" — usually a glob like ["/tmp/*"].
export type PermissionRequest = {
  id: string;
  sessionID: string;
  permission: string;          // category, e.g. "external_directory", "bash"
  patterns?: string[];
  always?: string[];
  metadata?: Record<string, unknown>;
  tool?: { messageID: string; callID: string };
};

// Question tool — Claude asks the user structured multiple-choice questions
// mid-task. v2 API only. Events: question.asked, question.replied, question.rejected.
export type QuestionOption = { label: string; description: string };
export type QuestionInfo = {
  question: string;   // full question text
  header: string;     // short label (max 30 chars)
  options: QuestionOption[];
  multiple?: boolean; // allow multi-select
  custom?: boolean;   // allow free-text answer
};
export type QuestionRequest = {
  // Canonical key: tool.callID when present (dedupes the live question.asked
  // event with transcript recovery). NOT the API reply key — see requestId.
  id: string;
  sessionID: string;
  questions: QuestionInfo[];
  tool?: { messageID: string; callID: string };
  // The opencode `que_…` request id from the question.asked event. This is
  // the id opencode's form reply/reject routes accept. Absent
  // for transcript-only recovered questions (which are thus unanswerable).
  requestId?: string;
  /** Set by the box (`questions-plan-1`) on a plan_exit question: the plan card's data. Absent on an ordinary
   *  question and on an older box (the question then renders as an ordinary card). */
  plan?: PlanQuestionView;
};

/** The plan card's data for a plan_exit question, decided on the box (WS11 D10). */
export type PlanQuestionView = {
  title: string;
  text: string;
  steps: number;
  files: number;
  path: string | null;
  pageUrl: string | null;
};

// ----- Voice / speech-to-text (Groq) -----

// Input for voice:transcribe. `buffer` is the raw audio bytes captured by
// MediaRecorder on the renderer side; `mime` is the recorder's mimeType
// (e.g. "audio/webm;codecs=opus" on Chromium, "audio/mp4" on iOS Safari).
export type VoiceTranscribeInput = {
  buffer: ArrayBuffer;
  mime: string;
};

export type VoiceTranscribeResult = {
  text: string;
};

// ----- Voice notes (BET-830 / BET-837) -----

// A stored voice note as the RENDERER sees it. The server stores `peaks` as a
// base64 string and hands records back over JSON; the client decodes that to a
// `Uint8Array` at the transport boundary (httpApi.ts `voiceListNotes`), so the
// shared type here is already the component-friendly byte array.
export type VoiceNoteRecord = {
  id: string;
  sessionId: string;
  transcript: string;
  mime: string;
  durationMs: number;
  peaks: Uint8Array;
  createdAt: number;
  expiresAt: number | null;
  // The audio may have been swept (TTL) even though the transcript + waveform
  // survive. When false the player renders a disabled/dimmed affordance.
  audioAvailable: boolean;
};

// Input for voiceUploadNote — the raw audio bytes + the waveform/duration that
// rode back with the artifact from useVoiceRecorder.
export type VoiceUploadNoteInput = {
  sessionId: string;
  buffer: ArrayBuffer;
  mime: string;
  durationMs: number;
  peaks: Uint8Array;
};

// Result of voiceUploadNote — a 200 (stored + transcribed, note ready to
// render) or a 409 (stored but transcription failed; the pending row keeps
// its id to retry against). Other statuses (no key, invalid session) resolve
// to a non-throwing `{ ok:false }` so the caller can decide how loudly to
// fail — the pending row's error state is the intended surface.
export type VoiceUploadNoteResult =
  | { ok: true; note: VoiceNoteRecord }
  | { ok: false; status: number; id?: string; error: string };

// Result of voiceRetryNote — 200 (transcription now present) or 409 (failed
// again, keep the error state) / 404 (audio swept, regenerate the note).
export type VoiceRetryResult =
  | { ok: true; id: string; transcript: string }
  | { ok: false; status: number; error: string };

// ----- Subscription provider auth (BET-308 / BET-309) -----
//
// The connect-card UI on Settings → Providers (and Onboarding step 2) lists
// one row per supported provider from src/server/subscriptionProviders.mjs
// and lets the user connect / disconnect each. `IPC.opencodeProviderAuth`
// carries a discriminated union on `action`:
//
//   "status"      → list every provider + whether it's currently connected.
//   "start"       → begin an OAuth flow for `id`, returning either a connect
//                   shape + URL/instructions/methodIndex OR `api-key` to
//                   indicate the renderer should switch to the key form.
//   "code"        → submit the user-typed OAuth callback code.
//   "key"         → submit an API key (Kimi).
//   "disconnect"  → remove the provider's auth from opencode's store.
//
// "shape" on the `start` response is what the renderer keys the UI on:
//   "oauth-auto"  — opencode's Codex headless flow. The server fires the
//                   callback DETACHED (`POST /provider/{id}/oauth/callback`
//                   blocks until the user approves on the device page) and
//                   the renderer polls its outcome via the `oauth-status`
//                   action instead of watching `connected[]` (opencode only
//                   computes that set at startup). See rpc.mjs's `start`
//                   branch and the `oauth-status` action.
//   "oauth-code"  — same UX, but opencode returned a short code to show inline.
//   "api-key"     — render the password input (or the no-flow case).

export type SubscriptionStatus = {
  id: string;             // provider id from the registry
  label: string;          // human label, e.g. "Codex"
  plan: string;           // the plan the user is paying for, e.g. "ChatGPT Plus / Pro"
  console: string | null;  // where to mint a key (Kimi), or null
  docs: string;           // canonical setup doc URL
  connected: boolean;     // true iff opencode reports this provider connected
  // BET-1320: the credential is owned outside Manta (e.g. the Claude CLI), so
  // a Disconnect cannot be delivered — the UI shows `managedBy` instead.
  managedExternally: boolean;
  managedBy: string | null;
  // Only on a row that stands for several opencode providers (the one Kimi row:
  // one provider per region). The box reads that row's usage and health under these.
  providerIDs?: string[];
};

export type SubscriptionConnectShape =
  | "oauth-auto"
  | "oauth-code"
  | "api-key"
  // BET-354: Claude-only. The renderer mounts a live terminal pane for
  // `claude auth login` and feeds the Anthropic callback code back
  // through pty:write; completion is detected via the credentials file
  // mtime (see opencode.mjs pollClaudeLogin).
  | "claude-login";

// BET-354: progress object returned by the claude-status RPC action.
// "no-file"      → credentials file is missing — keep polling.
// "pre-existing" → file exists but was last modified BEFORE the card
//                  mounted. The user already had a working login and did
//                  not complete a fresh OAuth. The renderer surfaces
//                  this as a distinct failure.
// "completed"    → file modified AT or AFTER startedAt. The server has
//                  already called restartOpencode + probed connected[];
//                  `connected: true` means `anthropic` is now in
//                  opencode's provider list and the card flips to done.
export type ClaudeLoginProgress =
  | { state: "no-file" }
  | { state: "pre-existing" }
  | {
      state: "completed";
      restart: { ok: true } | { ok: false; error: string };
      connected: boolean;
      restartAttempts: number;
    };

export type OpencodeProviderAuthRequest =
  | { action: "status" }
  | { action: "start"; id: string }
  | { action: "code"; id: string; methodIndex: number; code: string }
  | { action: "key"; id: string; key: string }
  | { action: "disconnect"; id: string }
  // BET-354: Claude login completion poll. Mirrors the renderer's 1s
  // tick while in the claude-login phase. Server-side: file mtime check
  // + restartOpencode() if changed + connected[] verification. The
  // server retains startedAt across requests by keying off sessionKey.
  | { action: "claude-status"; sessionKey: string; startedAt: number }
  | { action: "oauth-status"; id: string }
  // Abandon the in-flight device wait for `id` (card closed / cancelled /
  // retried), so the next attempt is not judged against the dead one.
  | { action: "oauth-cancel"; id: string };

export type OpencodeProviderAuthResult =
  | { action: "status"; providers: SubscriptionStatus[] }
  | {
      action: "start";
      shape: SubscriptionConnectShape;
      url?: string;
      instructions?: string;
      methodIndex?: number;
      // BET-354: when shape === "claude-login", the start response
      // carries the server-generated sessionKey + startedAt for the
      // live-terminal connect card. The renderer then mounts a Terminal
      // pane with that sessionKey (driven via pty:spawn) and polls
      // claude-status on its 1s tick.
      sessionKey?: string;
      startedAt?: number;
      cwd?: string;
    }
  | { action: "code"; ok: boolean; error?: string }
  | { action: "key"; ok: boolean; error?: string }
  | { action: "disconnect"; ok: boolean; error?: string }
  // BET-354: claude-status result. `progress.state === "no-file"` is
  // the keep-polling case; `pre-existing` is a distinct failure (the
  // user already had a working login and the connect was a no-op);
  // `completed` means restartOpencode fired + the connect[ed] probe ran.
  | { action: "claude-status"; ok: boolean; progress?: ClaudeLoginProgress; error?: string }
  | { action: "oauth-status"; state: "pending" | "ok" | "error"; error?: string }
  | { action: "oauth-cancel"; ok: boolean };

// ===== WS09 box views (iOS↔desktop parity, 09-models-usage.md "Server-first") =====
// The wire shapes of the `models:*`, `usage-stopped:view/apply`, `usage:alerts`
// and `usage:remind-at-reset` channels and the additive `view` / `tone` /
// `unpricedByProvider` fields. The box (src/server/modelsTable.mjs & friends)
// owns every rule; clients render these verbatim.

export type ModelsTableRow = {
  key: string; // "providerID/modelID"
  providerID: string;
  modelID: string;
  name: string;
  contextLabel: string | null; // "200k" / "1M"
  tier: "fast" | "balanced" | "deep" | null;
  description: string | null;
  searchText: string; // lower-case; client search = substring
  deprecated: boolean;
  deprecatedLocked: boolean;
  isMain: boolean;
  isSub: boolean;
  isDefault: boolean;
  canMakeDefault: boolean;
  defaultHint: string | null;
  editable: { name: string; description: string; context: number | null };
};
export type ModelsTableResult = {
  supported: true;
  defaultKey: string | null;
  defaultLine: { name: string; providerID: string } | null;
  rows: ModelsTableRow[];
};
export type ModelsSubOutcome = "applied" | "not-applied" | "saved-not-live";
export type ModelsWriteOk = {
  ok: true;
  table: ModelsTableResult;
  message: string;
  outcome?: ModelsSubOutcome;
  retry?: boolean;
  ignored?: string[];
};
export type ModelsWriteErr = { ok: false; field?: string; code: string; message: string };
export type ModelsWriteReply = ModelsWriteOk | ModelsWriteErr;

export type ModelsPickerResult = {
  supported: true;
  groups: { provider: string; keys: string[] }[];
  locked: string[];
  selectable: string[];
  delegateGroups: { provider: string; keys: string[] }[];
  recents: { providerID: string; modelID: string; variant?: string; fast?: boolean; key: string }[];
};

export type UnidentifiedRow = {
  key: string;
  label: string;
  providerID: string;
  modelID: string;
  state: "exact" | "ambiguous" | "none";
  confidence?: "certain" | "probable";
  evidence?: string;
  catalogId: string | null;
  match?: { id: string; name: string; tier?: "fast" | "balanced" | "deep"; context?: number; description?: string };
  candidates: { id: string; name: string }[];
  missing: ("identity" | "price" | "caching" | "quality")[];
  help: string;
  actions: ("confirm" | "change" | "pick" | "identify")[];
  chips?: boolean;
};
export type UnidentifiedList = {
  supported: boolean;
  intro: string;
  footer: string;
  unavailableText?: string;
  rows: UnidentifiedRow[];
};
export type ModelsDeclareForm = {
  catalogId: string;
  price: "free" | "custom" | null;
  costIn: string;
  costOut: string;
  caching: "none" | "custom";
  reads: boolean;
  writes: boolean;
};
export type ModelsDeclareInput =
  | { key: string; catalogId: string }
  | { key: string; form: ModelsDeclareForm };
export type ModelsDeclareReply =
  | {
      ok: true;
      outcome: "resolved" | "still-needs" | "catalogue-unavailable";
      row: UnidentifiedRow | null;
      list: UnidentifiedList;
      message: string;
    }
  | { ok: false; field?: string; code?: string; message: string };

export type ModelsSetPriceInput = {
  providerID: string;
  modelID: string;
  draft: { input: string; output: string; cacheRead: string; cacheWrite: string };
};
export type ModelsSetPriceReply =
  | {
      ok: true;
      message: string;
      warning?: string;
      unpricedByProvider: { providerID: string; models: string[] }[];
    }
  | { ok: false; field?: string; message: string };

export type LedgerView = {
  segments: { kind: "cacheRead" | "cacheWrite" | "output" | "input"; label: string; pct: number; inline: boolean }[];
  caption: string;
  topModels: { key: string; turns: number; costPerTurn: number; tokensPerSec: number | null; cost: number }[];
  agents: { label: string; isChild: boolean; turns: number; costPerTurn: number; cost: number }[];
  emptyModels: string;
  emptyAgents: string;
};

export type OptimizerStatView = {
  id: string;
  label: string;
  value: string;
  detail: string;
  tone: "neutral" | "ok" | "warn";
};
export type OptimizerSummaryView = {
  switch: { on: boolean; label: string; body: string };
  subrows: { id: string; name: string; text: string; chip: string }[];
  windowsCaption: string;
  windows: {
    key: string;
    title: string;
    resetsAt: number | null;
    pct: number;
    pctLabel: string;
    band: "ok" | "warn" | "danger";
    forecastPct: number | null;
    forecastWarn: boolean;
    forecastLabel: string;
    pressure: { text: string; tone: "neutral" | "ok" | "warn" };
  }[];
  metered: { name: string; role: string; price: string }[];
  meteredCaption: string;
  activity: { id: string; ts: number; headline: string; detail: string; rolledBack: boolean }[];
  activityCaption: string;
  activityEmpty: string;
  stats: OptimizerStatView[];
};
export type OptimizerSeriesView = {
  heading: string;
  trimming: { name: string; text: string; chip: string } | null;
  hasCounterfactual: boolean;
  noActivity: boolean;
  emptyText: string;
  legend: { sent: string; raw: string; noCounterfactual: string | null };
  savingLabel: { text: string; tone: "ok" | "warn" } | null;
  potentialLine: string | null;
  rawValues: number[];
  stats: OptimizerStatView[];
};

export type UsageResumeRowView = {
  conversation: string;
  name: string;
  armed: boolean;
  isNew: boolean;
  snippet: string | null;
  provider: string | null;
  model: string | null;
  window: { label: string; resetsAt: number | null };
  cost: { warm: boolean; reReadTokens: number; label: string };
};
export type UsageResumeView = {
  supported: true;
  title: string;
  header: string;
  hasArmed: boolean;
  unarmedCount: number;
  totalCount: number;
  emptyText: string;
  groups: { workspace: string; rows: UsageResumeRowView[] }[];
  coldNote: { one: string; many: string };
};
export type UsageResumeApplyInput = { selected: string[]; dryRun?: boolean };
export type UsageResumeApplyReply = {
  ok: boolean;
  canApply: boolean;
  title: string;
  arm: string[];
  disarm: string[];
  applied?: { armed: string[]; disarmed: string[] };
  failed?: { conversation: string; name: string; message: string }[];
  message?: string;
};

export type UsageAlert = {
  id: string;
  key: string;
  level: "warn" | "limit";
  provider: string;
  windowKind: string;
  windowLabel: string;
  pct: number;
  resetsAt: number | null;
  text: string;
  raisedAt: number;
  expiresAt: number | null;
  sticky: boolean;
  canRemind: boolean;
  canKeepGoing: boolean;
};
export type UsageAlertsList = {
  supported: true;
  bootId: string | null;
  revision: number;
  alerts: UsageAlert[];
};
export type UsageAlertFrame = {
  bootId: string;
  revision: number;
  alert?: UsageAlert;
  retired?: string[];
};
export type UsageRemindReply =
  | { ok: true; job?: unknown; fireAt: number }
  | { ok: false; code: string; message: string };

// ---------------------------------------------------------------------------
// Agent screens (docs/superpowers/specs/2026-11-26-agents-screens.md §6.1)
// ---------------------------------------------------------------------------
export type TaskQuestionState = "open" | "answered" | "dismissed" | "failed" | "lapsed" | "settled"; // lapsed: its task is gone, or 7 days passed unanswered; settled: Manta settled it under the user's settings
export interface TaskQuestion {
  id: string; // "sq_<16 hex>" ("tq_<16 hex>" before 15 Dec 2026)
  /** Where the answer goes: a task / plain job (`job`), a chat, an agent's conversation, or a subagent (to the child while it runs, then to its parent). Absent: `job`. */
  owner?: { kind: "chat" | "agent-chat" | "job" | "subagent"; jobId?: string; agentSlug?: string; title?: string; parentSessionID?: string };
  sessionID?: string; // the session that asked
  rootJobId: string; // the task (continuations share it); "" for a question asked in a chat
  jobId: string; // the round that asked; "" for a question asked in a chat
  parentSessionID: string; // the chat that owns the task (where the card shows)
  agentSlug: string | null;
  agentName: string;
  project: string | null; // registry slug of the task's folder
  taskName: string;
  questions: { question: string; options: { label: string; description: string }[]; multiple: boolean }[];
  state: TaskQuestionState;
  askedAt: number;
  answeredAt: number | null;
  lapsedAt?: number; // set when state is "lapsed"; `error` then says why
  answer: string[][] | null; // as the card sent it
  delivery: "steer" | "send" | "continue" | "continue-pending" | null;
  settled?: { by: "manta"; choice: string | null; kind: string; level: "auto" | "tell" | "tracker"; why: string; at: number }; // when state is "settled"
  delivering: { messageID: string; at: number } | null; // claim of an answer in flight
  error: string | null; // the last refusal, shown under the card
  /** On a merge question (capability `merge-result-1`): what changes for the user, as the run that left the commit put it, and its item. */
  result?: { text: string; itemId: string; number: number };
  /** The key `needs:context` reads this question's context text with (W5b; added to the Needs-you read). Absent on an older box. */
  contextKey?: string;
  /** What answering would do, under the settings as they are now (capability `question-act-1`). Absent on an older box: a spoken answer then needs a tap. */
  act?: QuestionAct;
}
/** `agents:question-get` input `{ id }`: what became of one question. */
export interface TaskQuestionRead {
  question: TaskQuestion | null; // as in the store, any state; null: the box has no such question
  closed: string | null; // why it takes no answer any more (dismissed, settled, lapsed, failed), else null
}
/** `confirm`: a spoken answer must be confirmed by a tap. `kind`: an autonomy action kind or `close-item` / `wait` / `split` / `product` / `user-only`; null when nobody knows. */
export interface QuestionAct {
  kind: string | null;
  confirm: boolean;
  /** The one answer `kind` describes. `confirm: false` covers that answer only: any other choice or free text needs a tap. */
  option?: string;
}
/** How an answer was given, on `agents:question-answer` and `agents:item-wait-answer`. Absent `via`: tapped or typed. */
export interface AnswerVia {
  /** `voice-call`: the box's own, for an answer heard in a call (`confirmed` doesn't count for it). The RPC layer refuses it from a client. */
  via?: "voice" | "voice-call";
  confirmed?: true;
}
/** A spoken, unconfirmed answer to a question that needs a tap: nothing was changed. */
export interface ConfirmRequired {
  ok: false;
  code: "CONFIRM_REQUIRED";
  error: string;
}
/** On `opencode:prompt` (capability `spoken-1`): the message was spoken; `recordedAt` in ms. The box sends one prompt per `noteId`. */
export interface SpokenNote {
  noteId: string;
  recordedAt: number;
}
export interface TaskQuestionEvent {
  id: string;
  parentSessionID: string;
  rootJobId: string;
  state: TaskQuestionState;
}
// ---- Settings → Research sources (docs/superpowers/specs/2026-11-28-research-layer.md §6.6) ----
/** One row of `research:sources-list`: the box-wide ordered list agents search (array order = priority). Built-ins carry only code-owned fields. */
export interface ResearchSource {
  id: string;
  builtin: boolean;
  enabled: boolean;
  /** Private: may receive project details (agents never quote or name it). Otherwise it is an outside source. */
  private: boolean;
  name: string;
  description: string;
  kind: "builtin" | "command" | "url";
  command?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  /** Names of the secrets the source references (`{secret:NAME}`), never values. */
  secretRefs: string[];
  /** The referenced secrets Secrets doesn't have. */
  missingSecrets: string[];
  addedBy: string;
}
export interface ResearchSourcesList {
  sources: ResearchSource[];
  /** The Architect migration's notes, until the next save. */
  notices: string[];
  /** Which list this is: a save sends it back, so one made from an older list is refused. Absent from an older box. */
  version?: string;
  /** Set (with no sources) when the store can't be read; a safe sentence. */
  error?: string;
}
/** What the page sends back: the whole ordered list. A built-in is `{ id, enabled }`; a user source is its fields plus `enabled`. */
export interface ResearchSourceInput {
  id: string;
  enabled: boolean;
  name?: string;
  description?: string;
  private?: boolean;
  command?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
}
export type ResearchSourcesSaveResult = { ok: true; version?: string } | { ok: false; error: string; id?: string; stale?: boolean };
export type ResearchSourcesTestResult = { ok: true; ms: number; count: number; first?: { title: string; url?: string }; sample?: string } | { ok: false; error: string };
/** One connected provider of `providers:order-list`, in the order hidden work follows (array order = priority). */
export interface ProviderOrderRow {
  id: string;
  name: string;
  billing: "subscription" | "pay-per-token" | "unknown";
  /** `no-model`: nothing of this provider is ticked for background work. */
  state: "ready" | "at-limit" | "signed-out" | "no-credit" | "unavailable" | "no-model";
  /** `at-limit` only, when known (epoch ms). */
  resetsAt?: number;
}
/** What one kind of Manta's own jobs would use now. */
export interface HiddenWorkRow {
  id: string;
  name: string;
  strength: "light" | "standard" | "strong";
  /** null: nothing fits now. */
  model: { key: string; name: string; providerID: string } | null;
  /** The model is one strength below the need. */
  weaker?: true;
  /** The providers higher in the order (all of them when `model` is null), and why each wasn't used. */
  passedOver: { providerID: string; reason: ProviderOrderRow["state"] | "not-strong-enough" | "only-stronger" | "context" }[];
}
/** `providers:order-list` (server/providerOrder.mjs). */
export interface ProviderOrderList {
  providers: ProviderOrderRow[];
  work: HiddenWorkRow[];
  /** false = the user never set an order. */
  custom: boolean;
  /** Send it back with the save. */
  version?: string;
  /** A safe sentence; the lists are then empty. */
  error?: string;
}
/** `providers:order-save` `{ order, version? }`: the whole list. A refusal wrote nothing. */
export type ProviderOrderSaveResult = { ok: true; version: string } | { ok: false; error: string; stale?: true };
/** The profile's Research tab line (`agents:profile` → `researchLine`): what every agent on the box searches, and the library's size. */
export interface AgentResearchLine {
  sources: { id: string; name: string; private: boolean }[];
  /** null when the library couldn't be read. */
  library: { entries: number; savedByAgent: number } | null;
}
export interface AgentTrackerLine {
  /** Projects where it sorts new items. */
  sort: string[];
  /** Projects where it chases stuck ones. */
  chase: string[];
  /** The markers it takes items for, and where. */
  handle: Array<{ label: string; projects: string[] }>;
}
export interface AgentSeat {
  project: string;
  projectName: string;
  brief: string;
  addedAt: number;
  addedBy: "user" | "mention" | "handoff" | "chat" | "architect";
  notes: number | null; // knowledge pages of that project, null when unknown
  memory: { label: string; access: "read" | "read-write" | "none"; note: string }[];
}
export interface AgentResearchEntry {
  id: string;
  topic: string;
  sourceCount: number | null;
  ageDays: number | null;
  status: "fresh" | "stale" | "missing";
  thin: boolean;
  // The Research tab's expansion (all absent on an older box, and when there is nothing to say): the public sources the entry rests
  // on (one per publisher or site; `url` only when it is http(s)), how many findings came from private sources (counted, never
  // listed — the library doesn't say which findings share a source), and the other agents whose applied changes rest on it.
  sources?: { label: string; url: string | null }[];
  privateSources?: number;
  usedBy?: string[];
}
export interface AgentProfile {
  info: AgentInfo;
  seats: AgentSeat[];
  lastChangedAt: number | null;
  builtBy: "architect" | "manta" | "user" | "built-in";
  refresh: { enabled: boolean; routineId: string | null; /** The day of the month the refresh runs (read-only); null when the agent has none. Absent on an older box. */ day?: number | null }; // enabled defaults to true (provisioned on sync)
  /** The body of the agent's file, for the Overview. Absent on an older box. */
  instructions?: string;
  research: AgentResearchEntry[];
  /** The sources every agent searches, in order, and the library's size (the Research tab's line). Absent on an older box and when the sources can't be read. */
  researchLine?: AgentResearchLine;
  /** What the agent does in the work tracker, per project (project names). Absent when it does nothing there, on an older box and when the tracker can't be read. */
  tracker?: AgentTrackerLine;
  /** Architect v2 §3.4: the agent's trial runs, newest first (≤ 20). Absent on an older box. */
  trials?: AgentTrial[];
  /** Architect v2 §4: the skills the agent has, with where each came from. Absent on an older box. */
  skills?: AgentSkillInfo[];
  /** Architect v2 §5.1: what the agent learned from the user's corrections, newest first (the Learned tab). Absent on an older box. */
  learned?: LearnedRule[];
}
export interface FleetCell {
  jobId: string;
  title: string;
  at: number;
  state: "working" | "needs-you" | "done" | "failed" | "idle";
  detail: string; // "4/7 · 1 question", "11 issues", "Gmail token", "last task 3d ago"
}
export interface AgentFleet {
  asOf: number;
  projects: { slug: string; name: string }[];
  rows: {
    slug: string;
    name: string;
    color: string | null;
    seats: string[];
    cells: Record<string, FleetCell | null>;
    tasksThisWeek: number;
  }[];
  week: { tasks: number };
  // `links`: recap lines about one task the user can open (a failure they asked for); `line` indexes `lines`. Absent on an older box.
  recap: { since: number | null; lines: string[]; links?: { line: number; jobId: string }[] };
}
// A finished task waiting on the user (spec §2.1, rule set P1): it ended "needs a decision", or it is the user's own task with a
// branch that has not landed. `reason` says which, in the words the screen shows.
export interface NeedsYouReview {
  jobId: string;
  agentSlug: string;
  project: string | null;
  name: string;
  finishedAt: number;
  filesChanged: number;
  branch: string | null;
  resultText: string;
  reason: string; // "Needs a decision" (a branch nobody merged is not an item any more; an older box may still send one, `endedBlocked: false`)
  endedBlocked?: boolean; // the decision case (absent on an older box)
  /** The question the task ended on, as it asked it (absent on an older box): what the user is asked to decide. */
  decision?: { questions: Array<{ question: string; options: Array<{ label: string; description: string }>; multiple: boolean }> };
}
// Fleet redesign (docs/superpowers/specs/2026-11-28-fleet-redesign.md §2.2): the Fleet page's read.
export type FleetAskedBy =
  | { by: "you" }
  | { by: "manta"; sessionId: string | null }
  | { by: "routine" }
  // an agent's own conversation asked for the task (agent chat tasks)
  | { by: "agent-chat"; agentSlug: string; sessionId: string | null };
export type FleetOutcome = "done" | "didnt-finish" | "interrupted" | "stopped";
// Rows are working sessions (spec §5b): what runs beneath a row (a subagent, a helper job) is listed in its Details, never a row.
export interface FleetSub {
  key: string;
  title: string;
  status: "in-progress" | "paused-by-you" | "finished" | "didnt-finish";
  /** The job's id (Resume / Stop apply to it); null for a subagent session that is not a job. */
  jobId: string | null;
  agentSlug: string | null;
}
/** Fields every row of the box's session-level read carries (all absent on an older box, which sends job rows). */
export interface FleetRowSession {
  /** The model the task ran on ("provider/model"), as its newest round was sent; null when none was recorded. Absent on an older box. */
  model?: string | null;
  /** The tracked item this task is for, when it is for one (absent otherwise, and on an older box). */
  item?: { number: number; title: string };
  /** The row's identity: a chat row's session id, a task row's job id. */
  key?: string;
  /** `chat`: a session that is working (no job of its own); `task`: the row is a job (Stop and Resume apply). */
  kind?: "chat" | "task";
  sessionId?: string | null;
  /** Where Open session goes for a row that has a window. */
  window?: { tmuxSession: string; index: number } | null;
  subs?: FleetSub[];
}
export interface FleetTask extends FleetRowSession {
  jobId: string; // the task's newest round; "" for a chat row
  /** What the session is doing now, one line (progress report, else in-progress to-do, else its last short status). May be "". */
  oneLiner?: string;
  rootJobId: string;
  title: string;
  agentSlug: string;
  project: string | null; // registry slug
  projectName: string | null;
  /** When its work began; null when the box has no trustworthy start (never 0: no duration is drawn from it). */
  startedAt: number | null;
  branch: string | null;
  askedBy: FleetAskedBy;
  /** `paused-by-you`: the box only ever pauses a task at the user's request. */
  status: "in-progress" | "paused-by-you";
  pausedAt: number | null;
}
export interface FleetEnded extends FleetRowSession {
  jobId: string;
  rootJobId: string;
  title: string;
  agentSlug: string;
  project: string | null;
  projectName: string | null;
  startedAt: number;
  branch: string | null;
  askedBy: FleetAskedBy;
  endedAt: number;
  outcome: FleetOutcome;
  /** One plain sentence: the agent's own line for an ordinary end, else the box's own from recorded facts. */
  sentence: string;
  /** The technical record, shown in Details. */
  facts: string;
  /** "Still running when it ended: …" (or "Stopped …", what the box stopped): commands the task had running when it ended. Absent when none (or on an older box). */
  stillRunning?: string;
}
/**
 * Fleet → Projects overview (docs/superpowers/specs/2026-11-29-fleet-projects-overview.md §6.6): what the box wrote about one project.
 * `ready`: text stored and no attempt running or failed since; `writing` / `failed`: a newer attempt is running / failed (the stored text,
 * when there is one, keeps showing).
 */
export interface FleetProjectSummary {
  state: "ready" | "writing" | "failed";
  /** null: never written. Equals `short` (kept so an older renderer still shows one line). */
  text: string | null;
  /** Round 7 (spec §13.5): the outcome headline (≤ 60 characters). Absent on an older box; null: written by version 1, or never written. */
  title?: string | null;
  /** The short summary (1–2 sentences, ≤ 200 characters). */
  short?: string | null;
  /** More details: 0–5 bullets, no headings. */
  details?: string[];
  writtenAt: number | null;
  /** running row key → phrase (≤ 6 words) */
  phrases: Record<string, string>;
}
/** What the work tracker holds for a project (absent on an older box and when the tracker can't be read; a project with nothing in it has none). */
export interface FleetProjectItems {
  /** Open items not started yet (kept for older clients; the page draws `work`). */
  open: number;
  /** Open items started once (kept for older clients; they are not all running: see `work`). */
  active: number;
  /** Dated follow-ups that have come due and are not sorted yet (said by the summary, not drawn as a count). */
  dueFollowUps: number;
  /** Where each open item stands now (absent on an older box: the page then says nothing about counts). Every visible open item is in exactly one part. */
  work?: FleetProjectWork;
}
/** The open work items of a project, split by facts the box holds. */
export interface FleetProjectWork {
  /** A handler's task is running for them. */
  running: number;
  /** A next step is open or queued, but nothing runs for them. */
  waiting: number;
  /** Of `waiting`: queued background work, the kind the background budget can hold back. */
  waitingBackground: number;
  /** The labels the waiting items wait on, most first (at most 3). */
  waitingMarks: Array<{ label: string; count: number }>;
  /** The queued task that has been refused longest: since when (epoch ms) and why it hasn't started. Absent when none of them was refused (a box before this, or all just queued). */
  oldestWait?: { since: number; kind: "budget" | "slots" | "limit" | "other"; until?: number; label?: string };
  /** Items in a step only Manta does, by the project's own marker. */
  manta: Array<{ label: string; count: number }>;
  /** Started, nothing open after the last step. */
  noNext: number;
  /** Of `noNext`: how many are due for the sorter, which picks a next step for them. The others ended before sorting came back and are left as they are. */
  noNextSorting: number;
  /** The first numbers of those (at most 4). */
  noNextItems: number[];
  /** Not started, not sorted into a step yet. */
  toDo: number;
  /** Held for the user's answer (the decision card shows them). */
  you: number;
}
/** The background budget's pause, said once on the Fleet page: what its sentence quotes (null on the page's read: nothing is paused). */
export interface FleetBudgetPause {
  paused: import("./api.js").BudgetPaused;
  plan: import("./api.js").BudgetPlanStatus | null;
  dailyCapUsd: number;
}
export interface FleetProject {
  slug: string;
  name: string;
  items?: FleetProjectItems;
  /** null: nothing stored and no attempt yet */
  summary: FleetProjectSummary | null;
  /** The newest task that ended in the last 7 days. */
  lastEnded: { title: string; sentence: string; endedAt: number; /** It stopped on a decision for the user (absent on an older box). */ endedOnDecision?: boolean } | null;
  /** A task started or ended in the last 7 days. */
  activeWithin7d: boolean;
  /** The project has an enabled routine or scheduled task (spec §13.4): listed, shown under Quiet when nothing else is going on. Absent on an older box. */
  scheduled?: boolean;
}
export interface FleetTasks {
  asOf: number;
  running: FleetTask[];
  /** Tasks that ended since local midnight on the box, newest first. */
  ended: FleetEnded[];
  /** The box-wide running-jobs cap, and whether it is reached (a resume would be refused). */
  cap: number;
  full: boolean;
  /** The background budget is holding back background work: why and until when. null: it isn't. Absent on an older box, or when the budget couldn't be read. */
  budget?: FleetBudgetPause | null;
  /** The work items couldn't be read just now, so no counts are drawn (absent: they were read, or this box has none). */
  workItemsUnreadable?: boolean;
  /** Projects overview: every project with something to show (absent on an older box: Projects then lists today's grouped rows). */
  projects?: FleetProject[];
  /** The box can rewrite one project's summary on request (`agentsProjectSummaryRefresh`): the page may offer the refresh icon. Absent on an older box. */
  summaryRefresh?: boolean;
}
/** What a manual summary refresh answers: written (or already being written), or a sentence saying why not. */
export type ProjectSummaryRefreshResult = { ok: true; alreadyWriting?: boolean } | { ok: false; error: string };
/** One "this summary was on screen" report: the project, the version of its text (`writtenAt`) and how it was seen (`refresh`: freshly shown after a manual refresh). */
export interface ProjectSummarySeenReport {
  slug: string;
  writtenAt: number;
  via: "view" | "refresh";
}
/** What the box answers to a seen report batch: how many it kept and how many it ignored (an old version, an unknown project); or a sentence on a refusal. */
export type ProjectSummarySeenResult = { ok: true; recorded: number; ignored: number } | { ok: false; error: string };
/** A question an agent asked in its own conversation (the `question` tool): nothing starts until the user answers it there. */
export interface ChatQuestion {
  id: string;
  slug: string;
  agentName: string;
  sessionId: string;
  question: string;
  /** The option labels of the first question ("(Recommended)" still on the recommended one). */
  options: string[];
  askedAt: number;
}
/** A chat waiting for a permission (a tool the user must allow). Counted with the questions; opens that chat. Absent on an older box. */
export interface ChatPermission {
  id: string;
  sessionId: string;
  /** Registry slug of the project owning the chat's folder; null: none. */
  project: string | null;
  chatTitle: string;
  /** What is asked: opencode's permission name ("bash", "edit", …) and the first thing it names (a command, a file). */
  permission: string;
  target: string;
  /** When the box first saw it pending (opencode doesn't say when it was asked). */
  askedAt: number;
}
/**
 * A tracked item the tracker can't move without the user (or, for `duty-conflict`, a choice that isn't about one item). `reason` is one of
 * user-visible, scope, priority, no-handler, label-repeat, no-next-label, stuck, no-project, duty-conflict; a newer box may send another.
 */
export interface NeedsYouItemWait {
  /** null for a question that isn't about one item (`duty-conflict`). */
  itemId: string | null;
  /** The item's number in its project; null for an item with no project, and for `duty-conflict`. */
  number: number | null;
  /** Registry slug; null: the item has no project yet. */
  project: string | null;
  /** The item's title; for `duty-conflict` the question itself ("Who should sort new items in Ronda?"). */
  title: string;
  reason: string;
  /** The box's or the model's own sentence, shown as given; "" for the reasons the screen words itself. */
  text: string;
  since: number;
  /** The marker or agent the question names (`no-handler`, `label-repeat`: the marker; `no-next-label`: the agent's name). */
  subject?: string;
  /** The agents' names (`duty-conflict`) and which of the two jobs they can both take. */
  agentNames?: string[];
  duty?: "sort" | "chase";
  /** When the item last moved (`stuck`). */
  progressAt?: number;
  /** `reason: "failure"` (capability `failure-recovery-1`): what failed, for one question over one or several tasks. A cause the client doesn't know is drawn as "unknown". */
  failure?: {
    cause: string;
    /** The first 3 of `taskCount`. */
    tasks: { itemId: string | null; number: number | null; title: string; project: string }[];
    taskCount: number;
    /** More than one: a box-wide question, counted 1 in each of them and once in the box. */
    projects: string[];
    /** One per option: what choosing it does. */
    effects: string[];
  };
  /** A failure from before recovery was switched on: it asks without a notification. */
  quiet?: boolean;
  /** The box's own bookkeeping question that Manta had a day to settle and didn't: said as "Manta couldn't settle this on its own". */
  afterManta?: boolean;
  // ---- Answer inline (spec 2026-12-14-needs-you-answer-inline §5). All absent on a box that predates it: the card then only opens the chat. ----
  /** "itm_…" for an item hold; "duty:<project>:<sort|chase>" for `duty-conflict`. */
  waitId?: string;
  /** Seq of the latest `held` event (`duty-conflict`: the note's rowid): the concurrency token every answer/dismiss sends back. */
  holdSeq?: number;
  /** The one sentence asked; "" when the screen words it (the box-worded reasons). */
  question?: string;
  /** The model's options; `no-project`: project names; `duty-conflict`: agent names + "Manta". */
  options?: string[];
  /** Same length as `options` when the value to send differs from the label (a project or agent slug). */
  optionValues?: string[];
  /** One of `options`. */
  recommended?: string;
  /** `no-project` and `duty-conflict`: only one of the options can be sent, no typed answer. */
  choiceOnly?: boolean;
  /** What an answer or a dismissal leads to; the card words it before the press. */
  next?: { kind: ItemWaitRoute; agentName?: string; step?: string; /** `resume` only: "launch" = a task is queued and starts; "round" = the handler that asked has its step done again. Dismissing the first lets the task start, the second sends the item to the sorter. */ how?: "launch" | "round" };
  /** `since`, or the time of the last refresh. */
  surfacedAt?: number;
  /** How often the box re-checked the question and kept it (0..2). */
  refreshes?: number;
  /** The key `needs:context` reads this question's context text with (W5b). Absent on an older box, and where nothing was raised for it. */
  contextKey?: string;
  /** What answering would do (capability `question-act-1`); see `QuestionAct`. */
  act?: QuestionAct;
}
/** Where an inline answer or dismissal goes (the box picks; the card words it). */
export type ItemWaitRoute = "resume" | "manta-step" | "apply" | "sorter";
/** A refusal of an item-wait RPC: a result, not a thrown error. `error` is a sentence to show. */
export type ItemWaitRefusal = { ok: false; code: "STALE" | "NOT_FOUND" | "INVALID" | "UNAVAILABLE" | (string & {}); error: string };
export type ItemWaitResult = { ok: true; route: ItemWaitRoute } | ItemWaitRefusal;
/** One event of an item's history, as `agents:tracker-item` sends it (last 20, oldest first). */
export interface TrackerItemEvent {
  seq: number;
  at: number;
  kind: string;
  who: "you" | "manta" | "agent" | "box";
  agentName?: string;
  step?: string;
  note?: string;
  answer?: string;
  why?: string;
  /** `answered` events: who settled the question. Absent on one answered in a chat (no text was kept) and on an older box (`who` then tells). */
  by?: "you" | "facts" | "recheck" | "sorter" | "manta";
  /** `answered` by the user without an answer: "this question isn't relevant any more". */
  dismissed?: boolean;
}
export interface TrackerItemView {
  id: string;
  number: number | null;
  project: string | null;
  projectName: string;
  title: string;
  why: string;
  state: "open" | "active" | "done" | "dropped";
  steps: Array<{ name: string; round: number; note: string }>;
  question: string | null;
  events: TrackerItemEvent[];
}
export type TrackerItemRead = { ok: true; item: TrackerItemView } | ItemWaitRefusal;
export interface NeedsYou {
  /** Questions the work tracker holds for the user. Absent on an older box. */
  itemWaits?: NeedsYouItemWait[];
  questions: TaskQuestion[];
  /** Open questions asked in an agent's own conversation (absent on an older box). */
  chatQuestions?: ChatQuestion[];
  /** Chats waiting for a permission (absent on an older box). */
  chatPermissions?: ChatPermission[];
  /** Pending, box-wide. `changeProjects` (absent on an older box) names the registry project of the task that proposed each. */
  changes: AgentChange[];
  changeProjects?: Record<string, string | null>;
  reviews: NeedsYouReview[];
  count: number;
}
