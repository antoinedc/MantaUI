// upgradeV2Service.mjs — controls the box's opencode SERVICE for the V1 → V2
// upgrade (slice C3): switch which binary it runs (V1 kept for rollback / the
// pinned V2), set or drop the env it needs (OPENCODE_PASSWORD, OPENCODE_DB), and
// stop / restart it — on all three supervisors the installer knows
// (systemd --user unit, launchd LaunchAgent, nohup fallback).
//
// WHY THIS LIVES IN THE SERVER and not only in install.sh: an installed box runs
// the self-update.sh it ALREADY had (the "two-hop" gap), so the first update to
// this release performs the payload swap with the OLD script and the NEW server
// code is what has to finish the job. The upgrade flow needs to flip the unit
// between V1 and V2 at specific moments (V2 must never auto-migrate a raw V1
// database before the disk preflight has run), so the definition edits are done
// here, in place, exactly like release.sh's ensure_opencode_cli_version does for
// the Claude Code version claim.
//
// Pure text transforms (patchUnitText) + an injected-I/O controller
// (createOpencodeService). Nothing here touches the live box unless the real
// `exec` / fs are passed in — tests inject fakes.

import { execFile } from "node:child_process";
import { chmod, readdir, readFile, readlink, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { hiddenRoot, statePath } from "../shared/paths.mjs";

export const OPENCODE_UNIT = "opencode-serve.service";
export const OPENCODE_PLIST_LABEL = "com.mantaui.opencode";
export const OPENCODE_PORT = 4096;

/** `~/.opencode/bin` (the pinned V2 binary + the preserved V1 binary live here). */
export function opencodeBinDir(home = homedir()) {
  return join(home, ".opencode", "bin");
}
export function opencodeBinPath(variant, home = homedir()) {
  return join(opencodeBinDir(home), variant === "v1" ? "opencode-v1" : "opencode");
}

/** `~/.manta/opencode-password` — K1's single source for the fixed password. */
export function passwordFilePath() {
  return statePath("opencode-password");
}

/**
 * K1's password reader — LAZY on purpose. The password file may be created AFTER this process
 * started (the first boot of a release creates it in the very routine that starts the upgrade),
 * so nothing may snapshot "no password" for the life of the process: every call reads the file,
 * an empty/missing file is an error (never cached as ""), and `MANTA_OPENCODE_PASSWORD` wins
 * (tests). Exported so every part of manta-server that talks to OpenCode shares ONE reader
 * (slice C1's `opencodeAuthHeader()` should call this instead of caching at import time).
 */
export async function readOpencodePassword({ env = process.env, file = passwordFilePath(), read = (p) => readFile(p, "utf8") } = {}) {
  const fromEnv = typeof env.MANTA_OPENCODE_PASSWORD === "string" ? env.MANTA_OPENCODE_PASSWORD.trim() : "";
  if (fromEnv) return fromEnv;
  let text = "";
  try {
    text = (await read(file)).trim();
  } catch (e) {
    throw new Error(`OpenCode password file is not readable (${file}): ${e?.code ?? e?.message ?? e}`);
  }
  if (!text) throw new Error(`OpenCode password file is empty (${file})`);
  return text;
}

// ------------------------------------------------- the RUNNING process (reclaim, K7)
//
// Read-only. The reclaim action must know which database the opencode that is running RIGHT NOW
// has open — not what the unit file or plist says (editable without a restart; launchd can run a
// stale loaded copy). These two helpers answer "which PID?" and "which files does it hold open?".

/**
 * PID of the running opencode, or null when it can't be determined (not running, or the nohup
 * fallback, which has no reliable PID). Throws only when the supervisor tool itself fails; the
 * caller treats a throw exactly like null.
 */
export async function readOpencodeMainPid({ supervisor, exec = defaultExec } = {}) {
  if (supervisor === "systemd") {
    const r = await exec("systemctl", ["--user", "show", "opencode-serve", "-p", "MainPID"]);
    const m = /^MainPID=(\d+)\s*$/m.exec(String(r.stdout ?? ""));
    const pid = m ? Number(m[1]) : 0;
    return pid > 1 ? pid : null;
  }
  if (supervisor === "launchd") {
    const r = await exec("launchctl", ["list", OPENCODE_PLIST_LABEL]);
    const m = /"PID"\s*=\s*(\d+);/.exec(String(r.stdout ?? ""));
    const pid = m ? Number(m[1]) : 0;
    return pid > 1 ? pid : null;
  }
  return null;
}

/** `lsof -Fn` output → the absolute paths on its `n` lines. */
export function parseLsofNames(stdout) {
  const out = [];
  for (const line of String(stdout ?? "").split("\n")) {
    if (line.startsWith("n/")) out.push(line.slice(1));
  }
  return out;
}

/**
 * The files `pid` holds open, as `[{ path, dev?, ino? }]`. Linux reads `/proc/<pid>/fd` (identity
 * comes from stat-ing the fd link itself, so a file whose name was unlinked while open still has an
 * identity); macOS runs `lsof -Fn -p <pid>` (names only — the caller stats them). Any failure
 * throws; the caller treats that as "can't confirm".
 */
export async function readOpenFiles(pid, { platform = process.platform, exec = defaultExec, fsOps = null } = {}) {
  if (!Number.isInteger(pid) || pid <= 1) throw new Error("no usable pid");
  if (platform === "linux") {
    const ops = fsOps ?? {
      readdir: (p) => readdir(p),
      readlink: (p) => readlink(p),
      stat: (p) => stat(p, { bigint: true }),
    };
    const dir = `/proc/${pid}/fd`;
    const out = [];
    for (const fd of await ops.readdir(dir)) {
      const link = join(dir, fd);
      let target;
      try {
        target = await ops.readlink(link);
      } catch {
        continue; // the fd closed between readdir and readlink
      }
      if (!target.startsWith("/")) continue; // socket:[…], anon_inode:…, pipe:[…]
      let st = null;
      try {
        st = await ops.stat(link);
      } catch {
        /* closed meanwhile, or not statable: the caller falls back to the path */
      }
      out.push(st ? { path: target, dev: String(st.dev), ino: String(st.ino) } : { path: target });
    }
    return out;
  }
  if (platform === "darwin") {
    const r = await exec("lsof", ["-Fn", "-p", String(pid)]);
    return parseLsofNames(r.stdout).map((path) => ({ path }));
  }
  throw new Error(`reading open files is not supported on ${platform}`);
}

// ---------------------------------------------------------------- systemd text

const ENV_LINE = (key) => new RegExp(`^Environment=(?:"${key}=.*"|${key}=.*)$`);

/** First token of `ExecStart=`, i.e. the opencode binary the unit runs. */
export function unitExecBin(text) {
  const m = /^ExecStart=(\S+)/m.exec(String(text ?? ""));
  return m ? m[1] : null;
}

/** Value of `Environment=KEY=…` (unquoted form install.sh writes), or null. */
export function unitEnvValue(text, key) {
  for (const line of String(text ?? "").split("\n")) {
    if (ENV_LINE(key).test(line)) return line.replace(/^Environment="?/, "").replace(/"$/, "").slice(key.length + 1);
  }
  return null;
}

/**
 * Patch a systemd unit's text: set the binary and add / replace / drop
 * `Environment=` lines inside [Service]. Idempotent; text without a [Service]
 * section is returned unchanged (nothing safe to anchor on).
 *   env[KEY] = string → set;  env[KEY] = null → remove the line.
 */
export function patchUnitText(text, { bin, env = {} } = {}) {
  let out = String(text ?? "");
  if (!/^\[Service\]$/m.test(out)) return out;
  if (bin) out = out.replace(/^ExecStart=\S+/m, `ExecStart=${bin}`);
  for (const [key, value] of Object.entries(env)) {
    const lines = out.split("\n");
    const idx = lines.findIndex((l) => ENV_LINE(key).test(l));
    if (value === null || value === undefined || value === "") {
      if (idx >= 0) lines.splice(idx, 1);
    } else {
      // systemd splits an unquoted Environment= on whitespace — quote when it matters.
      const line = /\s/.test(value) ? `Environment="${key}=${value}"` : `Environment=${key}=${value}`;
      if (idx >= 0) lines[idx] = line;
      else lines.splice(lines.findIndex((l) => l === "[Service]") + 1, 0, line);
    }
    out = lines.join("\n");
  }
  return out;
}

/**
 * Make sure the unit says `NoNewPrivileges=yes` in [Service] (#84). With it, the opencode service
 * blocks direct `sudo` by agents. Agents may still gain root through other services. A line the
 * operator already wrote (`NoNewPrivileges=` with any value) is theirs and stays byte for byte; text
 * without a [Service] section is returned unchanged.
 * Mirrors ensure_no_new_privs_text in scripts/lib/release.sh.
 */
export function ensureNoNewPrivileges(text) {
  const out = String(text ?? "");
  if (/^NoNewPrivileges=/m.test(out) || !/^\[Service\]$/m.test(out)) return out;
  const lines = out.split("\n");
  lines.splice(lines.findIndex((l) => l === "[Service]") + 1, 0, "NoNewPrivileges=yes");
  return lines.join("\n");
}

/**
 * Make sure the unit says `OOMPolicy=continue` in [Service]: when the kernel kills one command for
 * lack of memory, OpenCode and the other tasks go on. A line already there (`OOMPolicy=` with any
 * value) stays as it is; text without a [Service] section is returned unchanged.
 * Mirrors ensure_oom_policy_text in scripts/lib/release.sh.
 */
export function ensureOomPolicy(text) {
  const out = String(text ?? "");
  if (/^OOMPolicy=/m.test(out) || !/^\[Service\]$/m.test(out)) return out;
  const lines = out.split("\n");
  lines.splice(lines.findIndex((l) => l === "[Service]") + 1, 0, "OOMPolicy=continue");
  return lines.join("\n");
}

// The password's line in the unit is in the home, and `systemctl show` prints it. With the hidden folder there, it goes in a
// file inside it and the unit only names that file.
const PASSWORD_ENV_NAME = "opencode.env";
const ENV_FILE_LINE = /^EnvironmentFile=.*\/opencode\.env\n/gm;

/** The unit naming `file` for the password instead of holding it; `file` null: naming no file at all. */
export function usePasswordFile(text, file) {
  const bare = String(text ?? "").replace(ENV_FILE_LINE, "");
  if (!file || !/^\[Service\]$/m.test(bare)) return bare;
  return patchUnitText(bare, { env: { OPENCODE_PASSWORD: null } }).replace(/^\[Service\]$/m, `[Service]\nEnvironmentFile=${file}`);
}

// -------------------------------------------------------------------- the rest

/** Which supervisor runs opencode on this box. */
export function detectSupervisor({ platform = process.platform, unitExists = false, plistExists = false } = {}) {
  if (platform === "darwin") return plistExists ? "launchd" : "nohup";
  return unitExists ? "systemd" : "nohup";
}

/** The env a given variant of the service must carry. `null` = must be absent. */
export function serviceEnvFor(variant, { password, db }) {
  if (variant === "v1") {
    // V1 must not see the V2 password (it would start demanding it) nor a V2 db.
    return { OPENCODE_PASSWORD: null, OPENCODE_DB: null };
  }
  return { OPENCODE_PASSWORD: password, OPENCODE_DB: db || null };
}

const defaultExec = (cmd, args, opts = {}) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 60_000, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr;
        reject(err);
      } else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });

