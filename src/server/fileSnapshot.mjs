// fileSnapshot.mjs — a parsed, SHARED, read-only snapshot of a JSON store file.
// (stub — replaced below)
import { readFileSync } from "node:fs";

export function createFileSnapshotCache({ parse = JSON.parse, readText = (p) => readFileSync(p, "utf-8") } = {}) {
  const stats = { reads: 0, hits: 0 };
  return {
    stats,
    get(path, fallback) {
      stats.reads++;
      try {
        return parse(readText(path));
      } catch {
        return fallback;
      }
    },
    invalidate() {},
  };
}
export const deepFreeze = (v) => v;
