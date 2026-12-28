// The names a project goes by (spec 2026-12-27-voice-project-questions.md §3): its own, its main folder's, and the first heading of its
// AGENTS.md / README.md. One helper finds a project by any of them.
import { open } from "node:fs/promises";
import { basename, join } from "node:path";

const HEADING_FILES = ["AGENTS.md", "README.md"];
const NAME_MAX_WORDS = 3;
const HEAD_BYTES = 400;
const CACHE_MS = 10 * 60_000;
/** How much of a name may differ and still be "nearly" it. */
const NEAR = 0.5;
const GENERIC = new Set([
  "agents", "agentsmd", "claude", "claudemd", "readme", "readmemd", "about", "overview", "introduction", "intro", "notes", "context", "project",
  "documentation", "docs", "guide", "gettingstarted", "welcome", "app", "server", "web", "website", "repository", "repo", "main", "src", "code",
]);

/** Lower case, no accents, no spaces or punctuation: what two spellings of one name share. */
export const keyOf = (name) => String(name ?? "").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/[^\p{L}\p{N}]+/gu, "");

const usable = (name) => {
  const key = keyOf(name);
  return key.length > 1 && !GENERIC.has(key) && name.split(/\s+/).length <= NAME_MAX_WORDS;
};

/** The names a first line gives: `# Harbor — the dock (formerly Seaport)` → ["Harbor", "Seaport"]. Nothing when it isn't a heading. */
export function headingNames(firstLine) {
  const heading = /^\uFEFF?#\s+(.+?)\s*$/.exec(String(firstLine ?? ""))?.[1];
  if (!heading) return [];
  const formerly = /\bformerly\s+([^)\]:,;—–-]+)/i.exec(heading)?.[1];
  const main = heading.split(/\s+[-–—]\s+|\s*[—–:([{]/)[0];
  return [main, formerly].map((n) => String(n ?? "").replace(/[*_`#"]/g, "").trim()).filter(usable);
}

async function firstLineOf(path, warn) {
  let file;
  try {
    file = await open(path, "r");
    const { buffer, bytesRead } = await file.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0);
    return buffer.toString("utf8", 0, bytesRead).split(/\r?\n/)[0];
  } catch (e) {
    if (e?.code !== "ENOENT") warn(`[voice] couldn't read a project's heading: ${e?.code ?? "error"}`);
    return "";
  } finally {
    await file?.close();
  }
}

/** Every other name a project's folder gives it. */
async function namesOfFolder(folder, warn) {
  const found = [basename(folder)].filter(usable);
  for (const file of HEADING_FILES) {
    const names = headingNames(await firstLineOf(join(folder, file), warn));
    found.push(...names);
    if (names.length) break;
  }
  return found;
}

/**
 * `aka` for each project: names that are the project's own, "Manta", another project's, or two projects' are dropped.
 * @param {{ slug: string, name: string }[]} projects
 * @param {Map<string, string[]>} found  slug → names its folder gives
 */
export function withAka(projects, found) {
  const owners = new Map(); // key → slugs that go by it
  const claim = (name, slug) => owners.set(keyOf(name), (owners.get(keyOf(name)) ?? new Set()).add(slug));
  for (const p of projects) for (const name of [p.name, ...(found.get(p.slug) ?? [])]) claim(name, p.slug);
  return projects.map((p) => {
    const seen = new Set([keyOf(p.name), "manta"]);
    const aka = (found.get(p.slug) ?? []).filter((name) => {
      const key = keyOf(name);
      if (seen.has(key) || owners.get(key).size > 1) return false;
      seen.add(key);
      return true;
    });
    return aka.length ? { ...p, aka } : p;
  });
}

/** The reader `wiring.mjs` uses. `foldersOf(slug)`: the project's registered folders, newest first: the oldest is its main one. */
export function createNames({ foldersOf, now = Date.now, warn = console.warn }) {
  const cache = new Map(); // slug → { at, names }
  async function namesOf(slug) {
    const kept = cache.get(slug);
    if (kept && now() - kept.at < CACHE_MS) return kept.names;
    let names = [];
    try {
      const folder = (await foldersOf(slug)).at(-1);
      if (folder) names = await namesOfFolder(folder, warn);
    } catch (e) {
      // the project keeps its own name, which still works
      warn(`[voice] couldn't find a project's folder: ${e?.code ?? e?.name ?? "error"}`);
    }
    cache.set(slug, { at: now(), names });
    return names;
  }
  return async (projects) => withAka(projects, new Map(await Promise.all(projects.map(async (p) => [p.slug, await namesOf(p.slug)]))));
}

/** "Harbor (also called Seaport)": how the chooser and the voice service are told of a project. */
export const labelOf = (p) => (p.aka?.length ? `${p.name} (also called ${p.aka.join(", ")})` : p.name);

export const namesOf = (p) => [p.name, ...(p.aka ?? [])];

/** The project `words` name as it is written, by any of its names; undefined when none. */
export const projectIn = (projects, words) => {
  const said = keyOf(words);
  return projects.find((p) => namesOf(p).some((n) => keyOf(n).length > 3 && said.includes(keyOf(n))));
};

function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

/**
 * The project called `name`, by its own name or another. `{ project }`, or `{ closest }`: when the name is nearly one of them (by spelling),
 * that one and the next nearest; else empty.
 */
export function projectByName(projects, name) {
  const key = keyOf(String(name ?? "").replace(/\(also called[^)]*\)/i, ""));
  const project = key && projects.find((p) => namesOf(p).some((n) => keyOf(n) === key));
  if (project) return { project };
  const near = (p) => Math.min(...namesOf(p).map((n) => distance(key, keyOf(n)) / Math.max(key.length, keyOf(n).length, 1)));
  const [first, second] = projects.map((p) => [near(p), p.name]).sort((a, b) => a[0] - b[0]);
  // a name that is like neither of them offers no choice: "Which project?"
  return { closest: second && first[0] <= NEAR ? [first[1], second[1]] : [] };
}
