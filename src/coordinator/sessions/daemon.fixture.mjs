// Test support for the end-to-end runs: a machine's home as the snapshot makes it, with the real daemon enrolled and running.
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));

/** The scripted model's two shared answers: a shell command, and a question with two options. */
export const shellStep = (command) => ({ kind: "tool", name: "shell", input: { command, description: "x" } });
export const questionStep = { kind: "tool", name: "question", input: { questions: [{ header: "Pick", question: "which one?", options: [{ label: "one", description: "first" }, { label: "two", description: "second" }] }] } };

/** → `{ home, clone, log, serviceFile(), stop() }`; the model is `mockUrl`'s script; `onLog` hears each chunk of output. */
export function startDaemon({ dir, binary, mockUrl, url, code, kind, env = {}, nodeArgs = [], onLog = () => {} }) {
  const home = join(dir, "home");
  const clone = join(home, "project");
  const config = join(home, ".config", "opencode");
  mkdirSync(join(config, "plugins"), { recursive: true });
  cpSync(join(REPO, "docs/opencode-plugins-v2"), join(config, "plugins"), { recursive: true });
  writeFileSync(join(config, "opencode.jsonc"), JSON.stringify({ providers: { anthropic: { settings: { baseURL: `${mockUrl}/v1` } } } }));
  const profile = join(home, ".manta-worker", "default");
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  writeFileSync(join(profile, "enroll.json"), JSON.stringify({ url, code, kind }));
  const daemon = spawn(process.execPath, [...nodeArgs, join(REPO, "src/cli/manta.mjs"), "worker", "run"], {
    env: { PATH: process.env.PATH, LANG: "C.UTF-8", HOME: home, ANTHROPIC_API_KEY: "placeholder", MANTA_OPENCODE_BIN: binary, MANTA_WORKER_CLONE: clone, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const log = [];
  for (const s of [daemon.stdout, daemon.stderr]) s.on("data", (d) => (log.push(String(d)), onLog(d)));
  const serviceFile = () => JSON.parse(readFileSync(join(home, ".local", "state", "opencode", "service.json"), "utf8"));
  return {
    home,
    clone,
    log,
    serviceFile,
    /** The daemon, then the engine it leaves running. */
    async stop() {
      daemon.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 1500));
      try {
        process.kill(-serviceFile().pid, "SIGKILL");
      } catch {
        /* it is gone */
      }
    },
  };
}
