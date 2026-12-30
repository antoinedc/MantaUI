// What an ended task's machine still holds, fetched by the box itself when the normal save failed
// (docs/superpowers/specs/2026-12-29-save-leftovers-from-machines.md, "E, the box fetches it"). Here: when a try is due, when the
// Servers page lists the task, and one try's fetch and checks. `machines.mjs` owns the machine while it runs.
import { readFile } from "node:fs/promises";
import { createGitRunner } from "../../server/gitExec.mjs";
import { KEPT_REF_PREFIX } from "../../shared/saveWork.mjs";
import { createBundles } from "../workers/bundles.mjs";

export const TRIES = 2;
export const TRY_MS = 10 * 60_000;
export const NEXT_TRY_MS = 3_600_000;
export const LISTED_AFTER_MS = 24 * 3_600_000;

/** `rec`: a machine's record. `rec.rescue`: { tries, at (the last try's start), done?: "saved" | "failed" }. */
export const due = (rec, now) =>
  rec.state === "paused" && rec.keep && rec.deleteAt > now && !rec.rescue?.done && (!rec.rescue || (rec.rescue.tries < TRIES && now - rec.rescue.at >= NEXT_TRY_MS));

/** Is a kept machine's task listed as not saved? When the tries are used up, or none could be made for a day. */
export const listed = (rec, now) =>
  rec.rescue?.done ? rec.rescue.done === "failed" : now - (rec.rescue?.at ?? rec.endedAt ?? rec.billing?.since ?? now) >= LISTED_AFTER_MS;

const jobOf = (key) => key.slice(0, key.lastIndexOf(":"));
const attemptOf = (key) => Number(key.slice(key.lastIndexOf(":") + 1));

const SENT = { "saveWork.mjs": new URL("../../shared/saveWork.mjs", import.meta.url), "rescueSave.mjs": new URL("./rescueSave.mjs", import.meta.url) };

/**
 * → `(rec, { signal, limitMs, forMs, ageMs, stillMine })`: one try → { done: false } or { done: true, sha?, commitsElsewhere }. `done`
 * is only a confirmed whole save, or a folder really looked through with nothing left. `commitsElsewhere`: the save holds commits that
 * no branch of the box has, so nothing can start from them yet. Rejects when the try could not be made to the end.
 */
export function createFetcher({ provider, store, tmpRoot, git = createGitRunner({ defaultTimeoutMs: 60_000 }), log }) {
  const bundles = createBundles({ store, repoDir: (run) => run.params.workdir?.localPath, git: createGitRunner({ defaultTimeoutMs: 5 * 60_000 }), log, ...(tmpRoot ? { tmpRoot: () => tmpRoot } : {}) });
  const out = async (dir, ...args) => (await git(["-C", dir, ...args])).stdout.trim();

  return async function fetchLeft(rec, { signal, limitMs, forMs, ageMs, stillMine }) {
    const key = rec.runKey;
    const jobId = jobOf(key);
    const run = store.getRun(key);
    const { localPath: dir, baseSha, branch } = run?.params.workdir ?? {};
    if (!dir || !baseSha) return { done: false };
    const ref = `${KEPT_REF_PREFIX}${jobId}`;
    const had = await out(dir, "for-each-ref", "--format=%(objectname)", ref);
    /** A later round of the task saved something: what is on this machine is older than that. */
    const laterSave = () => {
      for (let n = attemptOf(key) + 1; store.getRun(`${jobId}:${n}`); n++) if (store.getDelivered(`kept:${jobId}:${n}`)) return true;
      return false;
    };
    // also one saved on the box itself, after this task ended
    const newer = async () => had && had !== store.getDelivered(`kept:${key}`) && Number(await out(dir, "log", "-1", "--format=%ct", had)) * 1000 > rec.endedAt;
    // commits the task's result said had not reached the box: accounted for only when the box, or what is saved now, holds them
    const result = store.getResult(key)?.git;
    const unsent = result?.commits > 0 && !result.delivered;
    const holds = (...args) => git(["-C", dir, ...args]).then((r) => args[0] !== "for-each-ref" || Boolean(r.stdout.trim()), () => false);
    const missing = async (sha) => {
      const head = result?.headSha;
      if (!unsent) return false;
      if (!/^[0-9a-f]{40,64}$/.test(head ?? "")) return true;
      return !(await holds("for-each-ref", "--count=1", "--contains", head, "--format=%(refname)")) && !(sha && (await holds("merge-base", "--is-ancestor", head, sha)));
    };
    const files = Object.fromEntries(await Promise.all(Object.entries(SENT).map(async ([name, url]) => [name, await readFile(url)])));

    return provider.fetchWork(rec.vmId, {
      files,
      input: { jobId, attempt: attemptOf(key), baseSha, branch },
      limitMs,
      forMs,
      ageMs,
      signal,
      async receive(report, stream) {
        if (report.looked !== true) return { done: false };
        // (with its own branch gone, or commits it never sent out of sight, a workspace is not one with nothing left)
        if (report.nothing === true) return report.noBranch || (await missing()) ? { done: false } : { done: true, commitsElsewhere: false };
        if (await newer()) return { done: false };
        // only over the state seen before the machine was started: one saved since stays the one follow-ups load
        const { sha } = await bundles.keep(jobId, run, stream, report.sha, () => stillMine() && !laterSave(), undefined, undefined, had);
        // saved in part: what there is is on the box now, and the rest is still only on the machine
        // (the `sha` is given back all the same: whatever else is missing, the folder it came from is never to have it applied)
        if (report.left) return { done: false, sha, left: Number.isInteger(report.left.count) && report.left.count > 0 ? report.left.count : 1 };
        if (report.noBranch || (await missing(sha))) return { done: false, sha };
        const [, head, index] = (await out(dir, "rev-list", "--parents", "-n", "1", sha)).split(" ");
        const [, , ...others] = (await out(dir, "rev-list", "--parents", "-n", "1", index)).split(" ");
        let commitsElsewhere = false;
        for (const commit of [head, ...others]) {
          if (commit === baseSha) continue;
          if (!(await out(dir, "for-each-ref", "--count=1", "--contains", commit, "--format=%(refname)", "refs/heads", "refs/remotes"))) commitsElsewhere = true;
        }
        return { done: true, sha, commitsElsewhere };
      },
    });
  };
}
