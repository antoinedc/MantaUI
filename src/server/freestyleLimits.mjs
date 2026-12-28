// Saving the two Freestyle limits the user sets in Settings → Servers. They live in `workers.json` (`coordinator/runs/settings.mjs`
// reads it again when it changes); this is the only place that writes it: one value, everything else kept.
import { existsSync, readFileSync } from "node:fs";
import { OWN_ACCOUNT } from "../coordinator/runs/settings.mjs";
import { limitError } from "../shared/limits.mjs";
import { createMutex, writeJsonAtomic } from "./jsonStore.mjs";

const UNREADABLE = "Your box’s Freestyle settings file can’t be read, so nothing was changed. Ask Manta to fix it.";
const NO_SETTINGS = "Freestyle isn’t set up on your box. Save your API key first.";

/** `file`: `workers.json`. `keyCopy`: Manta's copy of the saved key, which without a file turns `OWN_ACCOUNT` on. */
export function createFreestyleLimits({ file, keyCopy, log = (line) => console.warn(`[limits] ${line}`) }) {
  const turn = createMutex();

  /** → `{ settings }` in force, `{}` with none, or `{ unreadable }`: what says why. */
  function current() {
    try {
      const settings = JSON.parse(readFileSync(file, "utf8"));
      if (!settings || typeof settings !== "object" || Array.isArray(settings)) return { unreadable: "it holds no settings" };
      return { settings };
    } catch (e) {
      if (e.code !== "ENOENT") return { unreadable: e.message };
      return existsSync(keyCopy) ? { settings: OWN_ACCOUNT } : {};
    }
  }

  return {
    /** → "editable", "unreadable", or undefined when there is nothing to set. */
    state() {
      const now = current();
      return now.unreadable ? "unreadable" : now.settings ? "editable" : undefined;
    },
    /** → `{ ok: true }`, or `{ ok: false, code: "invalid" | "failed", message }` with a sentence that is safe to show. */
    set(key, value) {
      const invalid = limitError(key, value);
      if (invalid) return Promise.resolve({ ok: false, code: "invalid", message: invalid });
      return turn.runExclusive(async () => {
        const now = current();
        if (now.unreadable) {
          log(`${file} can't be read: ${now.unreadable}`);
          return { ok: false, code: "failed", message: UNREADABLE };
        }
        if (!now.settings) return { ok: false, code: "failed", message: NO_SETTINGS };
        try {
          await writeJsonAtomic(file, `${JSON.stringify({ ...now.settings, [key]: value }, null, 2)}\n`, { mode: 0o600 });
        } catch (e) {
          log(`${file} can't be written: ${e?.message ?? e}`);
          const why = e?.code === "ENOSPC" ? "its disk is full" : "it couldn’t write its settings file";
          return { ok: false, code: "failed", message: `Your box didn’t save this: ${why}.` };
        }
        return { ok: true };
      });
    },
  };
}