/**
 * @param {object} [deps]  all injectable; defaults are the real thing.
 */
export function createOpencodeService({
  platform = process.platform,
  home = homedir(),
  uid = typeof process.getuid === "function" ? process.getuid() : 0,
  exec = defaultExec,
  read = (p) => readFile(p, "utf8"),
  write = (p, t, mode) => writeFile(p, t, { mode }),
  exists = (p) => existsSync(p),
  list = (p) => readdir(p, { withFileTypes: true }),
  remove = (p) => rm(p, { force: true }),
  readPassword = () => readOpencodePassword({ env: {} }),
  ensurePassword = async () => (await import("./upgradeV2Prepare.mjs")).ensurePasswordFile(), // it imports this module
  spawnDetached = null, // nohup mode: (bin, args, env) => void
  killNohup = null, // nohup mode: () => Promise<void>
  port = OPENCODE_PORT, // overridable ONLY so a rehearsal/test can never bind (or kill) the real :4096
  log = () => {},
} = {}) {
  const unitPath = join(home, ".config", "systemd", "user", OPENCODE_UNIT);
  const plistPath = join(home, "Library", "LaunchAgents", `${OPENCODE_PLIST_LABEL}.plist`);
  const supervisor = detectSupervisor({ platform, unitExists: exists(unitPath), plistExists: exists(plistPath) });
  const plistBuddy = "/usr/libexec/PlistBuddy";
  const pb = (cmd) => exec(plistBuddy, ["-c", cmd, plistPath]);
  const hidden = hiddenRoot(home);
  const passwordEnvFile = () => (exists(hidden) ? join(hidden, PASSWORD_ENV_NAME) : null);

  /**
   * Writes the environment file, then returns the unit that names it. Only the server start creates that file (`create`, once the
   * lock step succeeded): without it, or without the hidden folder, the unit keeps the password itself.
   */
  async function keepPasswordOut(unit, password, { create = false } = {}) {
    const file = passwordEnvFile();
    if (!file || !password || !(create || exists(file))) return usePasswordFile(unit, null);
    await write(file, `OPENCODE_PASSWORD=${password}\n`, 0o600);
    return usePasswordFile(unit, file);
  }

  /** Copies of the unit that someone kept beside it still hold the password. */
  async function dropUnitCopies() {
    const dir = join(home, ".config", "systemd", "user");
    for (const entry of await list(dir)) {
      const { name } = entry;
      // the unit's override folder shares the prefix: only regular files are copies
      if (!entry.isFile() || name === OPENCODE_UNIT || !name.startsWith(OPENCODE_UNIT)) continue;
      const file = join(dir, name);
      if (/OPENCODE_PASSWORD=/.test(await read(file))) await remove(file);
    }
  }

  async function configureSystemd(variant, { db }) {
    const password = variant === "v2" ? await readPassword() : null;
    const current = await read(unitPath);
    // NoNewPrivileges and OOMPolicy ride on configure() because this is the code that runs from the NEW payload
    // on the first update (the box's old self-update.sh knows nothing about it), and `changed`
    // below is what makes prepare report that opencode must be restarted.
    const patched = await keepPasswordOut(
      ensureOomPolicy(
        ensureNoNewPrivileges(
          patchUnitText(current, {
            bin: opencodeBinPath(variant, home),
            env: { ...serviceEnvFor(variant, { password, db }), OPENCODE_DISABLE_AUTOUPDATE: variant === "v2" ? "true" : null },
          }),
        ),
      ),
      password,
    );
    const changed = patched !== current;
    if (changed) {
      // 0600: the unit carries OPENCODE_PASSWORD.
      await write(unitPath, patched, 0o600);
      await chmod(unitPath, 0o600).catch(() => {});
      await exec("systemctl", ["--user", "daemon-reload"]);
    }
    return changed;
  }

  async function configureLaunchd(variant, { db }) {
    const password = variant === "v2" ? await readPassword() : null;
    let changed = false;
    const get = async (k) => (await pb(`Print ${k}`).then((r) => String(r.stdout ?? "").trim(), () => null));
    const bin = opencodeBinPath(variant, home);
    if ((await get(":ProgramArguments:0")) !== bin) {
      await pb(`Set :ProgramArguments:0 ${bin}`);
      changed = true;
    }
    const env = { ...serviceEnvFor(variant, { password, db }), OPENCODE_DISABLE_AUTOUPDATE: variant === "v2" ? "true" : null };
    for (const [key, value] of Object.entries(env)) {
      const k = `:EnvironmentVariables:${key}`;
      const have = await get(k);
      if (value === null || value === undefined || value === "") {
        if (have !== null && have !== "") {
          await pb(`Delete ${k}`).catch(() => {}); // absent already is fine
          changed = true;
        }
      } else if (have !== value) {
        if (!(await pb(`Set ${k} ${value}`).then(() => true, () => false))) await pb(`Add ${k} string ${value}`);
        changed = true;
      }
    }
    await chmod(plistPath, 0o600).catch(() => {});
    return changed;
  }

  // Narrow env access for callers that must change ONE variable (e.g. TZ) without touching the
  // binary or the V1/V2 env configure() owns.
  function assertSettableEnv(env) {
    for (const [key, value] of Object.entries(env ?? {})) {
      // patchUnitText reads null/"" as "delete the line"; a caller asking to SET must never get that.
      if (typeof value !== "string" || value === "") throw new Error(`setEnv ${key}: a non-empty string value is required`);
      if (/[\r\n\0]/.test(value)) throw new Error(`setEnv ${key}: value must be a single line`);
    }
  }

  async function setEnvSystemd(env) {
    const current = await read(unitPath);
    const patched = patchUnitText(current, { env });
    for (const [key, value] of Object.entries(env)) {
      // No [Service] section leaves the text untouched; that is a failure here, not "already set".
      if (unitEnvValue(patched, key) !== value) throw new Error(`setEnv ${key}: could not write it into ${unitPath}`);
    }
    if (patched === current) return false;
    // 0600: the unit carries OPENCODE_PASSWORD.
    await write(unitPath, patched, 0o600);
    await chmod(unitPath, 0o600).catch(() => {});
    await exec("systemctl", ["--user", "daemon-reload"]);
    return true;
  }

  async function setEnvLaunchd(env) {
    const get = async (k) => (await pb(`Print ${k}`).then((r) => String(r.stdout ?? "").trim(), () => null));
    if ((await get(":EnvironmentVariables")) === null) {
      throw new Error(`setEnv: ${plistPath} has no :EnvironmentVariables dictionary`);
    }
    let changed = false;
    for (const [key, value] of Object.entries(env)) {
      const k = `:EnvironmentVariables:${key}`;
      if ((await get(k)) === value) continue;
      if (!(await pb(`Set ${k} ${value}`).then(() => true, () => false))) await pb(`Add ${k} string ${value}`);
      changed = true;
    }
    await chmod(plistPath, 0o600).catch(() => {});
    return changed;
  }

  return {
    supervisor,
    unitPath,
    plistPath,

    /**
     * At server start. Once the lock step succeeded (`locked`), take the password out of the unit: no restart is owed, the running
     * opencode already has the same one. A unit naming a file that isn't there would keep opencode from starting: it is written
     * again from the saved password, and opencode started (nothing happens to one that runs).
     */
    async protectPassword({ locked }) {
      if (supervisor !== "systemd") return false;
      const current = await read(unitPath);
      const named = /^EnvironmentFile=(.*\/opencode\.env)$/m.exec(current)?.[1];
      const missing = !!named && !exists(named);
      if (!locked && !missing) return false;
      if (locked) await dropUnitCopies();
      let password = unitEnvValue(current, "OPENCODE_PASSWORD");
      if (!password && missing) {
        password = await readPassword().catch(async () => {
          await remove(passwordFilePath()); // a link into the lost folder
          await ensurePassword();
          return readPassword();
        });
      }
      if (!password) return false;
      const next =
        locked && passwordEnvFile()
          ? await keepPasswordOut(current, password, { create: true })
          : patchUnitText(usePasswordFile(current, null), { env: { OPENCODE_PASSWORD: password } });
      await write(unitPath, next, 0o600);
      await chmod(unitPath, 0o600).catch(() => {});
      await exec("systemctl", ["--user", "daemon-reload"]);
      if (missing) {
        await exec("systemctl", ["--user", "reset-failed", "opencode-serve"]).catch(() => {}); // fails when it hasn't failed
        await exec("systemctl", ["--user", "start", "opencode-serve"]);
      }
      return true;
    },

    /** The value of one env var in the service DEFINITION (not the running process), or null. */
    async readEnv(key) {
      if (supervisor === "systemd") return unitEnvValue(await read(unitPath), key);
      if (supervisor === "launchd") {
        const r = await pb(`Print :EnvironmentVariables:${key}`).then((x) => String(x.stdout ?? "").trim(), () => null);
        return r || null;
      }
      return null;
    },

    /**
     * Set env vars in the definition, touching ONLY the given keys, WITHOUT restarting. Values must
     * be non-empty strings (this never deletes). Returns whether the definition changed. nohup has
     * no definition: returns false.
     */
    async setEnv(env) {
      assertSettableEnv(env);
      if (supervisor === "systemd") return setEnvSystemd(env);
      if (supervisor === "launchd") return setEnvLaunchd(env);
      return false;
    },

    /**
     * Point the service at V1 or V2 (and set/drop its env) WITHOUT restarting it. Returns whether
     * the definition changed (so a caller can tell if a restart is owed). nohup has no
     * definition: it is remembered and applied by the next start().
     */
    async configure(variant, { db = null } = {}) {
      log(`[upgrade] service → ${variant}${db ? ` db=${db}` : ""} (${supervisor})`);
      if (supervisor === "systemd") return configureSystemd(variant, { db });
      if (supervisor === "launchd") return configureLaunchd(variant, { db });
      this._nohup = { variant, db };
      return false;
    },

    /** Cheap liveness probe, for callers that must not bounce a running V2. */
    async isRunning() {
      if (supervisor === "systemd") {
        // is-active exits non-zero for every state but "active" — that is an answer, not an error.
        const r = await exec("systemctl", ["--user", "is-active", "opencode-serve"]).catch(() => null);
        return r ? String(r.stdout ?? "").trim() === "active" : false;
      }
      if (supervisor === "launchd") {
        const r = await exec("launchctl", ["print", `gui/${uid}/${OPENCODE_PLIST_LABEL}`]).catch(() => null);
        return r ? /state = running|pid = \d/.test(r.stdout) : false;
      }
      // nohup has no cheap probe; a start() restart there is cheap anyway
      return false;
    },

    async stop() {
      if (supervisor === "systemd") return void (await exec("systemctl", ["--user", "stop", "opencode-serve"]));
      if (supervisor === "launchd") {
        return void (await exec("launchctl", ["bootout", `gui/${uid}/${OPENCODE_PLIST_LABEL}`]).catch(() => {}));
      }
      if (killNohup) await killNohup();
    },

    /** (Re)start with the definition as currently configured. (On nohup: stop whatever is there, then spawn.) */
    async start() {
      if (supervisor === "systemd") return void (await exec("systemctl", ["--user", "restart", "opencode-serve"]));
      if (supervisor === "launchd") {
        // bootout+bootstrap, never kickstart -k: kickstart restarts from launchd's STALE copy
        // of the definition, which would silently ignore the edit configure() just made.
        await exec("launchctl", ["bootout", `gui/${uid}/${OPENCODE_PLIST_LABEL}`]).catch(() => {});
        return void (await exec("launchctl", ["bootstrap", `gui/${uid}`, plistPath]));
      }
      if (!spawnDetached) throw new Error("no supervisor found for opencode and no nohup launcher provided");
      // start() means RESTART everywhere: a second start (the cutover) must not leave two servers
      // fighting over the port.
      if (killNohup) await killNohup();
      const cfg = this._nohup ?? { variant: "v2", db: null };
      const password = cfg.variant === "v2" ? await readPassword() : null;
      const env = {};
      for (const [k, v] of Object.entries({
        ...serviceEnvFor(cfg.variant, { password, db: cfg.db }),
        OPENCODE_DISABLE_AUTOUPDATE: cfg.variant === "v2" ? "true" : null,
      })) {
        if (v) env[k] = v;
      }
      spawnDetached(opencodeBinPath(cfg.variant, home), ["serve", "--port", String(port), "--hostname", "127.0.0.1"], env);
    },
  };
}
