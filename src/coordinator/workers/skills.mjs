// The box's three skill folders as one git snapshot (commits in one line of history). A project's image holds a copy; at each launch a
// machine gets the difference. Only checked bytes are stored: each content passes the secret scanner once, is written with
// `git fast-import` from the bytes that were checked, and its presence in the repository is the verdict that is kept.
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { constants, existsSync, readFileSync } from "node:fs";
import { mkdir, open, readFile, readdir, readlink, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createSecretScanner, defaultSecretValues } from "../../server/knowledge/secretScan.mjs";
import { statePath } from "../../shared/paths.mjs";
import { SKILL_FOLDERS } from "../../shared/workerProtocol/knows.mjs";
import { HOLDS_SECRET } from "./commands.mjs";

export const SKILL_LIMITS = Object.freeze({ fileBytes: 100 * 1048576, totalBytes: 500 * 1048576, depth: 32 });
const REF = "refs/heads/skills";
const run = promisify(execFile);
const within = (path, root) => path === root || path.startsWith(root + sep);

/** The scanner's own code and its rules' versions: when they change, every verdict is taken again. */
function scannerVersion() {
  const hash = createHash("sha256").update(readFileSync(fileURLToPath(new URL("../../server/knowledge/secretScan.mjs", import.meta.url))));
  for (const name of ["@secretlint/core", "@secretlint/secretlint-rule-preset-recommend"]) {
    let dir = dirname(fileURLToPath(import.meta.resolve("@secretlint/core")));
    let file;
    while (!existsSync((file = join(dir, "node_modules", name, "package.json"))) && dirname(dir) !== dir) dir = dirname(dir);
    if (existsSync(file)) hash.update(`${name}@${JSON.parse(readFileSync(file, "utf8")).version}`);
  }
  return hash.digest("hex");
}

const stampOf = (info) => [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":");

/**
 * The bytes of the very file the walk listed, or null when it is no longer that file at that place: a file or folder swapped for a
 * link would otherwise bring one from elsewhere.
 */
async function readListed({ real, stamp }) {
  let handle;
  try {
    handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    if (e.code === "ELOOP" || e.code === "ENOENT" || e.code === "ENOTDIR") return null;
    throw e;
  }
  try {
    const opened = await handle.stat();
    // where the open file is: the system says so on Linux; without that (macOS), the path must still lead to it without a link
    const where = await readlink(`/proc/self/fd/${handle.fd}`).catch((e) => (e.code === "ENOENT" ? realpath(real) : Promise.reject(e)));
    const there = await stat(where);
    if (where !== real || there.ino !== opened.ino || there.dev !== opened.dev || stampOf(opened) !== stamp) return null;
    const data = await handle.readFile();
    return stampOf(await handle.stat()) === stamp ? data : null;
  } finally {
    await handle.close();
  }
}

/**
 * → { files: [{ path, real, size, stamp, exec }], left: [{ path, reason }] }, `path` relative to home. Links are followed; one that
 * leaves the three folders only when it is an entry of a skills folder and leads to a folder with a SKILL.md.
 */
async function walk(home, limits) {
  const files = [];
  const left = [];
  const roots = [];
  for (const folder of SKILL_FOLDERS) roots.push(await realpath(join(home, folder)).catch((e) => (e.code === "ENOENT" || e.code === "ENOTDIR" ? null : Promise.reject(e))));
  const inRoots = (p) => roots.some((r) => r && within(p, r));

  /** What the entries of the real folder `dir` are, in name order; hidden ones apart. One call for a plain file, so it is quick. */
  async function entries(dir) {
    const listed = (await readdir(dir, { withFileTypes: true })).filter((d) => !d.name.startsWith("."));
    listed.sort((a, b) => (a.name < b.name ? -1 : 1));
    return Promise.all(
      listed.map(async (d) => {
        const at = join(dir, d.name);
        if (d.name === "node_modules") return { name: d.name };
        try {
          const link = d.isSymbolicLink();
          const real = link ? await realpath(at) : at;
          return { name: d.name, link, real, info: await stat(real) };
        } catch (error) {
          return { name: d.name, error };
        }
      }),
    );
  }

  /** `skill`: the real folder of the skills folder's entry this lies in, or null at that entry itself. */
  async function take(path, { name, link, real, info, error }, skill, above) {
    if (name === "node_modules") return void left.push({ path, reason: "installed packages are not sent" });
    if (error) {
      if (error.code !== "ENOENT" && error.code !== "ELOOP") left.push({ path, reason: "unreadable" });
      return; // a link to nothing works on the box no better
    }
    if (link && !inRoots(real) && !(skill && within(real, skill))) {
      const isSkill = !skill && info.isDirectory() && (await stat(join(real, "SKILL.md")).then((s) => s.isFile(), () => false));
      if (!isSkill) return void left.push({ path, reason: "a link that leaves the skill folders" });
    }
    if (link) {
      // only what lies below the skill or the skills folder counts: the folders themselves are under hidden ones
      const base = [skill, ...roots].find((b) => b && within(real, b));
      const below = base ? relative(base, real).split(sep) : [];
      if (below.some((part) => part.startsWith(".") || part === "node_modules")) return void left.push({ path, reason: "a link to a hidden file or installed packages" });
    }
    if (info.isDirectory()) {
      if (above.has(real)) return; // a link back up: it is there already
      if (above.size >= limits.depth) return void left.push({ path, reason: "nested too deeply" });
      let found;
      try {
        found = await entries(real);
      } catch {
        return void left.push({ path, reason: "unreadable" });
      }
      const inside = new Set(above).add(real);
      for (const entry of found) await take(`${path}/${entry.name}`, entry, skill ?? real, inside);
      return;
    }
    if (!info.isFile()) return void left.push({ path, reason: "not a file" });
    const stamp = stampOf(info);
    files.push({ path, real, size: info.size, stamp, exec: (info.mode & 0o100) !== 0 });
  }

  for (const [i, folder] of SKILL_FOLDERS.entries()) {
    if (!roots[i]) continue;
    let found;
    try {
      found = await entries(roots[i]);
    } catch (e) {
      if (e.code === "ENOTDIR") continue;
      throw e;
    }
    for (const entry of found) await take(`${folder}/${entry.name}`, entry, null, new Set([roots[i]]));
  }
  return { files, left };
}

