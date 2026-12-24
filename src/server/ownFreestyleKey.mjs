// Task machines on the user's own Freestyle account, as the user meets it: the secret `MANTA_FREESTYLE_KEY` is copied to the file the
// coordinator reads (`account.mjs`), and Manta says in its own chat what became of it, each message at most once a day. A
// `workers.json` with its own `keyFile` is today's setting: nothing here touches a file or says anything.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { keyHash } from "../coordinator/machines/account.mjs";
import { openState } from "../coordinator/machines/state.mjs";
import { createMutex, readJsonSync, writeJsonAtomic } from "./jsonStore.mjs";

export const FREESTYLE_SECRET = "MANTA_FREESTYLE_KEY";
const DAY_MS = 86_400_000;
const EVERY_MS = 600_000;

const SAY = {
  connected: [
    "Your Freestyle account is connected. New tasks can run there.",
    "Use a Freestyle account made only for Manta: agents on this server can read this key, and it opens every machine in the account.",
  ],
  unreachable: ["Your Freestyle key works, but machines can't reach this server, so tasks still run here."],
  refused: ["Freestyle refused this key, so tasks run on this server."],
  full: ["Your Freestyle account is at its limit, so new tasks run on this server for now."],
};
const unsaved = (task, until) => `The old Freestyle account still has unsaved work of ${task}, until ${until}. Manta can't reach it with the new key.`;

const jobOf = (runKey) => String(runKey).slice(0, String(runKey).lastIndexOf(":"));
const oneLine = (s) => String(s).replace(/\s+/g, " ").trim();

/** What Manta's chat is given: the lines to repeat are quoted. */
const note = (lines, also = "") => `Tell the user the following now, word for word, as your whole reply, and do nothing else.\n\n${lines.map((l) => `> ${l}`).join("\n")}${also}`;

/**
 * deps: loadSecrets() (throws when unreadable), keyFile, stateFile (what was said), machinesFile (the coordinator's), settings() →
 * the machines' settings in force, publicUrl(), checkKey(key) → "ok" | "refused" | "unknown", records() → the job records,
 * post(text, id) → false when Manta has no chat yet (the same id at every try of one message), limitsNote (told with "connected": how Manta changes the limits).
 */
export function createOwnFreestyleKey({ loadSecrets, keyFile, stateFile, machinesFile, settings, publicUrl, checkKey, records, post, limitsNote = "", now = Date.now, log = (m) => console.warn(m), setTimer = setInterval, clearTimer = clearInterval }) {
  const turn = createMutex();
  let timer = null;

  const load = () => ({ checked: null, due: {}, sent: {}, told: [], ...readJsonSync(stateFile, {}) });
  const save = (s) => writeJsonAtomic(stateFile, JSON.stringify(s));
  const saidToday = (s, kind) => now() - s.sent[kind] < DAY_MS;
  const inForce = () => {
    const s = settings();
    return s?.enabled === true && !s.keyFile;
  };

  function write(key) {
    try {
      if (readFileSync(keyFile, "utf8") === key) return;
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 });
    // (one left behind would keep its own permissions)
    rmSync(`${keyFile}.tmp`, { force: true });
    writeFileSync(`${keyFile}.tmp`, key, { mode: 0o600 });
    renameSync(`${keyFile}.tmp`, keyFile);
  }

  async function say(s, kind, id, lines, also) {
    try {
      if (!(await post(note(lines, also), id))) return false;
    } catch (e) {
      // 409: the id is there already, from a try whose answer was lost
      if (e?.status !== 409) {
        log(`[freestyle-key] Manta couldn't be told (${kind}), tried again later: ${e?.message ?? e}`);
        return false;
      }
    }
    s.sent[kind] = now();
    delete s.due[kind];
    await save(s);
    return true;
  }
  async function sayDue(s) {
    for (const [kind, id] of Object.entries(s.due)) await say(s, kind, id, SAY[kind], kind === "connected" ? limitsNote : "");
  }
  /** A message is waiting until it is said; one already said today is dropped. */
  function queue(s, kind) {
    if (!saidToday(s, kind)) s.due[kind] ||= `msg_${randomBytes(16).toString("hex")}`;
  }

  async function check(s, key) {
    const hash = keyHash(key);
    if (s.checked === hash) return;
    let answer;
    try {
      answer = await checkKey(key);
    } catch {
      answer = "unknown"; // (its error may quote the key)
    }
    if (answer === "unknown") return;
    s.checked = hash;
    s.due = {}; // what waited was about the key before
    queue(s, answer === "refused" ? "refused" : publicUrl() ? "connected" : "unreachable");
    await save(s);
  }

  /** The unsaved work in the files put aside for other accounts, said once. */
  async function leftBehind(s) {
    const left = openState(machinesFile)
      .aside()
      .flatMap(({ hash, data }) => Object.values(data.machines).filter((r) => r.keep && r.deleteAt > now()).map((r) => ({ id: `${hash}:${r.runKey}`, ...r })));
    const told = s.told.filter((id) => left.some((r) => r.id === id));
    const fresh = left.filter((r) => !told.includes(r.id));
    if (!fresh.length || saidToday(s, "left")) return;
    const jobs = await records();
    const lines = fresh.map((r) => {
      const job = jobs.find((j) => j.place?.key && jobOf(j.place.key) === jobOf(r.runKey));
      return unsaved(oneLine(job?.title || job?.name || jobOf(r.runKey)), new Date(r.deleteAt).toISOString().slice(0, 10));
    });
    // the same records, the same id
    const id = `msg_${createHash("sha256").update(fresh.map((r) => r.id).sort().join("\n")).digest("hex").slice(0, 32)}`;
    if (!(await say(s, "left", id, lines))) return;
    s.told = [...told, ...fresh.map((r) => r.id)];
    await save(s);
  }

  /** → the key saved now, "" without one, null when the secrets can't be read. */
  function savedKey() {
    let secrets;
    try {
      secrets = loadSecrets();
    } catch {
      log("[freestyle-key] the secrets store can't be read: the key's copy stays as it is");
      return null;
    }
    return secrets.find((e) => e.scope === "shared" && e.key === FREESTYLE_SECRET)?.value?.trim() ?? "";
  }

  function watch(on) {
    if (on && !timer) {
      timer = setTimer(sync, EVERY_MS);
      timer.unref?.();
    } else if (!on && timer) {
      clearTimer(timer);
      timer = null;
    }
  }

  async function once() {
    if (settings()?.keyFile) return watch(false);
    const key = savedKey();
    if (key === null) return;
    watch(Boolean(key));
    if (!key) {
      rmSync(keyFile, { force: true });
      rmSync(`${keyFile}.used`, { force: true });
      const s = load();
      if (s.checked || Object.keys(s.due).length) await save({ ...s, checked: null, due: {} });
      return;
    }
    write(key);
    if (!inForce()) return;
    const s = load();
    await check(s, key);
    await sayDue(s);
    await leftBehind(s);
  }

  const inTurn = (work) => turn.runExclusive(work).catch((e) => log(`[freestyle-key] ${e?.message ?? e}`));
  const sync = () => inTurn(once);

  return {
    /** Brings the copy in line with the secret and says what is due. Never rejects. */
    sync,
    /** The account said no to the coordinator: `why` is "refused" or "full". */
    refused: (why) =>
      inTurn(async () => {
        if (!inForce() || !savedKey() || !SAY[why]) return;
        const s = load();
        queue(s, why);
        await save(s);
        await sayDue(s);
      }),
  };
}
