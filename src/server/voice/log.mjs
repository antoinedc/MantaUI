// The voice call's text log (spec 2026-12-27-voice-mode-v1.md §5.4): one line per turn in `~/.manta/voice-log/<day>.jsonl`, readable by
// this user only, deleted after 14 days. No audio, no raw service events. The server log gets event names and codes only, never words.
import { appendFile, mkdir, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { statePath } from "../../shared/paths.mjs";

const KEEP_DAYS = 14;
const FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const DAY_MS = 24 * 60 * 60 * 1000;

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * @param {{ dir?: string, now?: () => number, warn?: (line: string) => void, info?: (line: string) => void }} [deps]
 * @returns {{ write(entry: object): Promise<void>, prune(): Promise<void> }}
 */
export function createVoiceLog({ dir = statePath("voice-log"), now = Date.now, warn = (l) => console.warn(l), info = (l) => console.log(l) } = {}) {
  let tail = Promise.resolve();
  let prunedDay = null;

  async function deleteOld(today) {
    const oldest = dayOf(Date.parse(today) - (KEEP_DAYS - 1) * DAY_MS);
    for (const name of await readdir(dir)) {
      const day = FILE.exec(name)?.[1];
      if (day && day < oldest) await unlink(join(dir, name));
    }
  }

  return {
    /** The same deletion without a call to log (at server start and daily). Creates nothing. */
    async prune() {
      try {
        await deleteOld(dayOf(now()));
      } catch (e) {
        if (e?.code !== "ENOENT") warn(`[voice] couldn't delete old voice log files: ${e?.code ?? "error"}`);
      }
    },
    write(entry) {
      const at = now();
      info(`[voice] ${[entry.event, entry.result, entry.code, entry.error, entry.command, entry.billedSeconds !== undefined ? `${entry.billedSeconds}s` : null].filter(Boolean).join(" ")}`);
      tail = tail.then(async () => {
        try {
          const day = dayOf(at);
          await mkdir(dir, { recursive: true, mode: 0o700 });
          await appendFile(join(dir, `${day}.jsonl`), `${JSON.stringify({ at: new Date(at).toISOString(), ...entry })}\n`, { mode: 0o600 });
          if (prunedDay !== day) {
            prunedDay = day;
            await deleteOld(day);
          }
        } catch (e) {
          // the call goes on; the failure is said, without the words
          warn(`[voice] couldn't write the voice log: ${e?.code ?? "error"}`);
        }
      });
      return tail;
    },
  };
}
