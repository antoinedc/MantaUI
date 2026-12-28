// Whether the account takes a task now. What it refused pauses it, in memory only, and without a key nothing is asked of it.
//
// Without a `keyFile` written by hand, `usedFile` is the key in use: a changed `keyFile` takes its place only once the new account
// has been asked for the recorded machines. Another account's file of machines is put aside, never dropped. A `keyFile` written by
// hand is read at each call, as before: `machines.mjs` keeps the records of an earlier key (`stamp`).
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const PAUSE_MS = { refused: 3_600_000, full: 600_000 };

/** What names a key in the state file and in the names of the files put aside. */
export const keyHash = (key) => createHash("sha256").update(key).digest("hex").slice(0, 8);

export function createAccount({ keyFile, usedFile, state, refusal, listWith, idle, changed = () => {}, onRefused = () => {}, now = Date.now, log = () => {} }) {
  const own = Boolean(usedFile);
  let held = null; // the key in use, with `usedFile`
  let waiting = false; // another account's key is there, and a machine of the old one is still running
  let pause = null; // { why, until, hash }
  let settling = null;

  function read(file) {
    try {
      return readFileSync(file, "utf8").trim() || null;
    } catch (e) {
      if (e.code !== "ENOENT") log("error", `the key file ${file} can't be read (${e.code})`);
      return null;
    }
  }
  function keep(key) {
    if (read(usedFile) === key) return;
    mkdirSync(dirname(usedFile), { recursive: true, mode: 0o700 });
    writeFileSync(`${usedFile}.tmp`, key, { mode: 0o600 });
    renameSync(`${usedFile}.tmp`, usedFile);
  }
  function use(key) {
    if (state.data.keyHash !== keyHash(key)) {
      state.data.keyHash = keyHash(key);
      state.save();
      pause = null;
      changed();
    }
    held = key;
    waiting = false;
    keep(key);
  }
  /** → what `keyFile` says now, or null. With `usedFile`, the key in use follows. */
  function look() {
    const key = read(keyFile);
    if (!own) return key;
    if (!key) {
      held = null;
      waiting = false;
      rmSync(usedFile, { force: true });
      return null;
    }
    // machines recorded under a `keyFile` written by hand, before this copy: their stamp says which key's they are
    const first = !state.data.keyHash && Object.values(state.data.machines)[0];
    if (first) state.data.keyHash = first.account ?? "00000000";
    if (!state.data.keyHash || keyHash(key) === state.data.keyHash) {
      use(key);
    } else if (!held) {
      const used = read(usedFile); // from before a restart
      if (used && keyHash(used) === state.data.keyHash) held = used;
    }
    return key;
  }
  const refused = async (key) => listWith(key).then(() => false, (e) => refusal(e) === "refused");

  async function settleNow() {
    const key = look();
    if (!key || keyHash(key) === state.data.keyHash) return;
    let there;
    try {
      there = await listWith(key);
    } catch (e) {
      return void log("warn", `the new key can't be checked, so the one in use stays: ${e.message}`);
    }
    if (read(keyFile) !== key) return; // changed again meanwhile
    const names = new Set(there.flatMap((m) => [m.id, m.name]));
    const holds = (data) => Object.values(data.machines).some((r) => names.has(r.vmId) || names.has(r.slug));
    if (holds(state.data)) return use(key);
    const aside = state.aside();
    const back = aside.find((a) => a.hash === keyHash(key)) ?? aside.find((a) => holds(a.data));
    if (!back && !Object.keys(state.data.machines).length) return use(key);
    // another account: the old one's running machines end first, unless it can't be asked for them any more
    if (held && !idle() && !(await refused(held))) return void (waiting = true);
    state.switchTo(back?.hash, keyHash(key));
    log("warn", "the key is another account's: the machines of the old one are put aside and go by their own timers");
    pause = null;
    changed();
    use(key);
  }

  return {
    /** The key to call with. Only with `usedFile`. */
    key() {
      if (!look()) throw new Error("there is no key for the account");
      if (!held) throw new Error("the changed key is not checked yet");
      return held;
    },
    /** Takes a changed key into use when it can be. */
    settle() {
      if (!own) return;
      settling ??= settleNow().finally(() => (settling = null));
      return settling;
    },
    /** → why no task may be made a machine now, or null: "no-key", "switching", "refused", "full". */
    blocked() {
      let hash = null;
      if (keyFile) {
        const key = look();
        if (!key) return "no-key";
        if (own && (!held || waiting)) return "switching";
        hash = keyHash(own ? held : key);
      }
      return pause && now() < pause.until && pause.hash === hash ? pause.why : null;
    },
    /** While it is paused: when a task is next tried. */
    pausedUntil: () => pause?.until,
    /** A call for a machine or an image failed. */
    refused(error) {
      const why = refusal(error);
      if (!PAUSE_MS[why]) return; // "busy" (a user's own server) says nothing about the next task
      const key = own ? held : keyFile && read(keyFile);
      pause = { why, until: now() + PAUSE_MS[why], hash: key ? keyHash(key) : null };
      log("warn", `the account takes no task for ${PAUSE_MS[why] / 60_000} minutes: ${why}`);
      onRefused(why);
    },
    /** What a machine's record is stamped with, for a key file written by hand. */
    stamp() {
      const key = !own && keyFile ? read(keyFile) : null;
      return key ? keyHash(key) : null;
    },
  };
}
