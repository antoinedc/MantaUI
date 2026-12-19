// What the manta-claude-max unit tests share (claude-max.test.mjs, claude-max.cachePolicy.test.mjs, request-fingerprint.test.mjs): the
// plugin transpiled under plain Node with the opencode package stubbed, a request as OpenCode builds it, and the fingerprint log reader.
// Not a test file.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transpileTree } from "./ts-loader.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = join(HERE, "..", "..", "docs", "opencode-plugins-v2", "manta-claude-max");

/** The whole plugin (entry + lib) transpiled, the opencode package swapped for a stub so index.ts loads under Node. `load("body")` imports a lib file. */
export async function loadClaudeMax() {
  const tree = await transpileTree(PLUGIN, {
    rewrite: (code) => code.replace(/from\s+["']@opencode\/plugin["']/, `from "${pathToFileURL(join(HERE, "v2-plugin-stub.mjs")).href}"`),
  });
  return { tree, load: (n) => import(pathToFileURL(join(tree.dir, "lib", `${n}.mjs`)).href) };
}

/** A minimal Anthropic Messages request as OpenCode builds it; `headers` are added to the content type. */
export const anthropicRequest = (headers = {}) =>
  new Request("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({
      model: "claude-haiku-5-5",
      system: [{ type: "text", text: "sys" }],
      tools: [{ name: "shell" }],
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    }),
  });

/** Work the fingerprinter's queue off and return the lines it wrote to `dir` (none: an empty list). */
export function fingerprintLines(fingerprinter, dir, file) {
  fingerprinter.flushSync();
  const path = join(dir, file);
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
}
