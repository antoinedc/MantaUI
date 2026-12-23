#!/usr/bin/env node
// render-worker-unit.mjs — render the worker's service definition from a CAPTURED environment
// (v3 plan §13.3, "agent environment parity").
//
//   render({ captured, platform, mantaHome, nodeBin, authDir? }) → unit text
//   writeDropIns(captured.dropIns, { unitDir }) → names written
//
// The worker starts agents with exactly the environment today's opencode service gives them:
// same PATH (including ~/.local/bin), same variables, same private-/tmp setting, same memory
// limits, same drop-ins. Those come ONLY from `captured` (shape: captured-env.schema.json); this
// file carries no default variable list, and injects no variable of its own. The capture itself
// (reading the live service and its drop-ins) is the migration pre-flight's (U12).
//
// Values can be secrets (OPENCODE_PASSWORD is one): nothing here prints or throws a value —
// errors name variables and fields only, and the CLI reports counts and names.
//
// CLI (used by scripts/install.sh --with-worker):
//   node render-worker-unit.mjs --platform linux|darwin --manta-home D --node-bin P --unit-out FILE
//        (--captured FILE | --fresh-path PATH) [--auth-dir D]
//   --fresh-path is the fresh-install case: no service to copy, so the environment is the
//   installing user's own PATH and nothing else.

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv from "ajv";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..");
const SCHEMA = JSON.parse(readFileSync(join(HERE, "captured-env.schema.json"), "utf8"));
const TEMPLATES = {
  linux: join(REPO, "scripts", "systemd", "manta-worker.service"),
  darwin: join(REPO, "scripts", "launchd", "com.mantaui.worker.plist"),
};
const DROP_IN_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*\.conf$/;
export const WORKER_UNIT_NAME = "manta-worker.service";

const validateSchema = new Ajv({ allErrors: true }).compile(SCHEMA);

/** Throws an Error that names the offending fields, never their values. */
export function validateCaptured(captured) {
  if (!validateSchema(captured)) {
    const where = validateSchema.errors
      .map((e) => `${e.instancePath || "(root)"} ${e.message}`)
      .join("; ");
    throw new Error(`captured environment is invalid: ${where}`);
  }
}

/** The captured environment of a fresh install: the installing user's PATH, nothing else. */
export function freshCaptured({ path }) {
  const captured = {
    schemaVersion: 1,
    source: { kind: "login" },
    path,
    environment: {},
    privateTmp: false,
    limits: {},
    dropIns: [],
  };
  validateCaptured(captured);
  return captured;
}

function xml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// systemd Environment="NAME=value": inside double quotes only \ and " are special, and % starts a specifier.
function systemdEnvLine(name, value) {
  const v = `${name}=${value}`.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
  return `Environment="${v}"`;
}