/**
 * `secretValues`: the stored values to search for (`publicText.mjs`); `ready`: awaited before they are read.
 * → { current() → { commit, root, left }, bundle(commit, have, file) → false when the machine lacks nothing }
 * `current` throws when the scanner or the secrets can't be read: nothing leaves this box unchecked.
 */
export function createSkills({ home, dir = statePath("coordinator-skills"), secretValues = defaultSecretValues, ready = async () => {}, scanner = createSecretScanner({ secretValues }), limits = SKILL_LIMITS, version = scannerVersion, now = Date.now, log = () => {} }) {
  const repo = join(dir, "skills.git");
  const stateFile = join(dir, "state.json");
  const seen = new Map(); // real path → { stamp, oid } or { stamp, why }
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = async (...args) => (await run("git", ["--git-dir", repo, ...args], { env, maxBuffer: 1 << 26 })).stdout.trim();
  const has = (rev) => git("cat-file", "-e", rev).then(() => true, (e) => (typeof e.code === "number" ? false : Promise.reject(e)));

  let last = Promise.resolve();
  const serial = (fn) => {
    const p = last.then(fn);
    last = p.catch(() => {});
    return p;
  };

  async function readState() {
    try {
      return JSON.parse(await readFile(stateFile, "utf8"));
    } catch (e) {
      if (e.code === "ENOENT" || e instanceof SyntaxError) return null;
      throw e;
    }
  }
  async function saveState(state) {
    await writeFile(`${stateFile}.tmp`, JSON.stringify(state), { mode: 0o600 });
    await rename(`${stateFile}.tmp`, stateFile);
  }
  async function restart() {
    seen.clear();
    await rm(stateFile, { force: true });
    await rm(repo, { recursive: true, force: true });
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await run("git", ["init", "-q", "--bare", "--object-format=sha1", repo], { env });
  }

  /** Does any content the repository holds, old ones included, hold one of the values now? */
  async function holdsAny(values) {
    if (!values.length) return false;
    const needles = values.map((v) => Buffer.from(v));
    const overlap = Math.max(...needles.map((n) => n.length)) - 1;
    // every object in one stream, searched as it comes
    const child = spawn("git", ["--git-dir", repo, "cat-file", "--batch-all-objects", "--unordered", "--batch"], { env, stdio: ["ignore", "pipe", "ignore"] });
    const ended = new Promise((resolve, reject) => child.on("error", reject).on("close", resolve));
    ended.catch(() => {});
    let tail = Buffer.alloc(0);
    for await (const chunk of child.stdout) {
      const data = Buffer.concat([tail, chunk]);
      if (needles.some((n) => data.includes(n))) {
        child.kill();
        return true;
      }
      tail = data.subarray(Math.max(0, data.length - overlap));
    }
    const code = await ended;
    if (code !== 0) throw new Error(`the skills could not be read: git cat-file ${code}`);
    return false;
  }

  /** `git fast-import` fed from memory; started by the first thing written. */
  function importer() {
    let child;
    let ended;
    const write = async (chunk) => {
      if (!child) {
        child = spawn("git", ["--git-dir", repo, "fast-import", "--quiet", "--done"], { env, stdio: ["pipe", "ignore", "pipe"] });
        let said = "";
        child.stderr.on("data", (d) => (said = (said + d).slice(-500)));
        child.stdin.on("error", () => {}); // its exit status says it
        ended = new Promise((resolve, reject) => {
          child.on("error", reject);
          child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`the skills could not be stored: git fast-import ${code} ${said}`))));
        });
        ended.catch(() => {});
      }
      if (child.exitCode !== null) return ended;
      if (!child.stdin.write(chunk)) await Promise.race([once(child.stdin, "drain"), ended]);
    };
    return {
      write,
      async done() {
        if (!child) return;
        await write("done\n");
        child.stdin.end();
        await ended;
      },
      abort: () => child?.kill(),
    };
  }

  async function snapshot() {
    await ready();
    const values = secretValues();
    const scan = scanner.snapshot();
    if (!scan.valuesId) throw new Error("skills: the secrets can't be read, so nothing is sent to a machine");
    const checkedBy = version();
    let state = await readState();
    if (!state || state.scanner !== checkedBy || !existsSync(join(repo, "HEAD"))) {
      await restart();
      state = null;
    } else if (state.valuesId !== scan.valuesId && (await holdsAny(values))) {
      log("warn", "skills: a content already sent is now a secret; the snapshot starts again");
      await restart();
      state = null;
    }

    const { files, left } = await walk(home, limits);
    // what doesn't fit is named; the SKILL.md files go in first, so that a task still sees every skill
    const order = [...files].sort((a, b) => Number(!a.path.endsWith("/SKILL.md")) - Number(!b.path.endsWith("/SKILL.md")));
    let total = 0;
    const fitting = [];
    for (const file of order) {
      if (file.size > limits.fileBytes) left.push({ path: file.path, reason: "too large" });
      else if (total + file.size > limits.totalBytes) left.push({ path: file.path, reason: "the skills are too large together" });
      else {
        total += file.size;
        fitting.push(file);
      }
    }

    const load = importer();
    const written = new Set();
    const entries = [];
    try {
      for (const file of fitting) {
        let verdict = seen.get(file.real);
        if (verdict?.stamp !== file.stamp || (verdict.why && verdict.valuesId !== scan.valuesId)) {
          let data;
          try {
            data = await readListed(file);
          } catch {
            left.push({ path: file.path, reason: "unreadable" });
            continue;
          }
          if (!data) {
            left.push({ path: file.path, reason: "it changed while it was read" });
            continue;
          }
          const oid = createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");
          verdict = { stamp: file.stamp, oid, valuesId: scan.valuesId };
          if (!written.has(oid) && !(state && (await has(oid)))) {
            // a binary file is searched for the stored values only, like programs
            let secret = values.some((v) => data.includes(v));
            if (!secret && !data.includes(0)) {
              const result = await scan.scan(data.toString("utf8"));
              if (result.unavailable) throw new Error("skills: the secret scanner can't run, so nothing is sent to a machine");
              secret = !result.clean;
            }
            if (secret) verdict = { stamp: file.stamp, valuesId: scan.valuesId, why: HOLDS_SECRET };
            else {
              await load.write(`blob\ndata ${data.length}\n`);
              await load.write(data);
              await load.write("\n");
              written.add(oid);
            }
          }
          seen.set(file.real, verdict);
        }
        if (verdict.why) left.push({ path: file.path, reason: verdict.why });
        else entries.push(`M ${file.exec ? "100755" : "100644"} ${verdict.oid} ${quoted(file.path)}\n`);
      }
      const listing = createHash("sha256").update(entries.sort().join("")).digest("hex");
      if (state?.listing !== listing) {
        const message = `skills ${randomBytes(8).toString("hex")}`; // a new history never gets an old one's first commit
        await load.write(`commit ${REF}\ncommitter Manta <manta@localhost> ${Math.floor(now() / 1000)} +0000\ndata ${message.length}\n${message}\n${state ? `from ${state.commit}\n` : ""}deleteall\n`);
        await load.write(entries.join(""));
        await load.done();
        const commit = await git("rev-parse", REF);
        state = { listing, commit, root: state?.root ?? commit };
        await git("gc", "--auto", "--quiet");
      } else await load.done();
    } catch (e) {
      load.abort();
      seen.clear(); // a verdict counts only once its content is stored
      throw e;
    }
    await saveState({ ...state, scanner: checkedBy, valuesId: scan.valuesId });
    return { commit: state.commit, root: state.root, left };
  }

  /** The bytes that bring a machine at `have` to `commit`, in `file`. */
  async function bundle(commit, have, file) {
    if (have === commit) return false;
    if (!(await has(`${commit}^{commit}`))) throw Object.assign(new Error("the box's skills changed while the task was starting"), { status: 409 });
    const held = /^[0-9a-f]{40}$/.test(have ?? "") && (await has(`${have}^{commit}`));
    const ancestor = (a, b) => git("merge-base", "--is-ancestor", a, b).then(() => true, (e) => (e.code === 1 ? false : Promise.reject(e)));
    // a machine made from a newer snapshot has all of an older one
    if (held && (await ancestor(commit, have))) return false;
    const ref = `refs/send/${commit}`;
    await git("update-ref", ref, commit);
    await git("bundle", "create", "--quiet", file, ref, ...(held && (await ancestor(have, commit)) ? [`^${have}`] : []));
    return true;
  }

  return { current: () => serial(snapshot), bundle: (commit, have, file) => serial(() => bundle(commit, have, file)) };
}

const quoted = (path) => `"${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n")}"`;
