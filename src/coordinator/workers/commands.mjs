// The user's personal commands: the entries of `~/.local/bin` and `~/bin`, sorted by how they reach a machine. A script goes with the
// task's pack; a command npm installed and a program go into the project's image. Only the entries themselves are read: no subfolders,
// no hidden files, nothing without `#!`, an executable header or, for a text file, the executable bit.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, open, readFile, readdir, realpath, stat } from "node:fs/promises";
import { join, sep } from "node:path";
import { SKILL_FOLDERS } from "../../shared/workerProtocol/knows.mjs";

export const COMMAND_FOLDERS = Object.freeze([".local/bin", "bin"]);
export const COMMAND_LIMITS = Object.freeze({ scriptBytes: 1048576, programBytes: 200 * 1048576, programTotalBytes: 500 * 1048576 });
export const HOLDS_SECRET = "it looks like it holds a secret";
const NOT_RUNNABLE = "not a script or a program for the machine";
/** A name that can go into a shell script and a file path as it is. */
const NAME = /^[A-Za-z0-9_][A-Za-z0-9._+-]{0,100}$/;
const PACKAGE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

/** An ELF file for 64-bit Intel or AMD, which is what every machine is. */
const isProgram = (head) => head.length >= 20 && head.toString("latin1", 0, 4) === "\x7fELF" && head[4] === 2 && head.readUInt16LE(18) === 62;

