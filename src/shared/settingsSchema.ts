// BET-419 §B / BET-420 — one settings schema, shared by desktop Settings.tsx
// and mobile MobileSettings.tsx. Pure module: NO imports from `react` or
// `electron`. Both surfaces render their simple fields from this schema;
// complex cards (ModelsCard, the merged Accounts list, plugins, skill-
// registries list, launcher flags, pairing, box status) stay as per-section
// custom content rendered alongside the schema-driven fields.

// 7f: the preset options are THE routing presets. They live HERE (in the
// schema module) because the Swift settings-schema drift generator
// (scripts/gen-swift-settings.mjs) transpiles this module to CJS and runs it
// through a `new Function` that can only `require` CJS siblings — a cross-
// `.ts`→`.mjs` import here breaks CI's `typecheck-test` (MODULE_NOT_FOUND).
// Defining PRESETS here keeps the three options declared in exactly one place;
// the no-drift guard (these must equal the router's AGENT_TIER preset keys)
// lives in settingsSchema.test.ts.
export const PRESETS = ["economy", "balanced", "performance"];
//
// BET-420 restructured the six flat tabs into eight sections clustered as
// three ideas:
//
//   General                    ← ungrouped, at the top (about THIS app)
//   ── SETUP ──
//   Box                        ← the thing you paired with
//   Accounts                   ← ways to reach a model (subs + endpoints)
//   Models                     ← which model, cache TTL
//   ── AGENT ──
//   Sessions                   ← per-session behaviour
//   Knowledge                  ← what sessions learn and share (desktop only)
//   Files                      ← agent ↔ laptop file flow
//   Extensions                 ← plugins, skill registries, AI-CLI flags
//   Secrets                    ← credentials agents can use (desktop only)
//   Voice                      ← Groq STT
//
// Four things fall out of this schema (all implemented in BET-419):
//   1. Search (label + help) across every section.
//   2. "Modified" dot on a section containing a non-default value.
//   3. Reset all settings (danger zone, General).
//   4. `htmlFor`/`id` wiring on every field (a11y).

export type SettingControl =
  | "toggle"
  | "text"
  | "password"
  | "path"
  | "segmented"
  | "custom";

export type SettingPlatform = "both" | "desktop" | "mobile";

export type SettingSectionId =
  | "general"
  | "box"
  | "accounts"
  | "models"
  | "background"
  | "sessions"
  | "knowledge"
  | "research"
  | "files"
  | "extensions"
  | "secrets"
  | "voice"
  | "cto";

export type SettingSection = {
  id: SettingSectionId;
  label: string;
  /** Optional cluster divider rendered above this entry in the nav. */
  group?: "SETUP" | "AGENT";
  /** When true this section's panel is not capped at the reading measure —
   *  it renders wide (used by Models, whose chart and endpoint tables need
   *  the space). Every other section stays capped. */
  wide?: boolean;
};

export type SettingEntry = {
  /** Stable id used as the field's DOM id suffix and React key. */
  id: string;
  section: SettingSectionId;
  label: string;
  /** Longer help copy shown under the control. Empty string = none. */
  help: string;
  control: SettingControl;
  /** AppConfig key this entry reads/writes via configUpdate. null for
   *  `custom` entries (rendered by the surface itself). */
  configKey: string | null;
  platform: SettingPlatform;
  /** Default value (the "unmodified" baseline for the Modified dot + Reset). */
  default: unknown;
  /** For `segmented`: the ordered option list. */
  options?: { value: string; label: string }[];
  /** For `password`/credentials: commit on blur, not per keystroke. */
  commitOnBlur?: boolean;
  /** Placeholder for text/path/password. */
  placeholder?: string;
  /** Card heading this entry renders under on desktop. Entries sharing a
   *  group render in one card, in schema order. `custom` entries are drawn
   *  by the surface itself and carry no group. */
  group?: string;
};

