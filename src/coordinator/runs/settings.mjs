// `workers.json`, the one setting of machines: read again when it changes, never written here. Missing or unreadable = off (null).
import { readFileSync, statSync } from "node:fs";

/** The project's machine recipe, or null when it isn't listed. `projects: "all"` lists every project, with nothing to set up. */
export function recipeOf(settings, projectId) {
  if (!projectId) return null;
  if (settings?.projects === "all") return { setup: "true" };
  return Object.hasOwn(settings?.projects ?? {}, projectId) ? settings.projects[projectId] : null;
}

/** → a reader: the file's content as of now, or null. */
export function createWorkerSettings({ file, log = console.warn }) {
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
    }
    stamp = next;
    return value;
  };
}