async function headOf(path) {
  const file = await open(path, "r");
  try {
    const head = Buffer.alloc(20);
    const { bytesRead } = await file.read(head, 0, head.length, 0);
    return head.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

/** → { sha256, secret }: read once, in pieces, each searched with the end of the one before. */
async function searched(path, values) {
  const needles = values.map((v) => Buffer.from(v));
  const keep = Math.max(0, ...needles.map((n) => n.length - 1));
  const hash = createHash("sha256");
  let tail = Buffer.alloc(0);
  let secret = false;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    const piece = Buffer.concat([tail, chunk]);
    secret ||= needles.some((n) => piece.includes(n));
    tail = piece.subarray(Math.max(0, piece.length - keep));
  }
  return { sha256: hash.digest("hex"), secret };
}

/** The package folder a path lies in, after its last `node_modules`. */
function packageFolder(real) {
  const parts = real.split(sep);
  const at = parts.lastIndexOf("node_modules");
  if (at < 0) return null;
  return parts.slice(0, at + (parts[at + 1]?.startsWith("@") ? 3 : 2)).join(sep);
}

/**
 * `values`: Manta's stored secret values, which a program is searched for. `cache`: a Map the caller keeps, so an unchanged program
 * isn't read again.
 * → { scripts: [{ path, real }], npm: [{ folder, name, pkg, version }], programs: [{ folder, name, real, sha256, bytes }],
 *     left: [{ path, reason }] }, `path` relative to home.
 */
export async function surveyCommands({ home, values = [], limits = COMMAND_LIMITS, cache = new Map() }) {
  const out = { scripts: [], npm: [], programs: [], left: [] };
  const realHome = await realpath(home);
  const valuesId = createHash("sha256").update(JSON.stringify(values)).digest("hex");
  let total = 0;
  for (const folder of COMMAND_FOLDERS) {
    let names;
    try {
      names = (await readdir(join(home, folder))).sort();
    } catch (e) {
      if (e.code === "ENOENT" || e.code === "ENOTDIR") continue;
      throw e;
    }
    for (const name of names) {
      if (name.startsWith(".")) continue;
      const path = `${folder}/${name}`;
      const leave = (reason) => out.left.push({ path, reason });
      try {
        const link = (await lstat(join(home, path))).isSymbolicLink();
        const real = await realpath(join(home, path));
        const info = await stat(real);
        if (info.isDirectory()) continue;
        if (!info.isFile()) {
          leave("not a file");
          continue;
        }
        if (!NAME.test(name)) {
          leave("its name can't be used");
          continue;
        }
        const root = link ? packageFolder(real) : null;
        if (root) {
          const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
          // (a private package is on no public registry: what has its name there is someone else's)
          if (pkg.private || !PACKAGE.test(pkg.name ?? "") || !VERSION.test(pkg.version ?? "")) leave("its package is not one the public registry has");
          else out.npm.push({ folder, name, pkg: pkg.name, version: pkg.version });
          continue;
        }
        if (real !== realHome && !real.startsWith(realHome + sep)) {
          leave("a link that leaves the home folder");
          continue;
        }
        const head = await headOf(real);
        // without `#!`, the executable bit makes a text file a script; without the bit, that is how a credential file looks
        const plain = (info.mode & 0o111) !== 0 && !isProgram(head) && info.size <= limits.scriptBytes && !(await readFile(real)).includes(0);
        if (head.toString("latin1", 0, 2) === "#!" || plain) {
          if (info.size > limits.scriptBytes) leave("too large");
          else out.scripts.push({ path, real });
        } else if (isProgram(head)) {
          if (info.size > limits.programBytes || total + info.size > limits.programTotalBytes) {
            leave("too large");
            continue;
          }
          const stamp = [info.ino, info.size, info.mtimeMs, info.ctimeMs, valuesId].join(":");
          let file = cache.get(real);
          if (file?.stamp !== stamp) cache.set(real, (file = { stamp, ...(await searched(real, values)) }));
          if (file.secret) leave(HOLDS_SECRET);
          else {
            total += info.size;
            out.programs.push({ folder, name, real, sha256: file.sha256, bytes: info.size });
          }
        } else leave(NOT_RUNNABLE);
      } catch {
        leave("unreadable");
      }
    }
  }
  return out;
}

const quoted = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;

/** The image's copy of the skills, what a launch starts from. A copy that can't be made is removed, and each launch sends them whole. */
function skillsScript(bundle, commit) {
  const git = 'GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git --git-dir="$HOME/.manta-skills"';
  const steps = [
    'git init -q --bare "$HOME/.manta-skills"',
    `printf '* -text -filter -ident -working-tree-encoding\\n' >"$HOME/.manta-skills/info/attributes"`,
    `${git} bundle unbundle ${bundle} >/dev/null`,
    `${git} -c core.bare=false --work-tree="$HOME" read-tree --reset -u ${commit}`,
    `${git} update-ref refs/heads/skills ${commit}`,
  ];
  return `{ ${steps.join(" && ")}; } || { rm -rf "$HOME/.manta-skills"; echo 'the skills are left out' >&2; }`;
}

/**
 * Run on an image's builder as the task's user, `$1` the folder holding the programs under their number. A command that can't be
 * installed is left out; the image is made all the same. `skills`: the commit of the skills' bundle, sent after the programs.
 */
export function commandScript({ npm = [], programs = [], skills }) {
  return [
    'mkdir -p "$HOME/.local/bin" "$HOME/bin"',
    ...programs.map((p, i) => `install -m 755 "$1/${i}" "$HOME/${p.folder}/${p.name}" || echo ${quoted(`${p.name} is left out`)} >&2`),
    ...npm.map((c, i) => {
      const prefix = `$HOME/.manta-npm/${i}`;
      return `if npm install -g --no-audit --no-fund --registry=https://registry.npmjs.org/ --allow-scripts=${quoted(c.pkg)} --prefix "${prefix}" ${quoted(`${c.pkg}@${c.version}`)} && [ -e "${prefix}/bin/${c.name}" ]; then ln -sfn "${prefix}/bin/${c.name}" "$HOME/${c.folder}/${c.name}"; else echo ${quoted(`${c.name} is left out`)} >&2; fi`;
    }),
    ...(skills ? [skillsScript(`"$1/${programs.length}"`, skills)] : []),
    "",
  ].join("\n");
}

const NAMED = 10;
const TOO_OLD = "the machine's software is too old to receive it";
/** The result's line, with the attached files its worker could not be sent (`notTakenOf`) named in it too. */
export function withNotTaken(line, paths) {
  const more = notSentNote(paths?.map((path) => ({ path, reason: TOO_OLD, attached: true })));
  if (!line || !more) return line ?? more;
  return `${line.slice(0, -1)}, ${more.slice(more.indexOf("`"))}`;
}

/** The line for the lead about what did not go to the machine, or nothing. A file is named, never what it holds. */
export function notSentNote(left) {
  if (!left?.length) return undefined;
  const name = ({ path }) => (COMMAND_FOLDERS.some((f) => path.startsWith(`${f}/`)) ? path.slice(path.lastIndexOf("/") + 1) : `~/${path}`);
  // every attached file is named: the task was asked to use it. The limit is for the skills and scripts after them
  const attached = left.filter((s) => s.attached);
  const rest = left.filter((s) => !s.attached && s.reason !== NOT_RUNNABLE);
  const isSkill = (s) => SKILL_FOLDERS.some((f) => s.path === f || s.path.startsWith(`${f}/`));
  const named = [...attached, ...[...rest.filter(isSkill), ...rest.filter((s) => !isSkill(s))].slice(0, NAMED)];
  const more = rest.length - NAMED;
  const others = left.filter((s) => !s.attached && s.reason === NOT_RUNNABLE).length;
  const list = named.map((s) => `\`${name(s)}\` (${s.reason})`).join(", ") + (more > 0 ? ` and ${more} more` : "");
  const counted = others ? `${others} ${others === 1 ? "entry that is" : "entries that are"} no script or program` : "";
  return `Not sent to the machine: ${[list, counted].filter(Boolean).join("; ")}.`;
}