// General sits above the clusters because it is about this app, not the box
// or the agent. The `group` markers drive the cluster dividers in the nav.
export const SETTING_SECTIONS: SettingSection[] = [
  { id: "general", label: "General" },
  { id: "box", label: "Box", group: "SETUP" },
  { id: "accounts", label: "Accounts", group: "SETUP" },
  { id: "models", label: "Models", group: "SETUP", wide: true },
  { id: "background", label: "Background work", group: "SETUP" },
  { id: "sessions", label: "Sessions", group: "AGENT" },
  { id: "knowledge", label: "Knowledge", group: "AGENT" },
  // Wide: each source is a row with its description, meta line and a row of controls.
  { id: "research", label: "Research sources", group: "AGENT", wide: true },
  { id: "files", label: "Files", group: "AGENT" },
  { id: "extensions", label: "Extensions", group: "AGENT" },
  // Wide: the grouped tables (name · hint · updated · actions) need the room.
  { id: "secrets", label: "Secrets", group: "AGENT", wide: true },
  { id: "voice", label: "Voice", group: "AGENT" },
  { id: "cto", label: "On-call CTO", group: "AGENT" },
];

// The schema. `custom` entries are placeholders so search/section listing
// stays consistent — the surface renders their real component in place.
export const SETTINGS: SettingEntry[] = [
  // ----- general (about this app) -----
  {
    id: "theme",
    section: "general",
    label: "Theme",
    help: "System follows your OS appearance and re-themes live.",
    control: "segmented",
    configKey: "theme",
    platform: "desktop",
    default: "system",
    group: "Appearance",
    options: [
      { value: "system", label: "System" },
      { value: "light", label: "Light" },
      { value: "dark", label: "Dark" },
    ],
  },

  // Phone-only: the box config is shared by every device, so the phone keeps
  // its own appearance override on-device (configKey null) instead of writing
  // the shared `theme` key and flipping the desktop's theme too.
  {
    id: "themeMobile",
    section: "general",
    label: "Theme",
    help: "System follows your phone's appearance.",
    control: "segmented",
    configKey: null, // device-local, not a server config key
    platform: "mobile",
    default: "system",
    group: "Appearance",
    options: [
      { value: "system", label: "System" },
      { value: "light", label: "Light" },
      { value: "dark", label: "Dark" },
    ],
  },
  {
    id: "hapticsEnabled",
    section: "general",
    label: "Haptics",
    help: "Light taps when you swipe, confirm or delete in the session list, and when a turn finishes.",
    control: "toggle",
    configKey: "hapticsEnabled",
    platform: "mobile",
    default: true,
    group: "Feedback",
  },
  // Phone-only anchors: each is a screen or card the native settings screen
  // draws itself (`custom`), listed here so the section exists on iOS and the
  // surface is found by search.
  {
    id: "updatesMobile",
    section: "general",
    label: "Software updates",
    help: "Check whether Manta Server, opencode or an AI CLI on your box has an update, and install it.",
    control: "custom",
    configKey: null,
    platform: "mobile",
    default: null,
  },
  {
    id: "backupMobile",
    section: "general",
    label: "Restore windows",
    help: "Rebuild your chat window layout — names, order and grouping — if the box's terminal server restarted. Conversations are never affected.",
    control: "custom",
    configKey: null,
    platform: "mobile",
    default: null,
  },

  // ----- box (the paired box) -----
  {
    id: "boxStatusMobile",
    section: "box",
    label: "Server",
    help: "The box this phone is connected to.",
    control: "custom",
    configKey: null,
    platform: "mobile",
    default: null,
  },
  {
    id: "addDeviceMobile",
    section: "box",
    label: "Add a device",
    help: "Show a pairing code so another phone or a computer can connect to this box.",
    control: "custom",
    configKey: null,
    platform: "mobile",
    default: null,
  },
  {
    id: "linkedDevicesMobile",
    section: "box",
    label: "Linked devices",
    help: "Phones and computers that can reach this box. Revoke one you don't recognise.",
    control: "custom",
    configKey: null,
    platform: "mobile",
    default: null,
  },
  {
    id: "restartOpencodeMobile",
    section: "box",
    label: "Restart opencode",
    help: "Restarts the agent engine on your box. Every running agent turn ends.",
    control: "custom",
    configKey: null,
    platform: "mobile",
    default: null,
  },
  {
    id: "removeServerMobile",
    section: "box",
    label: "Remove server",
    help: "Forget this box on this phone and sign this phone out of it.",
    control: "custom",
    configKey: null,
    platform: "mobile",
    default: null,
  },
  {
    id: "opencodePort",
    section: "box",
    label: "opencode port",
    help: "Local port forwarded to the box's opencode serve instance. Defaults to 14096 to avoid colliding with a local opencode on 4096.",
    control: "custom", // rendered inside the Box "Advanced" row (desktop)
    configKey: "opencodePort",
    platform: "desktop",
    default: 14096,
  },

  // ----- accounts (subscriptions + custom endpoints — one list) -----
  {
    id: "accountsList",
    section: "accounts",
    label: "Accounts",
    help: "Sign in with a subscription you already pay for, or add your own OpenAI-compatible endpoint. Both are just a way to reach a model.",
    control: "custom",
    configKey: null,
    platform: "both",
    default: null,
  },

  // ----- models (default/main/sub table + cache TTL) -----
  {
    id: "cacheTtl",
    section: "models",
    label: "Prompt cache TTL",
    help: "How long Anthropic keeps a session's prompt cache warm. 1 hour costs more per cache write but avoids re-paying for the whole conversation after a long break.",
    control: "segmented",
    configKey: "cacheTtl",
    platform: "both",
    default: "5m",
    group: "Requests",
    options: [
      { value: "5m", label: "5 minutes" },
      { value: "1h", label: "1 hour" },
    ],
  },
  {
    id: "alwaysShowUsage",
    section: "models",
    label: "Always show plan usage",
    help: "Show the usage dial even when you are well under your limits.",
    control: "toggle",
    configKey: "alwaysShowUsage",
    platform: "both",
    default: false,
    group: "Plan usage",
  },
  {
    id: "optimizerEnabled",
    section: "models",
    label: "Manta optimized token usage",
    help: "Manta trims, paces and compacts your conversations to make a plan last longer. It never changes a model you picked by hand, and everything it changes is listed in the activity log.",
    control: "toggle",
    configKey: "optimizerEnabled",
    platform: "both",
    default: false,
    group: "Automatic Manta Routing",
  },

  // ----- background work (one budget for everything Manta does on its own) -----
  // One custom anchor: BackgroundWorkCard draws the real controls (level, plan-busy override, API-key cap,
  // status). It exists so settings search lists the section by what is in it.
  {
    id: "backgroundWorkCard",
    section: "background",
    label: "Background work — plans and API-key limit",
    help: "How much of your plan quota and API-key spend shared knowledge and the background CTO may use: the budget, level, quota, spend and daily cap, and whether they keep running when your plan is busy.",
    control: "custom",
    configKey: null,
    platform: "desktop",
    default: null,
  },

  // ----- sessions (per-session behaviour) -----
  {
    id: "autoRenameSessions",
    section: "sessions",
    label: "Auto-rename sessions",
    help: "Every few turns, ask the model for a 1-2 word title and rename the chat window to match the current work. Overwrites the window name, including names you set by hand.",
    control: "toggle",
    configKey: "autoRenameSessions",
    platform: "both",
    default: false,
    group: "Naming",
  },
  {
    id: "agentSuggestions",
    section: "sessions",
    label: "Suggest agents for repeated work",
    help: "When you ask Manta for the same kind of work 3 times, it offers once to make a dedicated agent or a skill for it. At most one offer a day in a chat. Turning this off keeps counting, so turning it back on works on recent requests.",
    control: "toggle",
    configKey: "agentSuggestions",
    platform: "desktop",
    default: true,
    group: "Agents",
  },
  {
    id: "worktreePerSession",
    section: "sessions",
    label: "Create git worktree for new sessions",
    help: "When creating a new chat session in a project that's a git repo, automatically branch a sibling worktree and start the session on its own branch. Has no effect on non-git projects.",
    control: "toggle",
    configKey: "worktreePerSession",
    platform: "both",
    default: false,
    group: "Git worktrees",
  },
  {
    id: "worktreeCleanOnClose",
    section: "sessions",
    label: "Remove worktree when a session is closed",
    help: "Deletes the session's git worktree on close. Prompts before discarding uncommitted changes.",
    control: "toggle",
    configKey: "worktreeCleanOnClose",
    platform: "both",
    default: false,
    group: "Git worktrees",
  },
  {
    id: "chatAutoAllow",
    section: "sessions",
    label: "Auto-allow tool permissions",
    help: "Auto-reply \"always\" to every permission request — equivalent to opencode's --dangerously-skip-permissions. Question tool requests still require an explicit answer.",
    control: "toggle",
    configKey: "chatAutoAllow",
    platform: "mobile",
    default: false,
    group: "Permissions",
  },

  // ----- knowledge (shared knowledge, docs/superpowers/specs/2026-11-16-shared-knowledge.md §4) -----
  // One custom anchor: KnowledgeCard draws the real controls (switch, background budget status,
  // repo rules, sharing, per-project list, recent changes with undo). It exists
  // so settings search lists the section by what is in it.
  {
    id: "knowledgeCard",
    section: "knowledge",
    label: "Shared knowledge",
    help: "Notes Manta keeps from your sessions and shares between them and between projects: the on/off switch, background budget status, repo rules (box only, pull request, direct), sharing (share and read, read only, private), the per-project list, and recent changes you can undo.",
    control: "custom",
    configKey: null,
    platform: "desktop",
    default: null,
  },

  // ----- research sources (research layer, docs/superpowers/specs/2026-11-28-research-layer.md US1) -----
  // One custom anchor: ResearchSourcesCard draws the real page (the one ordered list agents search, with
  // on/off, order, Test, Add / Edit / Remove). It exists so settings search lists the section by what is in it.
  {
    id: "researchSourcesCard",
    section: "research",
    label: "Research sources",
    help: "The sources agents search, in priority order: Bookface and any forum, wiki or internal search you add, plus the built-in web, GitHub, packages, Stack Overflow, Hacker News, Reddit, arXiv and X. Turn each on or off, move it up or down, test it, and see which are private.",
    control: "custom",
    configKey: null,
    platform: "desktop",
    default: null,
  },

  // ----- files (agent ↔ laptop file flow) -----
  {
    id: "allowAgentPush",
    section: "files",
    label: "Auto-save files the AI sends",
    help: "When the AI drops a file in ~/.manta-outbox on the remote, save it to your downloads folder without asking. Off = a toast asks before each file is saved.",
    control: "toggle",
    configKey: "allowAgentPush",
    platform: "desktop",
    default: false,
    group: "Files the agent sends you",
  },
  {
    id: "downloadsDir",
    section: "files",
    label: "Downloads directory",
    help: "Destination for AI-sent files. Absolute path; leave empty for your OS Downloads folder.",
    control: "path",
    configKey: "downloadsDir",
    platform: "desktop",
    default: "",
    group: "Files the agent sends you",
    placeholder: "~/Downloads (default)",
  },
  {
    id: "uploadCleanupHours",
    section: "files",
    label: "Upload cleanup interval",
    help: "How long files you drag into a session stay on the box before the hourly sweep deletes them. 0 disables cleanup (keep everything). Box-server setting — applies to uploads from both desktop and mobile.",
    control: "segmented",
    configKey: "uploadCleanupHours",
    platform: "both",
    default: 24,
    group: "Files you send the agent",
    options: [
      { value: "24", label: "24 hours" },
      { value: "168", label: "7 days" },
      { value: "0", label: "Never (keep)" },
    ],
  },
  {
    id: "voiceNoteTtlHours",
    section: "files",
    label: "Voice note audio retention",
    help: "How long a voice note's audio stays on the box before the sweep deletes the file. The transcript and waveform are always kept. 0 keeps the audio forever. Box-server setting.",
    control: "segmented",
    configKey: "voiceNoteTtlHours",
    platform: "both",
    default: 168,
    group: "Voice note audio retention",
    options: [
      { value: "24", label: "24 hours" },
      { value: "168", label: "7 days" },
      { value: "0", label: "Never (keep)" },
    ],
  },

  // ----- extensions (plugins, skill registries, AI-CLI flags) -----
  {
    id: "pluginsEnabled",
    section: "extensions",
    label: "Run plugins on this machine",
    help: "Lets the AI trigger the plugins below — each is a YAML file on this machine; the AI can also create and edit them when this is on. Takes effect after restarting Manta.",
    control: "toggle",
    configKey: null, // Mac-local (preload bridge), not a server config key
    platform: "desktop",
    default: false,
    group: "Plugins",
  },
  // Phone-only anchors (see the general/box anchors above). The phone can view
  // plugins but never runs them — the Mac does — so there is no toggle here.
  {
    id: "pluginsListMobile",
    section: "extensions",
    label: "Plugins",
    help: "Plugins installed on your Mac. They run there; this phone can only see them.",
    control: "custom",
    configKey: null,
    platform: "mobile",
    default: null,
  },
  {
    id: "forgeMobile",
    section: "extensions",
    label: "GitHub and forge rules",
    help: "The GitHub account your box uses, and rules that start agents from GitHub events.",
    control: "custom",
    configKey: null,
    platform: "mobile",
    default: null,
  },
  {
    id: "skillRegistriesMobile",
    section: "extensions",
    label: "Skill registries",
    help: "Extra skill registry URLs opencode loads on startup.",
    control: "custom",
    configKey: null,
    platform: "mobile",
    default: null,
  },
  {
    id: "referencesMobile",
    section: "extensions",
    label: "References",
    help: "External folders or git repositories you can attach in chat with @alias.",
    control: "custom",
    configKey: null,
    platform: "mobile",
    default: null,
  },
  {
    id: "launcherFlagsMobile",
    section: "extensions",
    label: "CLI launch options",
    help: "Flags used when a session starts an AI CLI such as Claude Code.",
    control: "custom",
    configKey: null,
    platform: "mobile",
    default: null,
  },

  // ----- voice (Groq STT) -----
  {
    id: "groqApiKey",
    section: "voice",
    label: "Groq API key",
    help: "Enables push-to-talk dictation in the chat composer. Leave blank to disable voice.",
    control: "password",
    configKey: "groqApiKey",
    platform: "both",
    default: "",
    commitOnBlur: true,
    group: "Speech to text (Groq)",
    placeholder: "gsk_… (leave blank to disable)",
  },
  {
    id: "voiceTranscriptionModel",
    section: "voice",
    label: "Transcription model",
    help: "",
    control: "text",
    configKey: "voiceTranscriptionModel",
    platform: "both",
    default: "",
    group: "Speech to text (Groq)",
    placeholder: "whisper-large-v3-turbo",
  },

  // ----- secrets (desktop only) -----
  // `custom`: the whole section is one surface (SecretsSettings) — this entry
  // exists so settings search lists it.
  {
    id: "secretsList",
    section: "secrets",
    label: "Secrets",
    help: "Credentials your agents can use without ever seeing them. Add, rename, replace a value, or delete — shared, per project, or per chat.",
    control: "custom",
    configKey: null,
    platform: "desktop",
    default: null,
  },

  // ----- on-call CTO (BET-1166) -----
  // Nested under `cto.*` in AppConfig. The surface renders these through the
  // generic schema-driven fields (configUpdate handles the cto.* prefix).
  // BET-1191: these are desktop-only — iOS has no call surface and nothing on
  // it can use them, so they must not render in the native iOS settings
  // screen. On desktop the whole section is additionally hidden behind the
  // VITE_MANTA_VOICE build flag (see renderer/Settings.tsx `voiceUi`).
  {
    id: "openaiApiKey",
    section: "cto",
    label: "OpenAI API key",
    help: "Enables the on-call CTO voice call window (OpenAI Realtime). Stored on the box; the renderer never sees it.",
    control: "password",
    configKey: "openaiApiKey",
    platform: "desktop",
    default: "",
    commitOnBlur: true,
    group: "Setup",
    placeholder: "sk-… (leave blank to disable the call window)",
  },
  {
    id: "ctoEnabled",
    section: "cto",
    label: "On-call CTO enabled",
    help: "Registers the cto agent and enables the call window. Off by default until the feature ships.",
    control: "toggle",
    configKey: "cto.enabled",
    platform: "desktop",
    default: false,
    group: "Setup",
  },
  {
    id: "ctoModel",
    section: "cto",
    label: "CTO model",
    help: "The model the on-call CTO answers through.",
    control: "text",
    configKey: "cto.model",
    platform: "desktop",
    default: "",
    group: "Setup",
    placeholder: "gpt-realtime-2.1",
  },
  {
    id: "ctoVoice",
    section: "cto",
    label: "CTO voice",
    help: "Voice/narration model id for the call window.",
    control: "text",
    configKey: "cto.voice",
    platform: "desktop",
    default: "",
    group: "Setup",
    placeholder: "alloy",
  },
  {
    id: "ctoAlwaysListening",
    section: "cto",
    label: "Always listening",
    help: "When off, the call window is push-to-barge: the mic opens only while you hold/click to talk.",
    control: "toggle",
    configKey: "cto.alwaysListening",
    platform: "desktop",
    default: false,
    group: "Setup",
  },
];

