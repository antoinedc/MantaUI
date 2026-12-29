// The voice call's text log (spec 2026-12-27-voice-mode-v1.md §5.4): one line per turn in `~/.manta/voice-log/<day>.jsonl`, readable by
// this user only, deleted after 14 days. No audio, no raw service events. The server log gets event names and codes only, never words.
// The times of a call (`createTimings`) go in the same file: numbers, codes and ids only.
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

const QUIET_MS = 500; // the window says `played` after this long with nothing left to play (voice-worklets.js)
const BYTES_PER_MS = 48; // 16-bit mono at 24 kHz
const ANSWERS = { answer: "full", partial: "partial" };

/**
 * The times of one call. One `sound` line per sentence Manta was given to say, and the `turn` line, written when the first sound of its
 * answer starts, or when the desk says the turn is over without one (`write`).
 *
 * A sentence is `{ id, kind, turn }`; `turn` is what `turn()` gave, or null (news). The desk says when audio of a sentence goes to the
 * window (`audio`), when the service is done with it (`done`), when the window has played everything (`played`), when what plays is cut
 * (`interrupt`) and when a sentence is given up (`drop`).
 */
export function createTimings({ clock, log, billed }) {
  const open = new Set(); // turns whose line isn't written
  const sounding = []; // sentences sent to the window whose end isn't known, in the order sent

  const computedEnd = (line) => line.firstAt + Math.round(line.bytes / BYTES_PER_MS);

  /** Silence starts: for every turn still waiting, from `at` or the end of its words. */
  const quietFrom = (at) => {
    for (const turn of open) if (turn.quietSince === null) turn.quietSince = Math.max(at, turn.endAt);
  };

  const closeGap = (turn) => {
    if (turn.quietSince === null) return;
    turn.silenceMs = Math.max(turn.silenceMs, clock.now() - turn.quietSince);
    turn.quietSince = null;
  };

  function write(turn, more = {}) {
    if (!open.delete(turn) || !turn.entry) return;
    closeGap(turn);
    log({
      ...turn.entry, said: turn.entry.said ?? turn.lines.join(" "), resultMs: turn.entry.resultMs ?? clock.now() - turn.endAt,
      answerMs: turn.answerMs, silenceMs: turn.silenceMs, answered: turn.answered, billedSeconds: billed(), ...more,
    });
  }

  function end(line, at, cut) {
    line.logged = true;
    const since = (ms) => (line.turn && line.firstAt !== undefined ? ms - line.turn.endAt : null);
    log({ event: "sound", turn: line.turn?.id ?? null, say: line.id, kind: line.kind, firstSoundMs: since(line.firstAt), endMs: since(at), cut });
  }

  const remove = (line) => {
    const i = sounding.indexOf(line);
    if (i >= 0) sounding.splice(i, 1);
  };

  return {
    write,
    open: () => [...open],
    /** A turn whose words ended now. `playing`: the window may still be playing. */
    turn(id, playing) {
      const endAt = clock.now();
      const turn = { id, endAt, entry: null, lines: [], quietSince: playing ? null : endAt, silenceMs: 0, answerMs: null, answered: "none", over: false };
      open.add(turn);
      return turn;
    },
    /** `silent`: the window had nothing to play before this. */
    audio(line, bytes, silent) {
      if (line.logged) return;
      if (silent) for (const turn of open) closeGap(turn);
      line.playedAt = null;
      if (line.firstAt !== undefined) return void (line.bytes += bytes);
      line.firstAt = clock.now();
      line.bytes = bytes;
      sounding.push(line);
      const turn = line.turn;
      if (turn && ANSWERS[line.kind] && turn.answered === "none") {
        turn.answered = ANSWERS[line.kind];
        turn.answerMs = line.firstAt - turn.endAt;
        write(turn);
      }
    },
    done(line) {
      if (line.logged) return;
      if (line.firstAt === undefined) return end(line, undefined, null);
      line.done = true;
      if (line.playedAt != null) {
        remove(line);
        end(line, line.playedAt, null);
      }
    },
    played() {
      const at = clock.now() - QUIET_MS;
      for (const line of [...sounding]) {
        if (!line.done) {
          line.playedAt = at;
          continue;
        }
        const last = line === sounding.at(-1);
        remove(line);
        end(line, last ? at : computedEnd(line), null);
      }
      quietFrom(at);
    },
    /** What the window holds is dropped. `cut`: "speech" | "typed" | "stop" | "ended". Returns the sentences that were cut. */
    interrupt(cut) {
      const now = clock.now();
      const stopped = [];
      for (const line of sounding.splice(0)) {
        const played = line.done && computedEnd(line) <= now;
        if (!played) stopped.push(line);
        end(line, played ? computedEnd(line) : now, played ? null : cut);
      }
      quietFrom(now);
      return stopped;
    },
    /** This sentence alone is given up. */
    drop(line, cut) {
      if (line.logged) return;
      remove(line);
      end(line, line.firstAt === undefined ? undefined : clock.now(), cut);
    },
  };
}
