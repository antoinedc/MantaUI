// harness.mjs — a sandboxed stack of TODAY's server for recording the contract.
//
//   mock Anthropic (scripts/opencode-v2/mock-anthropic.mjs)   <- the model; never a real provider
//        ^
//   opencode V2 (pinned binary, own port, own password)        <- sandbox HOME/XDG, its DB under the sandbox
//        ^
//   manta-server (src/server/index.mjs, own port)              <- sandbox HOME + MANTA_STATE_HOME, own tmux socket
//
// SAFETY (acceptance 4). Everything lives under ONE throwaway root: HOME, XDG_*, MANTA_STATE_HOME,
// TMUX_TMPDIR (a private tmux socket), the projects, the uploads. The server and opencode run with an
// environment built from scratch. A preload (lib/preload.mjs) refuses to start the server if
// `os.homedir()` or `stateHome()` resolve outside the root, and points the opencode client at the
// sandbox opencode instead of 127.0.0.1:4096. Nothing here ever contacts :8787 or :4096.
// `assertRealStateUntouched` additionally fingerprints the real `~/.manta` before and after.

import { spawn } from "node:child_process";
import { createWriteStream, cpSync, existsSync, mkdirSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { ensureBinary } from "../../../scripts/opencode-v2/fetch-binary.mjs";
import { startMockAnthropic } from "../../../scripts/opencode-v2/mock-anthropic.mjs";
import { buildFixtureState } from "../fixture/build.mjs";
import { contractDecide } from "./model.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO = join(HERE, "..", "..", "..");
const FORBIDDEN_PORTS = new Set([4096, 8787]);

export async function freePort() {
  for (let i = 0; i < 20; i++) {
    const port = await new Promise((resolve, reject) => {
      const srv = createServer();
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const { port } = srv.address();
        srv.close(() => resolve(port));
      });
    });
    if (!FORBIDDEN_PORTS.has(port)) return port;
  }
  throw new Error("could not find a free port");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A fingerprint of the REAL box's identity and user-data stores (`~/.manta/<file>`: size + mtime; null when the dir is absent).
 * The suite must never change these (identity, secrets, webhook URLs: the stores whose loss locks every client out); a live box
 * legitimately rewrites its other files while the suite runs, so only these are compared. On a throwaway VM there is no real `~/.manta` and the fingerprint is null on both sides.
 */
export function realStateFingerprint() {
  const dir = join(homedir(), ".manta");
  if (!existsSync(dir)) return null;
  return ["auth.json", "secrets.json", "webhooks.json"]
    .map((n) => {
      try {
        const st = statSync(join(dir, n));
        return `${n}:${st.size}:${Math.floor(st.mtimeMs)}`;
      } catch {
        return `${n}:absent`;
      }
    })
    .join("\n");
}

async function waitFor(fn, what, timeoutMs, child) {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) throw new Error(`${what}: process exited early (code ${child.exitCode})`);
    try {
      const r = await fn();
      if (r) return r;
    } catch (e) {
      last = String(e?.message ?? e);
    }
    await sleep(250);
  }
  throw new Error(`${what} not ready after ${timeoutMs}ms (${last})`);
}

function spawnLogged(cmd, args, { cwd, env, logPath }) {
  const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  const log = createWriteStream(logPath);
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  child.once("exit", () => log.end());
  return child;
}

function killGroup(child) {
  if (!child || child.exitCode !== null) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    /* gone */
  }
}

/**
 * Boot the stack on the seeded fixture state. Returns handles; `stop()` tears everything down (own PIDs only).
 * @param {{ log?: (m:string)=>void, keepRoot?: boolean, model?: object }} [opts]
 */