// ----- pure helpers -----

/** Entries visible on a given platform (both + that platform). */
export function settingsForPlatform(
  entries: SettingEntry[],
  platform: "desktop" | "mobile",
): SettingEntry[] {
  return entries.filter(
    (e) => e.platform === "both" || e.platform === platform,
  );
}

/** Entries in a given section for a given platform. */
export function settingsForSection(
  entries: SettingEntry[],
  section: SettingSectionId,
  platform: "desktop" | "mobile",
): SettingEntry[] {
  return settingsForPlatform(entries, platform).filter(
    (e) => e.section === section,
  );
}

/** Case-insensitive search over label + help. Returns matching entries. */
export function searchSettings(
  entries: SettingEntry[],
  query: string,
  platform: "desktop" | "mobile",
): SettingEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  return settingsForPlatform(entries, platform).filter((e) => {
    const hay = `${e.label}\n${e.help}`.toLowerCase();
    return hay.includes(q);
  });
}

/** True when the entry's current value differs from its default. */
export function isModified(entry: SettingEntry, value: unknown): boolean {
  return value !== entry.default;
}

/** True when any entry in the section (for the platform) is non-default. */
export function sectionIsModified(
  entries: SettingEntry[],
  section: SettingSectionId,
  platform: "desktop" | "mobile",
  values: Record<string, unknown>,
): boolean {
  return settingsForSection(entries, section, platform).some(
    (e) => e.configKey != null && isModified(e, values[e.configKey] ?? e.default),
  );
}