// A path goes into ExecStart/WorkingDirectory unquoted; refuse what systemd would split or expand.
function assertPlainPath(label, p) {
  if (typeof p !== "string" || !p.startsWith("/")) throw new Error(`${label} must be an absolute path`);
  if (/[\s"'%$\\]/.test(p)) throw new Error(`${label} contains a character the unit cannot carry unquoted`);
}

function fill(template, values) {
  let out = template;
  for (const [key, value] of Object.entries(values)) out = out.split(`@@${key}@@`).join(value);
  const left = out.match(/@@[A-Z_]+@@/);
  if (left) throw new Error(`unit template has an unfilled placeholder ${left[0]}`);
  return out;
}

/**
 * @param {object} args
 * @param {object} args.captured  see captured-env.schema.json
 * @param {"linux"|"darwin"} args.platform
 * @param {string} args.mantaHome absolute path of the release on the box
 * @param {string} args.nodeBin   absolute path of the Node that runs it
 * @param {string} [args.authDir] darwin only: where worker.log goes
 * @param {string} [args.home]    the installing user's HOME (default: os.homedir())
 * @param {string} [args.template] override the template text (tests)
 */
export function render({ captured, platform, mantaHome, nodeBin, authDir, home = homedir(), template }) {
  validateCaptured(captured);
  if (platform !== "linux" && platform !== "darwin") throw new Error(`unsupported platform ${JSON.stringify(platform)}`);
  if (captured.home !== undefined && captured.home !== home) {
    throw new Error("captured HOME differs from the installing user's HOME: the worker must run as the same user with the same HOME");
  }
  assertPlainPath("mantaHome", mantaHome);
  assertPlainPath("nodeBin", nodeBin);
  const text = template ?? readFileSync(TEMPLATES[platform], "utf8");
  const vars = [["PATH", captured.path], ...Object.entries(captured.environment)];

  if (platform === "linux") {
    const resources = [`PrivateTmp=${captured.privateTmp ? "yes" : "no"}`];
    for (const key of ["MemoryHigh", "MemoryMax", "MemorySwapMax"]) {
      if (captured.limits[key] !== undefined) resources.push(`${key}=${captured.limits[key]}`);
    }
    return fill(text, {
      MANTA_HOME: mantaHome,
      NODE_BIN: nodeBin,
      CAPTURED_ENVIRONMENT: vars.map(([n, v]) => systemdEnvLine(n, v)).join("\n"),
      CAPTURED_RESOURCES: resources.join("\n"),
    });
  }

  // launchd has no private /tmp, no memory limits and no drop-ins: refuse rather than drop them silently.
  if (captured.privateTmp) throw new Error("captured PrivateTmp cannot be honoured by launchd");
  if (Object.keys(captured.limits).length > 0) throw new Error("captured memory limits cannot be honoured by launchd");
  if (captured.dropIns.length > 0) throw new Error("captured drop-ins cannot be honoured by launchd");
  assertPlainPath("authDir", authDir);
  return fill(text, {
    MANTA_HOME: xml(mantaHome),
    NODE_BIN: xml(nodeBin),
    AUTH_DIR: xml(authDir),
    CAPTURED_ENVIRONMENT: vars
      .map(([n, v]) => `    <key>${n}</key>\n    <string>${xml(v)}</string>`)
      .join("\n"),
  });
}

/**
 * Write the captured drop-ins to <unitDir>/manta-worker.service.d/ (0600; they may hold variables).
 * Existing files of the same name are replaced. Returns the file names written.
 */
export function writeDropIns(dropIns, { unitDir = join(homedir(), ".config", "systemd", "user") } = {}) {
  const dir = join(unitDir, `${WORKER_UNIT_NAME}.d`);
  const names = [];
  for (const d of dropIns) {
    if (typeof d?.name !== "string" || !DROP_IN_NAME.test(d.name) || typeof d.content !== "string") {
      throw new Error("drop-in has an invalid name or content");
    }
    if (names.length === 0) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const target = join(dir, d.name);
    const tmp = `${target}.tmp`;
    writeFileSync(tmp, d.content, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, target);
    names.push(d.name);
  }
  return names;
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    if (!k?.startsWith("--") || argv[i + 1] === undefined) throw new Error(`bad argument ${JSON.stringify(k)}`);
    out[k.slice(2)] = argv[i + 1];
  }
  return out;
}

function cli(argv) {
  const a = parseArgs(argv);
  for (const req of ["platform", "manta-home", "node-bin", "unit-out"]) {
    if (!a[req]) throw new Error(`missing --${req}`);
  }
  if (Boolean(a.captured) === Boolean(a["fresh-path"])) throw new Error("pass exactly one of --captured, --fresh-path");
  const captured = a.captured ? JSON.parse(readFileSync(a.captured, "utf8")) : freshCaptured({ path: a["fresh-path"] });
  const unit = render({
    captured,
    platform: a.platform,
    mantaHome: a["manta-home"],
    nodeBin: a["node-bin"],
    authDir: a["auth-dir"],
  });
  mkdirSync(dirname(a["unit-out"]), { recursive: true });
  writeFileSync(a["unit-out"], unit, { mode: 0o600 });
  chmodSync(a["unit-out"], 0o600);
  const dropIns = a.platform === "linux" ? writeDropIns(captured.dropIns, { unitDir: dirname(a["unit-out"]) }) : [];
  process.stdout.write(
    `worker unit written (${Object.keys(captured.environment).length + 1} variables, ${dropIns.length} drop-ins)\n`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    cli(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`render-worker-unit: ${e.message}\n`);
    process.exitCode = 1;
  }
}