export async function startStack({ log = () => {}, keepRoot = false } = {}) {
  const realBefore = realStateFingerprint();
  const root = realpathSync(await mkdtemp(join(tmpdir(), "manta-contract-")));
  const home = join(root, "home");
  const xdg = { config: join(home, ".config"), data: join(home, ".local", "share"), cache: join(home, ".cache"), state: join(home, ".local", "state") };
  for (const d of [home, ...Object.values(xdg), join(root, "tmux"), join(root, "bin"), join(root, "logs")]) mkdirSync(d, { recursive: true });
  const fixture = await buildFixtureState({ root, home });

  // The model: scripted, never a real provider.
  const mock = await startMockAnthropic({ decideFn: contractDecide, log: (m) => process.env.CONTRACT_VERBOSE && log(m) });

  // opencode V2 in the sandbox. Its DB is where the server's own reader looks (HOME/.local/share/opencode).
  const binary = await ensureBinary({ log });
  mkdirSync(join(xdg.config, "opencode", "plugins"), { recursive: true });
  // Every model slot is the mock; the hosted free models opencode ships with are switched off so no turn can leave the sandbox.
  writeFileSync(
    join(xdg.config, "opencode", "opencode.jsonc"),
    JSON.stringify(
      {
        model: "anthropic/claude-haiku-4-5",
        small_model: "anthropic/claude-haiku-4-5",
        command: { contract: { template: "Reply with exactly: contract command ran $ARGUMENTS", description: "the contract suite's own command" } },
        disabled_providers: ["opencode"],
        // a file write asks first, so a permission request can be raised on demand (cases/chat-extras.mjs)
        permission: { edit: "ask" },
        provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } },
      },
      null,
      2,
    ),
  );
  // The Manta tools, as installed on a box: the V2 plugin (tool → plugin → /api/* on the server under test).
  cpSync(join(REPO, "docs", "opencode-plugins-v2", "manta"), join(xdg.config, "opencode", "plugins", "manta"), { recursive: true });
  const ocPassword = randomBytes(24).toString("base64url");
  const baseEnv = {
    PATH: [join(root, "bin"), process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"].join(":"),
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    SHELL: "/bin/bash",
    HOME: home,
    XDG_CONFIG_HOME: xdg.config,
    XDG_DATA_HOME: xdg.data,
    XDG_CACHE_HOME: xdg.cache,
    XDG_STATE_HOME: xdg.state,
    TMUX_TMPDIR: join(root, "tmux"),
    GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const ocPort = await freePort();
  const ocUrl = `http://127.0.0.1:${ocPort}`;
  const oc = spawnLogged(binary, ["serve", "--hostname", "127.0.0.1", "--port", String(ocPort)], {
    cwd: join(home, "projects", "alpha"),
    env: {
      ...baseEnv,
      OPENCODE_PASSWORD: ocPassword,
      OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      ANTHROPIC_API_KEY: "mock",
      MANTA_SERVER_URL: baseUrl,
      MANTA_BOX_TOKEN: fixture.boxToken,
      MANTA_CODEMODE_TRIAL: "0", // the trial hides tools from half of the chats, picked by session id: a coin toss per recording
    },
    logPath: join(root, "logs", "opencode.log"),
  });
  const auth = `Basic ${Buffer.from(`opencode:${ocPassword}`).toString("base64")}`;

  let server;
  const stop = async () => {
    killGroup(server);
    killGroup(oc);
    // the private tmux server, by its own socket (never the default one)
    await new Promise((r) => {
      const p = spawn("tmux", ["kill-server"], { env: baseEnv, stdio: "ignore" });
      p.once("exit", r);
      p.once("error", r);
    });
    try {
      writeFileSync(
        join(root, "logs", "mock-requests.json"),
        JSON.stringify(mock.requests.slice(-120).map((r) => ({ decision: r.decision, lastUser: JSON.stringify(r.body?.messages?.at(-1))?.slice(0, 300), tools: (r.body?.tools ?? []).length })), null, 1),
      );
    } catch {
      /* diagnostics only */
    }
    try {
      const withTools = mock.requests.findLast((r) => (r.body?.tools ?? []).some((t) => t.name === "subagent"));
      writeFileSync(join(root, "logs", "tool-schemas.json"), JSON.stringify((withTools?.body?.tools ?? []).filter((t) => ["subagent", "write", "skill"].includes(t.name)), null, 1));
    } catch {
      /* diagnostics only */
    }
    await mock.close?.();
    await sleep(300);
    for (const c of [server, oc]) {
      if (c && c.exitCode === null) {
        try {
          process.kill(-c.pid, "SIGKILL");
        } catch {
          /* gone */
        }
      }
    }
    if (!keepRoot) await rm(root, { recursive: true, force: true });
  };

  try {
    await waitFor(async () => (await fetch(`${ocUrl}/api/plugin`, { headers: { authorization: auth } })).ok, "opencode", 60_000, oc);
    server = spawnLogged(
      process.execPath,
      ["--import", join(HERE, "preload.mjs"), join(REPO, "src", "server", "index.mjs")],
      {
        cwd: REPO,
        env: {
          ...baseEnv,
          MANTA_STATE_HOME: home,
          MANTA_CONTRACT_ROOT: root,
          MANTA_CONTRACT_OPENCODE_URL: ocUrl,
          MANTA_OPENCODE_PASSWORD: ocPassword,
          MANTA_MOBILE_PORT: String(port),
          MANTA_MOBILE_HOST: "127.0.0.1",
          MANTA_GATEWAY_BASE: "http://127.0.0.1:9", // refuses at once: the box never registers with the real gateway
        },
        logPath: join(root, "logs", "server.log"),
      },
    );
    await waitFor(
      async () => {
        const r = await fetch(`${baseUrl}/api/version`, { headers: { authorization: `Bearer ${fixture.boxToken}` } });
        return r.ok;
      },
      "manta-server",
      90_000,
      server,
    );
  } catch (e) {
    let tail = "";
    for (const f of ["server.log", "opencode.log"]) {
      try {
        tail += `\n--- ${f} (tail) ---\n${(await readFile(join(root, "logs", f), "utf8")).split("\n").slice(-40).join("\n")}`;
      } catch {
        /* no log */
      }
    }
    e.message += tail;
    await stop();
    throw e;
  }

  return {
    root,
    home,
    baseUrl,
    token: fixture.boxToken,
    boxId: fixture.boxId,
    fixture,
    mock,
    ocUrl,
    ocAuth: auth,
    logs: join(root, "logs"),
    stop,
    assertRealStateUntouched() {
      const after = realStateFingerprint();
      if (after !== realBefore) throw new Error("the REAL ~/.manta changed while the contract suite ran");
    },
  };
}