/** Build the "reset all" payload: every schema entry with a configKey set
 *  back to its default. Entries with configKey null (Mac-local / localStorage)
 *  are handled by the surface, not here. */
export function resetAllPayload(
  entries: SettingEntry[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const e of entries) {
    if (e.configKey == null) continue;
    out[e.configKey] = e.default;
  }
  return out;
}

/** Stable DOM id for a field (used by htmlFor / id wiring). */
export function fieldId(entry: SettingEntry): string {
  return `setting-${entry.id}`;
}

// ----- opencode references (BET-1023) -----
//
// Settings → Extensions → References lets a user declare opencode "references"
// (@alias for an external directory or git repo). These helpers are the
// renderer-side rules for that list: validate the alias against opencode's
// constraint and classify the combined "path-or-repository" field so the
// server can write an unambiguous { path } / { repository } value.

const INVALID_ALIAS_CHARS = /[\/\s` ,]/;

/** Validate an opencode reference alias. Returns a user-facing error message
 *  or null when the alias is acceptable. opencode forbids `/`, whitespace,
 *  backticks and commas in aliases (they'd break @-mention parsing). */
export function validateReferenceAlias(alias: string): string | null {
  const a = alias.trim();
  if (!a) return "Alias is required.";
  if (INVALID_ALIAS_CHARS.test(a)) {
    return "Alias can't contain spaces, slashes, backticks, or commas.";
  }
  return null;
}

/** Classify the combined "path-or-repository" field into a path
 *  (local directory) or a repository (git URL / host-path). Mirror of
 *  opencode's shorthand decoding: a value that clearly looks like a local
 *  path (leading /, ./ , ../, ~/) is a path; git URL / scp-style / bare
 *  `owner/repo` forms are repositories; everything else defaults to path. */
export function classifyReferenceTarget(target: string): "path" | "repository" {
  const t = target.trim();
  if (!t) return "path";
  if (t.startsWith("/") || t.startsWith("./") || t.startsWith("../") || t.startsWith("~/")) {
    return "path";
  }
  if (t.includes("://") || t.startsWith("git@") || t.endsWith(".git") || /^[^/\s]+:[^\s]+$/.test(t)) {
    return "repository";
  }
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(t)) {
    return "repository"; // GitHub owner/repo shorthand
  }
  return "path";
}

