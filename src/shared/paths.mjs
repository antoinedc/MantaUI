// paths.mjs — single source of truth for on-disk state directory names AND
// the `~` → `$HOME` expansion used by every caller that takes a user-supplied
// path.
//
// Directory names: every on-box state directory used to be a raw dot-prefixed
// string literal scattered across 20+ files (box server, relay, install
// scripts). That made a rename brittle — a blind find/replace WILL miss one.
// Route every usage through these constants instead of hardcoding the literal.
//
// Layout: everything nests under one top-level dir (~/.manta/) except the
// three call sites that historically had their own top-level dir; those keep
// separate names for now to minimize churn, but still route through here.

import { existsSync, readlinkSync, realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";

export const STATE_DIRNAME = ".manta";
export const UPLOAD_DIRNAME = ".manta-uploads";
export const OUTBOX_DIRNAME = ".manta-outbox";
export const SECRETS_DIRNAME = ".manta-secrets";
export const VOICE_DIRNAME = ".manta-voice";
export const AGENT_REPOS_DIRNAME = ".manta-agent-repos";
export const SERVER_ONLY_DIRNAME = ".manta-server";

// ---------------------------------------------------------------------------
// Where the state directories live — and how to redirect them
// ---------------------------------------------------------------------------
//
// Every state dir hangs off ONE base, resolved through `stateHome()`. In
// production that base is `os.homedir()` and nothing sets the override, so the
// layout is byte-identical to the old `join(homedir(), STATE_DIRNAME, …)`.
//
// WHY THE OVERRIDE EXISTS. The box's live state (box credentials, secrets,
// schedules, webhooks, tmux ownership, cap jobs) used to be reachable ONLY at
// `$HOME/.manta`, computed at import time, with no way to point it elsewhere.
// The test suite runs as the same user on the same machine as a live box — and
// on this project the CI runner IS the dev box — so the only thing separating a
// unit test from the production store was every test remembering to inject its
// own I/O. That discipline failed exactly once and cost the box its identity:
// an auth test called revoke() with the default writers, which unlinked
// ~/.manta/auth.json and minted a fresh box_id/box_token on every `npm test`
// (see the auth.test.mjs `engine()` helper). auth.json was simply the file that
// got hit first — a forgotten injection in the secrets, schedule or webhook
// tests would have deleted real user data the same way.
//
// So the test runners set MANTA_STATE_HOME to a throwaway directory (see
// scripts/testSandbox.mjs, wired through package.json + vitest.config.ts). A
// test that forgets to inject now writes into the sandbox instead of the live
// box, which turns a silent production-data loss into a no-op.
//
// This is NOT a general "configurable state dir" feature: production must keep
// resolving to $HOME so a stray env var can't silently orphan a box's identity.
// Treat it as a test-isolation seam.
//
// THE WALL (#168). The sandbox is an env var only the npm scripts set, so a bare
// `node --test src/server/x.test.mjs` used to resolve every store to the live
// `~/.manta` and wrote fixture ids into the real internal-sessions and
// model-prefs stores. A test process with no sandbox therefore REFUSES to resolve
// the state folder. A test is recognised by the env var node's test runner sets in
// every test-file process, or by a `.test.mjs` / `.test.js` entry file; the box
// server has neither.
function isTestProcess() {
  if (process.env.NODE_TEST_CONTEXT) return true;
  const entry = process.argv[1];
  return typeof entry === "string" && /\.test\.(mjs|js)$/.test(entry);
}

export function stateHome() {
  const override = process.env.MANTA_STATE_HOME;
  if (typeof override === "string" && override.trim() !== "") return override;
  if (isTestProcess()) {
    throw new Error(
      "A test is about to use the live box's state folder (~/.manta): MANTA_STATE_HOME is not set. " +
        "Run a server test file with `npm run test:file -- <file>` " +
        "(= node --import ./scripts/testSandbox.mjs --test <file>), or the suite with `npm test` / `npm run test:server`; never a bare `node --test`.",
    );
  }
  return homedir();
}

// Once the launcher is installed (secretsMove.mjs), Manta's code reaches a moved file by its real place, not through the link
// left in the home. Ask at each use, not at import: the launcher is installed during start-up.
export function movedHome(home = stateHome()) {
  const hidden = hiddenRoot(home);
  return existsSync(join(hidden, "bin", "manta-lock")) ? hidden : home;
}

const MOVED_STATE_FILES = new Set(["secrets.json", "auth.json", "opencode-password", "devices.json"]);

// `<stateHome>/.manta/<...parts>` — the box's own state files.
export function statePath(...parts) {
  const base = parts.length === 1 && MOVED_STATE_FILES.has(parts[0]) ? movedHome() : stateHome();
  return join(base, STATE_DIRNAME, ...parts);
}

// The three dirs that historically sat next to `.manta` rather than inside it.
export function uploadRoot() {
  return join(stateHome(), UPLOAD_DIRNAME);
}

export function outboxRoot() {
  return join(stateHome(), OUTBOX_DIRNAME);
}

export function secretsRoot() {
  return join(movedHome(), SECRETS_DIRNAME);
}

/** A stored path under the home's secrets folder, by its real place. */
export function movedPath(path) {
  const named = join(stateHome(), SECRETS_DIRNAME);
  return typeof path === "string" && path.startsWith(`${named}${sep}`) ? `${secretsRoot()}${path.slice(named.length)}` : path;
}

/** The path of a secret file to give an agent: the one in the home while it still leads there (scripts and task rules name it). */
export function handedPath(path) {
  const real = secretsRoot();
  const named = join(stateHome(), SECRETS_DIRNAME);
  if (real === named || !path.startsWith(`${real}${sep}`)) return path;
  const there = `${named}${path.slice(real.length)}`;
  try {
    return realpathSync(there) === realpathSync(path) ? there : path;
  } catch {
    return path;
  }
}

// Voice-note audio root (BET-834). Deliberately a SEPARATE top-level dir from
// ~/.manta-uploads/: the upload tree is swept hourly by the upload cleanup
// (uploadCleanupHours), which would delete voice audio an hour after
// recording. Voice notes have their own 7-day TTL sweep (voiceNoteTtlHours).
export function voiceRoot() {
  return join(stateHome(), VOICE_DIRNAME);
}

// Manta's own bare copies of the projects' repositories (agent publish / fetch, Ship push; #73 FR-015, #112 FR-112-1).
// Deliberately OUTSIDE `~/.manta/`: agent commands may write the state folder (layer 1) or can't see it at all (layer 2),
// but the copies must be readable by agents (`git fetch <copy>`) and never writable by them, because Manta runs its
// credentialed fetch and push inside them. Only Manta's server writes here; both isolation layers grant it read-only.
export function agentReposRoot() {
  return join(stateHome(), AGENT_REPOS_DIRNAME);
}

// The home of anything ONLY manta-server may read (today: Manta's GitHub sign-in, `forge-signin.json`, #119). A SEPARATE top-level folder, not
// a folder inside ~/.manta: the agent-command isolation (spec 2026-12-17, FR-002 / FR-002a) grants the whole state folder to the
// opencode service, and a Landlock grant can't take one file back out of a folder it granted, so a credential that must stay out of an
// agent's reach can't sit in `~/.manta`. Layer 1 never grants this folder, and no tool, listing or RPC of Manta's reads it. The owner-only
// (0700) mode is the writer's job (src/server/forge/signIn.mjs). The next server-only credential goes here too, not into the state folder.
export function serverOnlyRoot() {
  return join(movedHome(), SERVER_ONLY_DIRNAME);
}

// The folder beside the home (same disk, and its parent is not the user's) that Manta's secret files live in, each leaving a
// link at its old path. The one place that names it.
export function hiddenRoot(home = stateHome(), user = userInfo().username) {
  return join(dirname(home), `.manta-${user}`);
}

// The file a write to `path` must replace: the end of its chain of links, which need not exist yet. A temp-file-then-rename
// onto a link would replace the link with a regular file.
export function throughLink(path) {
  let at = path;
  for (let hop = 0; hop < 16; hop += 1) {
    try {
      at = resolve(dirname(at), readlinkSync(at));
    } catch (e) {
      // EINVAL: not a link. ENOENT, ENOTDIR: nothing there to follow (the write itself says why it fails).
      if (e?.code === "EINVAL" || e?.code === "ENOENT" || e?.code === "ENOTDIR") return at;
      throw e;
    }
  }
  throw new Error(`too many links at ${path}`);
}

// Leading `~` → os.homedir(); `~/foo` → `<homedir>/foo`. Other strings pass
// through unchanged. Single source of truth — three copies of this used to
// live in tmux.mjs, opencode.mjs and pluginManifest.mjs.
//
// Uses `path.join` (not string concat) so the result uses the platform's
// native separator — byte-identical to the old behaviour on POSIX, and
// correctly avoids `C:\Users\x/foo` mixed separators on Windows.
export function expandTilde(p) {
  if (typeof p !== "string" || !p) return p;
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  if (p.startsWith("~\\")) return join(homedir(), p.slice(2));
  return p;
}

// Throws unless `p` is an absolute path. Use at any boundary where a
// caller-supplied path is about to be handed to a spawned process: a spawned
// process performs NO tilde expansion (that is a shell feature), so a path
// still carrying `~` — including the `~user/...` form that expandTilde does not
// handle — must fail loudly here rather than be created relative to the
// process's cwd.
export function assertAbsolutePath(p, label) {
  if (typeof p !== "string" || !isAbsolute(p)) {
    throw new Error(`${label} must be an absolute path (got ${JSON.stringify(p)})`);
  }
  return p;
}

// macOS-only PATH prefix. GUI-launched Electron apps don't inherit the
// user's shell PATH on macOS, so Homebrew binaries (npm/npx/pod) are
// invisible to spawn() — prepend them so the spawn succeeds. On every
// other platform we leave PATH alone: Windows uses `;` as the separator
// (so a POSIX prefix corrupts PATH), and on Linux the prefix paths
// usually don't exist anyway.
//
// Single source of truth — used by the desktop plugin runner
// (`src/main/capExecutor.ts`) and the box server's Claude credential
// refresh (`src/server/opencode.mjs`); both processes spawn the same set
// of macOS-only tools.
export const DARWIN_PATH_PREFIX = ["/opt/homebrew/bin", "/usr/local/bin"];

/**
 * Returns a copy of `baseEnv` with the platform's PATH prefix applied.
 *
 * On macOS the prefix is `[/opt/homebrew/bin, /usr/local/bin]`, joined
 * with `path.delimiter` and prepended to the existing PATH — GUI-launched
 * Electron apps and the box server's `systemd --user` service both don't
 * inherit the login shell's PATH, so Homebrew binaries are invisible to
 * spawn() without this. On every other platform the function leaves PATH
 * byte-identical: Windows uses `;` as the separator so a POSIX prefix
 * would corrupt PATH for every child, and even on Linux the prefix paths
 * usually don't exist. The case matters on Windows too — Node usually
 * surfaces the variable as `Path`, and writing a `PATH` key next to an
 * existing `Path` key produces an env with both, which one the child sees
 * is undefined.
 */
export function patchPath(baseEnv, platform) {
  if (platform !== "darwin") {
    // No PATH write at all off macOS — see comment above.
    return { ...baseEnv };
  }
  const existing = baseEnv.PATH ?? process.env.PATH ?? "";
  return {
    ...baseEnv,
    PATH: [...DARWIN_PATH_PREFIX, existing].join(delimiter),
  };
}
