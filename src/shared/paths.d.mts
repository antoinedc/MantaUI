// Hand-written type declarations for paths.mjs. Implementation is plain JS
// so both the renderer tsconfig and the main tsconfig import it without
// crossing the process boundary. Keep in sync with src/shared/paths.mjs.

export const STATE_DIRNAME: string;
export const UPLOAD_DIRNAME: string;
export const OUTBOX_DIRNAME: string;
export const SECRETS_DIRNAME: string;
export const VOICE_DIRNAME: string;
export const AGENT_REPOS_DIRNAME: string;
export const SERVER_ONLY_DIRNAME: string;

// Base directory the state dirs hang off: `$MANTA_STATE_HOME` when set to a
// non-blank value, else `os.homedir()`. The override is a TEST-ISOLATION seam
// (the runners point it at a throwaway dir so an un-injected test can't write
// the live box's stores) — production never sets it.
export function stateHome(): string;

// `<stateHome>/.manta/<...parts>` — the box's own state files (auth, secrets,
// schedules, webhooks, cap jobs, …). No args → the `.manta` dir itself.
export function statePath(...parts: string[]): string;

// The roots that sit NEXT to `.manta` rather than inside it.
export function uploadRoot(): string;
export function outboxRoot(): string;
export function secretsRoot(): string;
// Voice-note audio root (BET-834) — a SEPARATE tree from ~/.manta-uploads/ so
// the hourly upload cleanup never sweeps voice audio; voice notes have their
// own 7-day TTL sweep in src/server/voiceNotes.mjs.
export function voiceRoot(): string;
// Home of what only manta-server may read (Manta's GitHub sign-in): a top-level folder NEXT TO `.manta`, never inside it, because the
// agent-command isolation grants the state folder whole. Created owner-only (0700) by its writer.
export function serverOnlyRoot(): string;

// Manta's own bare copies of the projects' repositories — outside ~/.manta/, read-only for agents (#112).
export function agentReposRoot(): string;

// macOS-only PATH prefix used by `patchPath`. Single source of truth for
// the desktop plugin runner (src/main/capExecutor.ts) and the box server's
// Claude credential refresh (src/server/opencode.mjs).
export const DARWIN_PATH_PREFIX: readonly string[];

// Leading `~` → os.homedir(); `~/foo` → `<homedir>/foo`. Other strings pass
// through unchanged. Pure: passes through anything that isn't a non-empty
// string starting with `~`.
export function expandTilde(p: string): string;
export function expandTilde(p: null): null;
export function expandTilde(p: undefined): undefined;
export function expandTilde(p: number): number;
export function expandTilde(p: unknown): unknown;

// Throws unless `p` is an absolute path. Use at any boundary where a
// caller-supplied path is about to be handed to a spawned process (spawned
// processes do no tilde expansion, so a `~`-carrying or relative path must
// fail loudly here). Returns `p` on success.
export function assertAbsolutePath(p: unknown, label: string): string;

// Returns a copy of `baseEnv` with the macOS Homebrew PATH prefix
// prepended. On every non-darwin platform the env is returned
// byte-identical (no new `PATH` key written when one was missing).
export function patchPath(
  baseEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv;
