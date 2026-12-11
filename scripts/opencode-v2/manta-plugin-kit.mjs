// What the `manta` V2 plugin's unit tests share (lead-plugin.test.mjs, knowledge-plugin.test.mjs, topic-tools.test.mjs): the plugin transpiled under plain Node
// with the opencode package stubbed, and a minimal plugin context that records the hooks the plugin registers. Not a test file.

import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transpileTree } from "./ts-loader.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const MANTA_DIR = join(HERE, "..", "..", "docs", "opencode-plugins-v2", "manta");
const stub = (code) =>
  code.replace(/from\s+["']@opencode\/plugin["']/, `from "${pathToFileURL(join(HERE, "v2-plugin-stub.mjs")).href}"`);

/** Point the plugin at a fake box with `token`, transpile it, and return `{ tree, imp }` (`imp("lib/lead.mjs")` imports a transpiled file). */
export async function loadManta(token) {
  process.env.MANTA_SERVER_URL = "http://manta.test";
  process.env.MANTA_BOX_TOKEN = token;
  const tree = await transpileTree(MANTA_DIR, { rewrite: stub });
  return { tree, imp: (rel) => import(pathToFileURL(join(tree.dir, rel)).href) };
}

/** A plugin context: `hooks[kind]` holds what was registered, `events` is what the plugin's event stream yields. */
export function pluginCtx(events = []) {
  const hooks = {};
  return {
    hooks,
    location: { directory: "/work/proj" },
    tool: { transform: async (cb) => cb({ add() {}, update() {} }) },
    session: { hook: async (kind, fn, opts) => void (hooks[kind] = { fn, opts }) },
    event: {
      subscribe: () =>
        (async function* () {
          for (const e of events) yield e;
        })(),
    },
  };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** The system block the claude-max plugin puts first, which the manta plugin appends after. */
export const IDENTITY = { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." };

/** Give every test the real `fetch` back after it (tests replace `globalThis.fetch` with a fake box). */
export function restoreFetchAfterEach(afterEach) {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
}

// a fake box: every fetch is recorded in the returned `calls` and answered with `status` and the JSON `body` ("throw" refuses the connection)
export function serveJson(status, body) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ method: init.method, path: new URL(String(url)).pathname, headers: { ...init.headers }, body: init.body ? JSON.parse(init.body) : undefined });
    if (status === "throw") throw new Error("ECONNREFUSED");
    return new Response(JSON.stringify(body), { status });
  };
  return calls;
}
