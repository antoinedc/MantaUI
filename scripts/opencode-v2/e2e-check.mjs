// What the e2e probes share: the pass / fail lines they print, and the OpenCode config a box has. Not a test file.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { mergeV2Config } from "../../src/server/upgradeV2Prepare.mjs";

/** Write the config Manta merges on a box into a sandbox's `env`, with the model at `mockUrl` and every tool allowed. */
export function writeMantaConfig(env, mockUrl) {
  const config = { ...JSON.parse(mergeV2Config("").text), provider: { anthropic: { options: { baseURL: `${mockUrl}/v1`, apiKey: "mock" } } }, permission: { "*": "allow" } };
  delete config.instructions;
  writeFileSync(join(env.XDG_CONFIG_HOME, "opencode", "opencode.jsonc"), JSON.stringify(config));
}

/** `{ results, check }`: `check(name, ok, detail)` prints one line, with the detail (cut to `max`) under a failure, or beside every line with `always`. */
export function createCheck({ max = 900, always = false } = {}) {
  const results = [];
  const check = (name, ok, detail = "") => {
    results.push({ name, ok: !!ok });
    const shown = detail && (always || !ok) ? String(detail).slice(0, max) : "";
    console.log(`${ok ? "  ok " : "FAIL "} ${name}${shown ? (always ? `  [${shown}]` : `\n       ${shown}`) : ""}`);
  };
  return { results, check };
}
