// The baseline of the evaluation: the prompt that CURRENT MAIN ships, read from git at run time — never a copy kept in the tree.
//
// The comparison is "main vs this branch" (docs/superpowers/specs/2026-11-30-project-summary-relevance.md §9, as revised for the summary writer
// that forbids earlier prose): `BASELINE_REF` is pinned to the main commit this branch was brought up to date with, so two runs of the evaluation
// compare the same two prompts however far main has moved. Move the pin deliberately (and say so in the report) when the branch is merged again.
//
// `git show <ref>:src/server/projectSummaries.mjs` is written to the git-ignored `out/` directory with its relative imports pointed at THIS
// checkout's files (the prompt builder itself imports nothing it needs), imported once, and its `buildPrompt` returned.

import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
/** The main commit whose summary writer is the baseline (origin/main when this branch was brought up to date; the later merge of #1909 does not touch the writer). */
export const BASELINE_REF = "722a9819";
export const BASELINE_FILE = "src/server/projectSummaries.mjs";

/** `git show <ref>:<file>` in this checkout. Throws with the reason when the ref or file is missing (a shallow clone, say). */
export async function gitShow(ref, file, { cwd = ROOT } = {}) {
  try {
    const { stdout } = await run("git", ["show", `${ref}:${file}`], { cwd, maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  } catch (e) {
    throw new Error(`can't read ${file} at ${ref} from git (${String(e?.stderr ?? e?.message ?? e).trim().split("\n")[0]}) — fetch main so that commit is there`);
  }
}

/** The module text with every relative import made absolute against `root` (`../shared/x` → src/shared/x, `./x` → src/server/x). */
export function pointImportsAt(source, root = ROOT) {
  const url = (rel) => pathToFileURL(join(root, rel)).href;
  return source.replace(/(from\s+)"(\.{1,2}\/[^"]+)"/g, (_m, lead, spec) => `${lead}"${spec.startsWith("../") ? url(join("src", spec.slice(3))) : url(join("src/server", spec.slice(2)))}"`);
}

/**
 * Loads main's `buildPrompt` (and its writer version) once.
 * @param {{ref?: string, readSource?: (ref: string, file: string) => Promise<string>, outDir?: string, root?: string, importModule?: (url: string) => Promise<any>}} [deps]
 * @returns {Promise<{ref: string, writerVersion: number|null, buildPrompt: (input: object) => {text: string}}>}
 */
export async function loadBaseline({ ref = BASELINE_REF, readSource = gitShow, outDir = join(HERE, "out"), root = ROOT, importModule = (u) => import(u) } = {}) {
  const source = await readSource(ref, BASELINE_FILE);
  mkdirSync(outDir, { recursive: true });
  const file = join(outDir, `baseline-${ref}.mjs`);
  writeFileSync(file, pointImportsAt(source, root));
  const mod = await importModule(pathToFileURL(file).href);
  if (typeof mod?.buildPrompt !== "function") throw new Error(`the summary writer at ${ref} has no buildPrompt`);
  return { ref, writerVersion: mod.WRITER_VERSION ?? null, buildPrompt: mod.buildPrompt };
}
