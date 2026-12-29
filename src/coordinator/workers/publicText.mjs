// What is looked for in everything that goes to a machine: the stored secret values, less those that are public text. A value that
// also stands in the OpenCode program (a region's name saved as a secret) blocks no file.
import { createReadStream } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { defaultSecretValues } from "../../server/knowledge/secretScan.mjs";

export const opencodeProgram = () => process.env.MANTA_OPENCODE_BIN || join(homedir(), ".opencode/bin/opencode");

/** → those of `values` that the file at `path` holds; read once, in pieces. */
async function held(path, values) {
  const needles = values.map((v) => [v, Buffer.from(v)]);
  const keep = Math.max(0, ...needles.map(([, n]) => n.length - 1));
  const found = new Set();
  let tail = Buffer.alloc(0);
  for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 })) {
    const piece = Buffer.concat([tail, chunk]);
    for (const [value, needle] of needles) if (!found.has(value) && piece.includes(needle)) found.add(value);
    tail = piece.subarray(Math.max(0, piece.length - keep));
  }
  return found;
}

/**
 * → { ready(), values() }. `ready` looks the stored values up in the program; `values` is what to search for, at this moment. A value
 * not looked up yet counts as a secret, and so does every value when the program can't be read.
 */
export function createMachineValues({ program = opencodeProgram(), read = defaultSecretValues, log = () => {} } = {}) {
  const known = new Map(); // value → is it in the program
  return {
    values: () => read().filter((v) => known.get(v) !== true),
    async ready() {
      let fresh;
      try {
        fresh = read().filter((v) => !known.has(v));
      } catch {
        return; // `values` throws the same, and nothing is sent
      }
      if (!fresh.length) return;
      try {
        const found = await held(program, fresh);
        for (const value of fresh) known.set(value, found.has(value));
      } catch (e) {
        log("warn", `the OpenCode program can't be read (${e.code ?? e.message}): every stored value counts as a secret`);
      }
    },
  };
}
