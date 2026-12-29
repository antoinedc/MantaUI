// `params.pack`: the files an agent needs in the machine's home (its definition, brief, own skills, the global instructions), by
// hash. The box's shared skill folders travel apart (`skills.mjs`).
// Only the folders listed here are read; the server's secret scanner runs over each file and a hit leaves the file out. The bytes that
// were scanned are the bytes kept and served.
import { createHash } from "node:crypto";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { UPLOAD_DIRNAME } from "../../shared/paths.mjs";
import { createSecretScanner, defaultSecretValues } from "../../server/knowledge/secretScan.mjs";
import { HOLDS_SECRET, surveyCommands } from "./commands.mjs";

export const PACK_LIMITS = Object.freeze({ fileBytes: 1048576, totalBytes: 16 * 1048576, files: 500, depth: 8 });
/** Everything a pack may hold lies under one of these, relative to the home folder (the daemon refuses anything else). */
export const PACK_ROOTS = Object.freeze([".config/opencode", ".agents", ".manta/agents", ".claude/skills"]);
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

/** What one agent's task takes along. `seat`: the file name of the project's brief in the agent's `seats/`. */
export function packSources({ agent, seat }) {
  if (!NAME.test(agent ?? "") || (seat !== undefined && !NAME.test(seat))) throw new Error("pack: that is not an agent or brief name");
  const own = `.manta/agents/${agent}`;
  return [
    `${own}/agent.md`,
    ...(seat ? [`${own}/seats/${seat}`] : []),
    `${own}/skills`,
    ".config/opencode/AGENTS.md",
  ];
}

/**
 * `definition`: { name, text } — the agent's OpenCode definition, written from the box's (not a file read here). Scanned like the
 * others, but never left out: without it no task of the agent can run, so this throws.
 * `config`: the engine's config file for a model other than Claude (`modelRoute.mjs`, no key in it). Scanned too, and it throws
 * the same way: without it the engine doesn't know the model.
 * `checked`: a Map the caller keeps between packs. A file that hasn't changed since is not read and scanned again (each launch needs a
 * pack, and hundreds of files take seconds of the server's one thread); it is emptied when the secrets do change.
 * `commands`: the user's own commands go too (`commands.mjs`): the scripts here; what npm installed and programs are the image's, but
 * what of them is left out is told here. `attached`: the files attached to the task, by their path on this box.
 * → { pack: [{ path, sha256, bytes }], skipped: [{ path, reason }] }. The files are stored in `store` under their hash.
 * Throws when the secret scanner can't run: nothing leaves this box unchecked.
 */
