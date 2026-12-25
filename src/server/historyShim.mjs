// historyShim.mjs — boxes installed before `manta history` have a `~/.local/bin/manta` shim (written by install.sh) that knows only
// `pair`. The server adds the command at start, so an update is all it takes. A shim that isn't install.sh's is left alone.

import { readFile, rename, writeFile } from "node:fs/promises";

const MARK = "# manta — thin CLI shim dropped by install.sh.";
const PAIR = '  pair) exec "$NODE" "$MANTA_HOME/scripts/manta-pair.mjs" ;;\n';
export const HISTORY_CASE = '  history) shift; exec "$NODE" "$MANTA_HOME/src/server/historyCli.mjs" "$@" ;;\n';

/** "added", or "unchanged" (no shim, not ours, edited, or it has the command). Throws when it can't be read or written. */
export async function ensureHistoryCommand(shimPath) {
  let text;
  try {
    text = await readFile(shimPath, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return "unchanged";
    throw e;
  }
  if (!text.includes(MARK) || !text.includes(PAIR) || text.includes("  history)")) return "unchanged";
  const next = text.replace(PAIR, () => PAIR + HISTORY_CASE);
  await writeFile(`${shimPath}.new`, next, { mode: 0o755 });
  await rename(`${shimPath}.new`, shimPath);
  return "added";
}
