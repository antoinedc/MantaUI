// `workers.json`, the one setting of machines: read again when it changes, never written here (`server/freestyleLimits.mjs`
// writes the two limits the user sets). Missing or unreadable = off (null).
import { readFileSync, statSync } from "node:fs";

/** The project's machine recipe, or null when it isn't listed. `projects: "all"` lists every project, with nothing to set up. */
export function recipeOf(settings, projectId) {
  if (!projectId) return null;
  if (settings?.projects === "all") return { setup: "true" };
  return Object.hasOwn(settings?.projects ?? {}, projectId) ? settings.projects[projectId] : null;
}

/** What a saved key turns on without a `workers.json` (`src/server/ownFreestyleKey.mjs`). */
export const OWN_ACCOUNT = Object.freeze({ enabled: true, projects: "all", agents: "all", maxMachines: 5, dailyUsd: 5 });

/** → a reader: the file's content as of now, or null. `absent()`: what there is without a file. */
export function createWorkerSettings({ file, absent = () => null, log = console.warn }) {
  let stamp = null;
  let value = null;
  return () => {
    let next = null;
    try {
      const s = statSync(file);
      next = `${s.ino}:${s.size}:${s.mtimeMs}`;
      if (next === stamp) return value;
      value = JSON.parse(readFileSync(file, "utf8"));
    } catch (e) {
      value = null;
      if (e.code !== "ENOENT") log(`[workers] ${file} can't be read, so machines are off: ${e.message}`);
      else {
        stamp = null;
        return absent();
      }
    }
    stamp = next;
    return value;
  };
}