export async function buildPack({ home, agent, seat, definition, config, store, scanner = createSecretScanner(), limits = PACK_LIMITS, checked = new Map(), log = () => {}, commands = false, attached = [], secretValues = defaultSecretValues }) {
  const scan = scanner.snapshot();
  if (checked.valuesId !== scan.valuesId) checked.clear();
  checked.valuesId = scan.valuesId;
  const pack = [];
  const skipped = [];
  const blobs = new Map();
  const realRoots = [];
  for (const root of PACK_ROOTS) realRoots.push(await realpath(join(home, root)).catch(() => null));
  const inside = (p) => realRoots.some((r) => r && (p === r || p.startsWith(r + sep)));
  const FULL = "the pack is full";
  const skip = (path, reason, more) => {
    skipped.push({ path, reason, ...more });
    if (reason !== FULL) log("warn", `pack: ${path} is left out (${reason})`);
  };
  let total = 0;
  const full = (bytes) => pack.length >= limits.files || total + bytes > limits.totalBytes;

  async function take(path, depth) {
    let real;
    let info;
    try {
      real = await realpath(join(home, path));
      info = await stat(real);
    } catch (e) {
      if (e.code === "ENOENT") return;
      return skip(path, "unreadable");
    }
    if (!inside(real)) return skip(path, "a link that leaves the allowed folders");
    if (info.isDirectory()) {
      if (depth >= limits.depth) return skip(path, "nested too deeply");
      for (const name of (await readdir(real)).sort()) {
        // hidden files (.env, .git) and installed packages are never part of an agent's instructions
        if (!name.startsWith(".") && name !== "node_modules") await take(`${path}/${name}`, depth + 1);
      }
      return;
    }
    if (!info.isFile()) return skip(path, "not a file");
    if (info.size > limits.fileBytes) return skip(path, "too large");
    if (full(info.size)) return skip(path, FULL);
    const stamp = [info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":");
    let file = checked.get(real);
    if (file?.stamp !== stamp) {
      file = { stamp, ...(await check(await readFile(real))) };
      if (scan.valuesId && checked.valuesId === scan.valuesId) checked.set(real, file);
    }
    const why = keep(path, file, (info.mode & 0o100) !== 0);
    if (why) skip(path, why);
  }

  /** A file of the uploads folder, named by the job's record. It may be larger than an instruction file; the pack's total holds. */
  async function takeAttached(file) {
    const path = relative(home, file);
    const leftOut = (reason) => skip(path, reason, { attached: true }); // always named in the result's note
    let data;
    try {
      const real = await realpath(file);
      const uploads = await realpath(join(home, UPLOAD_DIRNAME));
      if (!path.startsWith(`${UPLOAD_DIRNAME}/`) || !real.startsWith(uploads + sep)) return leftOut("attached from outside the uploads folder");
      if (full((await stat(real)).size)) return leftOut(FULL);
      data = await readFile(real);
    } catch (e) {
      return leftOut(e.code === "ENOENT" ? "it is no longer there" : "unreadable");
    }
    // a binary file is searched for the stored secrets only
    if (data.includes(0) && secretValues().some((v) => data.includes(v))) return leftOut(HOLDS_SECRET);
    const why = keep(path, data.includes(0) ? { data, sha256: createHash("sha256").update(data).digest("hex") } : await check(data, Infinity));
    if (why) leftOut(why);
  }

  /** → { data, sha256 }, or { why } when it may not leave this box. */
  async function check(data, maxBytes = limits.fileBytes) {
    if (data.length > maxBytes) return { why: "too large" };
    const verdict = await scan.scan(data.toString("utf8"));
    if (verdict.unavailable) throw new Error("pack: the secret scanner can't run, so no file is sent to a machine");
    return verdict.clean ? { data, sha256: createHash("sha256").update(data).digest("hex") } : { why: HOLDS_SECRET };
  }

  /** Kept, or the reason it isn't. */
  function keep(path, { why, data, sha256 }, exec) {
    if (why) return why;
    if (full(data.length)) return FULL;
    total += data.length;
    blobs.set(sha256, data);
    pack.push({ path, sha256, bytes: data.length, ...(exec ? { exec } : {}) });
  }

  const sources = packSources({ agent, seat });
  if (definition) {
    if (!NAME.test(definition.name)) throw new Error("pack: that is not an agent or brief name");
    const why = keep(`.config/opencode/agents/${definition.name}.md`, await check(Buffer.from(definition.text)));
    if (why) throw new Error(`pack: the definition of "${definition.name}" is not sent (${why})`);
  }
  if (config) {
    const why = keep(".config/opencode/opencode.json", await check(Buffer.from(JSON.stringify(config, null, 2))));
    if (why) throw new Error(`pack: the model's config is not sent (${why})`);
  }
  // the agent's own folder and brief and the instructions, then the attached files and the scripts
  for (const source of sources) await take(source, 0);
  for (const file of attached) await takeAttached(file);
  if (commands) {
    if (!checked.programs) checked.programs = new Map();
    const found = await surveyCommands({ home, values: secretValues(), cache: checked.programs });
    for (const { path, reason } of found.left) skip(path, reason);
    for (const { path, real } of found.scripts) {
      const why = keep(path, await check(await readFile(real)));
      if (why) skip(path, why);
    }
  }
  const left = skipped.filter((s) => s.reason === FULL).length;
  if (left) log("warn", `pack: ${left} files are left out (${FULL})`);
  store.tx(() => {
    for (const [sha256, data] of blobs) store.putBlob(sha256, data);
  });
  return { pack, skipped };
}
