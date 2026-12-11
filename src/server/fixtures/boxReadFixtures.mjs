// fixtures/boxReadFixtures.mjs — the deterministic fake box the box_read golden tests run against, and the call list.
//
// Pure test infrastructure: no production imports, no network, no state. `fakeBoxDeps()` is what the server's real engines
// would answer (tmux projects, opencode sessions/messages/models, usage snapshots, stopped store, message search, config,
// git); every context_* service just echoes the arguments it was forwarded. The golden file
// (boxReadGolden.json) was recorded from the read gateway box_read replaced, with exactly these deps and calls.
// The three get_config calls that target a secret key directly were added with the fix that scrubs the config
// before the path is resolved (the replaced gateway returned the raw scalar); their golden answer is `value: null`.

export const FIXED_NOW = 1_700_000_100_000;

export function fakeBoxDeps() {
  const projects = [
    {
      tmuxSession: "manta", defaultCwd: "/work/manta", attached: false, mantaOwned: true,
      windows: [
        { index: 0, name: "shell", active: true, paneCurrentPath: "/work/manta", opencodeSessionId: null, worktreePath: null, owner: "user" },
        { index: 1, name: "chat", active: false, paneCurrentPath: "/work/manta", opencodeSessionId: "ses_a", worktreePath: null, owner: "user" },
      ],
    },
    {
      tmuxSession: "ethernal", defaultCwd: "/work/ethernal", attached: true, mantaOwned: true,
      windows: [
        { index: 2, name: "worker", active: false, paneCurrentPath: "/work/ethernal", opencodeSessionId: "ses_job", worktreePath: "/work/ethernal", owner: "job" },
      ],
    },
    { tmuxSession: "Manta", defaultCwd: "/work/manta-two", attached: false, mantaOwned: false, windows: [] },
    { tmuxSession: "idle", defaultCwd: "/work/idle", attached: false, mantaOwned: false, windows: [] },
  ];
  const sessions = [
    { id: "ses_a", title: "Fix the export crash", directory: "/work/manta", time: { created: 1000, updated: 2000 }, tokens: { input: 1200, output: 300 }, cost: 0.25, info: { providerID: "anthropic", modelID: "claude-sonnet-4" } },
    { id: "ses_job", title: "Worker run", directory: "/work/ethernal", time: { created: 1500, updated: 2500 }, tokens: { input: 10, output: 5 }, cost: 0.01, info: { providerID: "anthropic", modelID: "claude-opus-4" } },
    { id: "ses_bare", title: "A bare session", directory: "/work/other", time: { created: 3000, updated: 3000 }, tokens: { input: 0, output: 0 }, cost: 0, info: { providerID: "anthropic", modelID: "claude-opus-4" } },
  ];
  const messages = {
    ses_a: [
      { info: { role: "user" }, time: 1100, tokens: null, parts: [{ type: "text", text: "export crashes on large files" }] },
      { info: { role: "assistant" }, time: 1200, tokens: { input: 500, output: 80 }, parts: [{ type: "text", text: "x".repeat(600) }, { type: "tool", tool: "bash" }] },
      { info: { role: "assistant" }, time: 1900, tokens: { input: 900, output: 120 }, parts: [] },
    ],
    ses_job: [],
  };
  const git = {
    "/work/manta": { status: " M src/a.mjs\n?? notes.md\n", branch: "main", log: "abc1234 fix the thing\ndef5678 add the other\n" },
    "/work/ethernal": { status: "", branch: "feat/x", log: "0123456 first\n" },
  };
  return {
    now: () => FIXED_NOW,
    listProjects: async () => projects,
    listSessions: async (dir) => (dir ? sessions.filter((s) => s.directory === dir) : sessions),
    listMessages: async (sid, { limit } = {}) => {
      if (!(sid in messages)) throw new Error("session not found");
      return limit ? messages[sid].slice(-limit) : messages[sid];
    },
    listModels: async () => [
      { providerID: "anthropic", id: "claude-sonnet-4", name: "Claude Sonnet 4", limit: { context: 200000 } },
      { providerID: "anthropic", id: "claude-opus-4", limit: { context: 1000000 } },
    ],
    getSessionAgent: async (sid) => (sid === "ses_a" ? "plan" : "build"),
    listSnapshots: () => [{ provider: "claude", usedPct: 12, resetsAt: 1_700_000_999_000 }],
    usableModels: async ({ candidates } = {}) => {
      const rows = [
        { model: "anthropic/claude-sonnet-4", usable: true, reason: null, resetsAt: null },
        { model: "anthropic/claude-opus-4", usable: false, reason: "plan-exhausted", resetsAt: 1_700_000_999_000 },
      ];
      return candidates ? rows.filter((r) => candidates.includes(r.model)) : rows;
    },
    listStopped: async () => ({ records: [{ sessionID: "ses_job", at: 1_700_000_000_000 }], lastLooked: 1_700_000_050_000 }),
    searchMessages: async ({ query, sessionIds }) => ({ supported: true, hits: sessionIds.map((sessionId) => ({ sessionId, snippet: `…${query}…` })) }),
    configGet: async () => ({
      defaultModel: { providerID: "anthropic", modelID: "claude-sonnet-4" },
      cacheTtl: "5m",
      groqApiKey: "SECRET-GROQ",
      boxToken: "SECRET-BOX",
      nested: { token: "SECRET-NESTED", keep: 1, list: [{ apiKey: "SECRET-LIST", ok: true }] },
      projects: [],
    }),
    gitStatus: async (cwd) => {
      if (!(cwd in git)) throw new Error("not a git repository");
      return git[cwd].status;
    },
    gitBranch: async (cwd) => git[cwd]?.branch ?? null,
    gitLog: async (cwd, { n = 10 } = {}) => {
      if (!(cwd in git)) throw new Error("not a git repository");
      return git[cwd].log.split("\n").filter(Boolean).slice(0, n).join("\n");
    },
    // The passive context services echo what they were forwarded: the verbs are thin registrars over them.
    contextProjects: async (args) => ({ status: "ok", service: "projects", args }),
    contextSearch: async (args) => ({ status: "ok", service: "search", args }),
    contextAround: async (args) => ({ status: "ok", service: "around", args }),
    observeOpencodeProjectId: async () => null,
  };
}

