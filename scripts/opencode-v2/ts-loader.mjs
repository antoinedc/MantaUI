// Load TypeScript sources under plain Node (any version — CI runs Node 20, which
// has no type stripping). The V2 plugin pack is TypeScript and the V1 tools it
// must mirror are TypeScript; tests transpile both into a throwaway dir with the
// `typescript` package already in devDependencies, rewriting relative `.ts`
// specifiers to `.mjs` and swapping the opencode package imports for stubs.

import { rmSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

export function transpile(code) {
  const out = ts.transpileModule(code, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      isolatedModules: true,
    },
  }).outputText;
  // `./x.ts` → `./x.mjs`; bare `./manta-auth` (V1 style, extensionless) → `./manta-auth.mjs`.
  return out.replace(
    /(from\s+["'])(\.{1,2}\/[^"']+?)(?:\.ts)?(["'])/g,
    (_m, a, spec, c) => `${a}${spec.endsWith(".mjs") ? spec : `${spec}.mjs`}${c}`,
  );
}

async function walk(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p)));
    else out.push(p);
  }
  return out;
}

// The other two plugins import the plugin-load probe from the `manta` plugin's directory (`../manta/lib/loadProbe.ts`, loaded dynamically).
// A tree transpiled alone has no sibling plugin, so that one specifier is pointed at a transpiled copy of the probe (one per test process).
const PROBE_SPECIFIER = "../manta/lib/loadProbe.ts";
const PROBE_SOURCE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "docs", "opencode-plugins-v2", "manta", "lib", "loadProbe.ts");
let probeUrl;
async function probeModuleUrl() {
  if (!probeUrl) {
    const dir = await mkdtemp(join(tmpdir(), "manta-probe-"));
    process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
    const dest = join(dir, "loadProbe.mjs");
    await writeFile(dest, transpile(await readFile(PROBE_SOURCE, "utf8")));
    probeUrl = pathToFileURL(dest).href;
  }
  return probeUrl;
}

/**
 * Transpile every `.ts` file under `srcDir` into a fresh temp dir, preserving
 * layout. `rewrite(code, file)` may adjust the TS source first (e.g. to stub an
 * import). Returns `{ dir, cleanup }`.
 */
export async function transpileTree(srcDir, { rewrite = (c) => c, files } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "manta-ts-"));
  const sources = files ?? (await walk(srcDir)).filter((f) => /\.(ts|mjs)$/.test(f) && !/\.test\./.test(f)); // (a plugin may ship plain `.mjs` the server shares)
  for (const f of sources) {
    const rel = relative(srcDir, f).replace(/\.ts$/, ".mjs");
    const dest = join(dir, rel);
    await mkdir(dirname(dest), { recursive: true });
    let out = transpile(rewrite(await readFile(f, "utf8"), f));
    if (out.includes(PROBE_SPECIFIER)) out = out.replaceAll(PROBE_SPECIFIER, await probeModuleUrl());
    await writeFile(dest, out);
  }
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}
