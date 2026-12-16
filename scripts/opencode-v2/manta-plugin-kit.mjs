// Shared by the tests of the `manta` V2 plugin (docs/opencode-plugins-v2/manta): transpile its TypeScript once into a temp dir, with the
// OpenCode plugin package swapped for a stub, and import files from the result. `tree.cleanup()` removes the temp dir.
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transpileTree } from "./ts-loader.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const MANTA_DIR = join(HERE, "..", "..", "docs", "opencode-plugins-v2", "manta");
const stub = (code) => code.replace(/from\s+["']@opencode\/plugin["']/, `from "${pathToFileURL(join(HERE, "v2-plugin-stub.mjs")).href}"`);

export async function loadMantaPlugin() {
  const tree = await transpileTree(MANTA_DIR, { rewrite: stub });
  return { tree, imp: (rel) => import(pathToFileURL(join(tree.dir, rel)).href) };
}
