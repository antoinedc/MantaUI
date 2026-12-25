#!/usr/bin/env node
// manta — the one entry point of a Manta release (v3 plan, U13).
//
//   manta coordinator            start the coordinator (Wave 0: exactly today's server,
//                                i.e. what `node src/server/index.mjs` starts)
//   manta worker <sub> [...]     the worker daemon; `run`, `status`, … are handed to
//                                src/worker/index.mjs (U6) when this release has it
//   manta migrate [...]          the migration (U12), handed to src/migrate/index.mjs
//   manta history "<SQL>"        read-only query over past conversations, archived ones included
//   manta --version              version, commit, protocol major
//   manta <role> --version       the same, for a role
//
// Role modules export `main(argv)` (argv = everything after the role name) and may return
// an exit code. A role this release does not carry exits 3 with a one-line message, so a
// supervisor can tell "not built in" (exit 3, never restarted by the shipped worker unit)
// from a crash.
//
// Runs under the release's vendored Node (bin/manta picks it), and under any Node 24 in a
// checkout. No dependencies of its own: the coordinator's imports are loaded only when the
// coordinator is asked for.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const EXIT_USAGE = 2;
export const EXIT_NOT_BUILT_IN = 3;

const ROLES = ["coordinator", "worker", "migrate"];
const HISTORY = "history"; // not a role: a one-off read of past conversations (src/server/historyCli.mjs)
const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const USAGE = `usage: manta <command>
  manta coordinator             run the coordinator (the box server)
  manta worker <run|status|…>   run or inspect the worker daemon
  manta migrate [...]           migrate this install to the coordinator/worker layout
  manta history "<SQL>"         read-only query over past conversations
  manta --version               print the version and protocol major
  manta <command> --version     the same, for one command
`;

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** Version, commit and protocol major of the release at `root`. Never throws. */
export async function describeBuild(root = DEFAULT_ROOT) {
  const pkg = readJson(join(root, "package.json"));
  const release = readJson(join(root, "RELEASE.json"));
  const version = typeof pkg?.version === "string" && pkg.version ? pkg.version : "0.0.0";
  const sha = typeof release?.git_sha === "string" && release.git_sha ? release.git_sha.slice(0, 7) : null;
  let protocol = "none";
  const constants = join(root, "src", "shared", "workerProtocol", "constants.mjs");
  if (existsSync(constants)) {
    const mod = await import(pathToFileURL(constants).href);
    if (Number.isInteger(mod.PROTOCOL)) protocol = String(mod.PROTOCOL);
  }
  return { version, sha, protocol };
}

async function printVersion(io, root, role) {
  const { version, sha, protocol } = await describeBuild(root);
  io.stdout(`manta ${version}${sha ? ` (${sha})` : ""}\n`);
  if (role) io.stdout(`role: ${role}\n`);
  io.stdout(`protocol: ${protocol}\n`);
  return 0;
}

// Hand the command line to a role module, or say plainly that this release has none.
async function runRole(io, root, role, rest, rel, label) {
  const file = join(root, rel);
  if (!existsSync(file)) {
    io.stderr(`manta ${role}: ${label} not built in this release\n`);
    return EXIT_NOT_BUILT_IN;
  }
  const mod = await import(pathToFileURL(file).href);
  if (typeof mod.main !== "function") {
    io.stderr(`manta ${role}: ${rel} does not export main(argv)\n`);
    return 1;
  }
  const code = await mod.main(rest);
  return Number.isInteger(code) ? code : 0;
}

/**
 * @param {string[]} argv arguments after `node manta.mjs`
 * @param {{ root?: string, stdout?: (s: string) => void, stderr?: (s: string) => void }} [opts]
 * @returns {Promise<number | "running">} an exit code, or "running" when the coordinator was
 *   started and now owns the process (it exits on its own signal handling, as `node src/server/index.mjs` does)
 */
export async function main(argv, opts = {}) {
  const root = opts.root ?? DEFAULT_ROOT;
  const io = {
    stdout: opts.stdout ?? ((s) => process.stdout.write(s)),
    stderr: opts.stderr ?? ((s) => process.stderr.write(s)),
  };
  const [cmd, ...rest] = argv;

  if (cmd === "--version" || cmd === "-v" || cmd === "version") return printVersion(io, root, null);
  if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    io.stdout(USAGE);
    return 0;
  }
  if (cmd === HISTORY) return runRole(io, root, HISTORY, rest, join("src", "server", "historyCli.mjs"), "history");
  if (!ROLES.includes(cmd)) {
    io.stderr(cmd ? `manta: unknown command '${cmd}'\n${USAGE}` : USAGE);
    return EXIT_USAGE;
  }
  if (rest[0] === "--version" || rest[0] === "-v") return printVersion(io, root, cmd);

  if (cmd === "coordinator") {
    if (rest.length > 0) {
      io.stderr(`manta coordinator: takes no arguments (got '${rest[0]}')\n`);
      return EXIT_USAGE;
    }
    // Importing the server module starts it, exactly like `node src/server/index.mjs`.
    await import(pathToFileURL(join(root, "src", "server", "index.mjs")).href);
    return "running";
  }
  if (cmd === "worker") {
    if (rest.length === 0) {
      io.stderr("manta worker: missing subcommand (run | status | --version)\n");
      return EXIT_USAGE;
    }
    return runRole(io, root, "worker", rest, join("src", "worker", "index.mjs"), "worker");
  }
  return runRole(io, root, "migrate", rest, join("src", "migrate", "index.mjs"), "migrate");
}

// Run only as the entry point (bin/manta, or `node src/cli/manta.mjs`), never when imported by a test.
const invoked = process.argv[1] ? realpathSync(process.argv[1]) : "";
if (invoked === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(
    (code) => {
      if (code !== "running") process.exitCode = code;
    },
    (e) => {
      process.stderr.write(`manta: ${e?.stack ?? e}\n`);
      process.exitCode = 1;
    },
  );
}
