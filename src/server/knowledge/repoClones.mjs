// repoClones.mjs — keeps the repository writer's clones (`<store>/.repos/<slug>`) from growing for ever.
//
// A clone is a cache: `ensureClone` (repoWriter.mjs) clones again whenever it is missing, and everything that
// matters (the hand-edit baseline, the PR record) lives in state.sqlite and on the forge, so removing one only
// costs a fresh clone on the next write. Three rules, in this order:
//   1. unreferenced  no project writes to its repository any more (not registered, or no outward mode);
//   2. idle          not fetched for CLONE_MAX_AGE_MS. An outward project is fetched at least at every weekly
//                    tidy-up (TIDY_EVERY_MS, held back by at most 48 h), so a clone idle for 30 days is no
//                    longer being used, with three weekly cycles of slack;
//   3. over-size     what is left is bounded by CLONES_MAX_BYTES: the least recently used goes first.
// A clone that is in use (`isBusy`) is never removed; it still counts towards the total. Each removal runs
// through the project's lock (`exclusive`), so it can't race a write that starts meanwhile.
//
// "Last used" is the newer of the clone's FETCH_HEAD and the folder itself: every use fetches first.

import { lstat, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { effectiveFor } from "./settings.mjs";

export const CLONE_MAX_AGE_MS = 30 * 24 * 3600 * 1000;
export const CLONES_MAX_BYTES = 512 * 1024 * 1024;

const mtimeOf = (path) => stat(path).then((s) => s.mtimeMs, () => 0);
const lastUsedAt = async (path) => Math.max(await mtimeOf(path), await mtimeOf(join(path, ".git", "FETCH_HEAD")));
const mib = (bytes) => `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
const day = (ms) => new Date(ms).toISOString().slice(0, 10);

/** The slugs of the projects whose repository the box writes to: registered, with an outward mode configured (no network: the setting, not the forge's access answer). */
export async function outwardProjectSlugs({ settings, registry }) {
  const s = await settings.get();
  const outward = (slug) => ["pull-request", "direct"].includes(effectiveFor(s, slug).repoRules);
  return new Set((await registry.list()).filter((p) => outward(p.slug)).map((p) => p.slug));
}

/** Bytes on disk under `path` (allocated blocks, links not followed). */
async function diskUsage(path) {
  // A clone in use changes while it is measured (git's temporary files): what vanished meanwhile counts as nothing.
  const gone = (e) => {
    if (e?.code === "ENOENT") return null;
    throw e;
  };
  const here = await lstat(path).catch(gone);
  const entries = await readdir(path, { withFileTypes: true }).catch(gone);
  if (!here || !entries) return 0;
  let total = here.blocks * 512;
  for (const entry of entries) {
    const p = join(path, entry.name);
    if (entry.isDirectory()) total += await diskUsage(p);
    else total += ((await lstat(p).catch(gone))?.blocks ?? 0) * 512;
  }
  return total;
}

/**
 * @param {object} o
 * @param {string} o.reposDir                          `<store>/.repos`
 * @param {() => Promise<Set<string>>} o.referenced    slugs a project still writes to (a throw aborts the run: nothing is removed)
 * @param {(slug: string) => boolean} [o.isBusy]       a write, sync or revert holds the clone
 * @param {(slug: string, fn: () => Promise<any>) => Promise<any>} [o.exclusive]  runs `fn` under the project's lock
 * @param {(path: string) => Promise<void>} [o.remove]
 * @returns {Promise<{removed: {slug: string, reason: string, bytes: number}[], errors: {slug: string, error: string}[], totalBytes: number}>}
 */
export async function collectRepoClones({ reposDir, referenced, isBusy = () => false, exclusive = (_slug, fn) => fn(), remove = (p) => rm(p, { recursive: true, force: true }), now = Date.now, maxAgeMs = CLONE_MAX_AGE_MS, maxBytes = CLONES_MAX_BYTES, log = console.warn } = {}) {
  let entries;
  try {
    entries = await readdir(reposDir, { withFileTypes: true });
  } catch (e) {
    if (e?.code === "ENOENT") return { removed: [], errors: [], totalBytes: 0 };
    throw e;
  }
  const live = await referenced();
  const clones = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const path = join(reposDir, e.name);
    clones.push({ slug: e.name, path, lastUsed: await lastUsedAt(path), bytes: await diskUsage(path) });
  }

  const removed = [];
  const errors = [];
  let totalBytes = clones.reduce((n, c) => n + c.bytes, 0);
  const drop = (c, reason) =>
    exclusive(c.slug, async () => {
      if (reason === "idle" && now() - (await lastUsedAt(c.path)) <= maxAgeMs) return; // used while it waited for the lock
      try {
        await remove(c.path);
      } catch (err) {
        log(`[knowledge] couldn't remove repository clone ${c.slug}: ${err?.message ?? err}`);
        errors.push({ slug: c.slug, error: String(err?.message ?? err) });
        return;
      }
      log(`[knowledge] removed repository clone ${c.slug} (${reason}, ${mib(c.bytes)}, last used ${day(c.lastUsed)})`);
      removed.push({ slug: c.slug, reason, bytes: c.bytes });
      totalBytes -= c.bytes;
      c.gone = true;
    });

  for (const c of clones) {
    if (isBusy(c.slug)) continue;
    if (!live.has(c.slug)) await drop(c, "unreferenced");
    else if (now() - c.lastUsed > maxAgeMs) await drop(c, "idle");
  }
  for (const c of clones.filter((x) => !x.gone).sort((a, b) => a.lastUsed - b.lastUsed)) {
    if (totalBytes <= maxBytes) break;
    if (!isBusy(c.slug)) await drop(c, "over-size");
  }
  return { removed, errors, totalBytes };
}