// Every kept read verb (D6), with the argument shapes the tool is used with — happy paths, bounds, and the failures it answers.
export const GOLDEN_CALLS = [
  { tool: "list_sessions", args: {} },
  { tool: "read_transcript", args: { sessionID: "ses_a" } },
  { tool: "read_transcript", args: { sessionID: "ses_a", maxMessages: 2 } },
  { tool: "read_transcript", args: { sessionID: "ses_job" } },
  { tool: "read_transcript", args: { sessionID: "ses_missing" } },
  { tool: "read_transcript", args: {} },
  { tool: "search_messages", args: { query: "export" } },
  { tool: "search_messages", args: { query: "   " } },
  { tool: "git_status", args: { cwd: "/work/manta" } },
  { tool: "git_status", args: { cwd: "/work/ethernal" } },
  { tool: "git_status", args: { cwd: "/nowhere" } },
  { tool: "git_status", args: {} },
  { tool: "git_status", args: {}, ctx: { cwd: "/work/ethernal" } },
  { tool: "git_branch", args: { cwd: "/work/manta" } },
  { tool: "git_branch", args: {} },
  { tool: "git_log", args: { cwd: "/work/manta" } },
  { tool: "git_log", args: { cwd: "/work/manta", n: 1 } },
  { tool: "git_log", args: { cwd: "/work/manta", n: 999 } },
  { tool: "git_log", args: { cwd: "/nowhere" } },
  { tool: "list_models", args: {} },
  { tool: "get_usage", args: {} },
  { tool: "usable_models", args: {} },
  { tool: "usable_models", args: { candidates: ["anthropic/claude-sonnet-4"] } },
  { tool: "context_projects", args: { directory: "/work/manta", limit: 5 } },
  { tool: "context_projects", args: {} },
  { tool: "context_search", args: { query: "pnpm", projectId: "p1", limit: 3, cursor: "c" } },
  { tool: "context_around", args: { sessionId: "ses_a", messageId: "m1", before: 2, after: 4 } },
  { tool: "usage_stopped", args: {} },
  { tool: "session_usage", args: { sessionID: "ses_a" } },
  { tool: "session_usage", args: { sessionID: "ses_nope" } },
  { tool: "session_usage", args: {} },
  { tool: "context_state", args: { sessionID: "ses_a" } },
  { tool: "context_state", args: { sessionID: "ses_nope" } },
  { tool: "context_state", args: {} },
  { tool: "session_plan_mode", args: { sessionID: "ses_a" } },
  { tool: "session_plan_mode", args: { sessionID: "ses_job" } },
  { tool: "session_plan_mode", args: {} },
  { tool: "get_config", args: {} },
  { tool: "get_config", args: { path: "defaultModel" } },
  { tool: "get_config", args: { path: "nested" } },
  { tool: "get_config", args: { path: "missing.key" } },
  { tool: "get_config", args: { path: "groqApiKey" } },
  { tool: "get_config", args: { path: "nested.token" } },
  { tool: "get_config", args: { path: "nested.list.0.apiKey" } },
  { tool: "projects_list", args: {} },
  { tool: "projects_list", args: { query: "man" } },
  { tool: "projects_list", args: { includeArchived: false } },
  { tool: "projects_inspect", args: { project: "manta" } },
  { tool: "projects_inspect", args: { project: "Manta" } },
  { tool: "projects_inspect", args: { project: "ethernal" } },
  { tool: "projects_inspect", args: { project: "ETHERNAL" } },
  { tool: "projects_inspect", args: { project: "nope" } },
  { tool: "projects_inspect", args: {} },
  { tool: "sessions_list", args: {} },
  { tool: "sessions_list", args: { project: "manta" } },
  { tool: "sessions_list", args: { limit: 1 } },
  { tool: "sessions_list", args: { includeArchived: false } },
  { tool: "sessions_list", args: { project: "ETHERNAL" } },
  { tool: "sessions_list", args: { project: "nope" } },
  { tool: "sessions_inspect", args: { session: "ses_a" } },
  { tool: "sessions_inspect", args: { session: "ses_job" } },
  { tool: "sessions_inspect", args: { session: "ses_bare" } },
  { tool: "sessions_inspect", args: { session: "ses_missing" } },
  { tool: "sessions_inspect", args: {} },
  { tool: "sessions_usage", args: { session: "ses_a" } },
  { tool: "sessions_usage", args: { session: "ses_bare" } },
  { tool: "sessions_usage", args: { session: "ses_missing" } },
];

export const D6_VERBS = [
  "context_search", "context_around", "context_projects", "context_state", "read_transcript", "search_messages",
  "list_sessions", "sessions_list", "sessions_inspect", "sessions_usage", "projects_list", "projects_inspect",
  "session_usage", "get_usage", "usable_models", "usage_stopped", "list_models", "get_config",
  "git_status", "git_branch", "git_log", "session_plan_mode", "background_items", "describe_tools",
];
