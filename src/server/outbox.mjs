// Agent → device artifact mailbox (mobile + desktop).
//
// The box (server IS the box) keeps a durable, workspace-linked mailbox of
// files the remote AI sends the user. The AI drops a file under
// ~/.manta-outbox/<sessionID>/ (its opencode session id — the workspace) via
// the `send_file` tool (or the inline-media tools); a local scanner surfaces
// it to connected devices as an `agentFile` bus event (the "AI sent you a
// file" toast). Detection is a plain local `readdir`.
//
// Durability semantics (reconciled with the old one-shot mailbox):
//   - WORKSPACE-LINKED: files live in a subdir named by the opencode session
//     id, so the Artifacts panel shows each conversation only its own files.
//   - TTL: a file expires `DEFAULT_TTL_MS` (7 days) after it appears and is
//     swept by `expireArtifacts`. It is NOT deleted on download, so it can be
//     retrieved any number of times until then — both the artifacts panel's
//     download (/api/peek) and /api/download leave the source in place.
//   - The arrival toast (`agentFile`) still fires on new files.

import { readdir, stat } from "node:fs/promises";
import { join, basename } from "node:path";
import { outboxRoot as defaultOutboxRoot } from "../shared/paths.mjs";
import * as homeFs from "./homeFs.mjs";
import { copyOpened, openSendable } from "./sendableFile.mjs";
import { startPoller, sweepTimer } from "./startPoller.mjs";

const POLL_MS = 3000;
// Default tenure of a pushed artifact (7 days). Overridable per push via
// `send_file` ttlHours; `ttlHours === 0` means "never expires".
export const DEFAULT_TTL_MS = 7 * 24 * 3600 * 1000;
export const SWEEP_MS = 5 * 60 * 1000;

function resolveExpiry(ttlHours, mtime) {
  if (ttlHours === 0) return null;
  const ttl =
    typeof ttlHours === "number" && Number.isFinite(ttlHours) && ttlHours > 0
      ? ttlHours * 3600 * 1000
      : DEFAULT_TTL_MS;
  return mtime + ttl;
}

// Per-file metadata sidecar. `send_file` stamps the calling opencode message id
// (and any per-push TTL override) here so `listOutbox` can surface it without
// nesting the file (nesting would make it invisible to the panel and immune to
// the sweep). The sidecar is always beside the file it describes.
export function sidecarPath(filePath) {
  return `${filePath}.manta.json`;
}

// "Is this a sidecar file?" — used by BOTH listOutbox and expireArtifacts so
// sidecars never surface as artifacts and never survive the deletion of their
// file. The single source of truth for the suffix.
export function isSidecar(name) {
  return typeof name === "string" && name.endsWith(".manta.json");
}

// Best-effort, never throws. Missing / empty / corrupt → "no metadata",
// identical to a file that predates the sidecar.
async function readSidecar(path) {
  try {
    const raw = await homeFs.readFile(path, "utf-8");
    const meta = raw ? JSON.parse(raw) : null;
    return meta && typeof meta === "object" ? meta : {};
  } catch {
    return {};
  }
}

// Best-effort, never throws.
async function writeSidecar(path, meta) {
  try {
    await homeFs.writeFile(path, JSON.stringify(meta));
  } catch {
    /* non-fatal — the push still succeeds, metadata is lost */
  }
}

// List the artifact mailbox. Each row is { path, name, size, sessionID, mtime,
// expiresAt }. `sessionID` is the subdir name — the workspace the file belongs
// to — or null for a loose root file (the old bare `cp` flow). When `sessionID`
// is passed, only that workspace's files are returned (loose root files are
// not workspace-linked and are omitted).
export async function listOutbox(root = defaultOutboxRoot(), { sessionID } = {}) {
  const out = [];
  let topEntries;
  try {
    topEntries = await readdir(root, { withFileTypes: true });
  } catch {
    return out; // ENOENT etc. — mailbox not created yet.
  }
  const now = Date.now();
  for (const ent of topEntries) {
    const full = join(root, ent.name);
    if (ent.isFile()) {
      if (sessionID != null && sessionID !== "") continue;
      if (isSidecar(ent.name)) continue;
      out.push(await statRow(full, ent.name, null, now));
    } else if (ent.isDirectory()) {
      if (sessionID != null && ent.name !== sessionID) continue;
      let subEntries;
      try {
        subEntries = await readdir(full, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const sub of subEntries) {
        if (!sub.isFile()) continue;
        if (isSidecar(sub.name)) continue;
        out.push(await statRow(join(full, sub.name), sub.name, ent.name, now));
      }
    }
  }
  return out;
}

async function statRow(path, name, sessionID, now) {
  try {
    const st = await stat(path);
    const meta = await readSidecar(sidecarPath(path));
    const expiresAt = "expiresAt" in meta ? meta.expiresAt : resolveExpiry(null, st.mtimeMs, now);
    return {
      path,
      name,
      size: st.size,
      sessionID,
      mtime: st.mtimeMs,
      expiresAt,
      messageID:
        typeof meta.messageID === "string" && meta.messageID ? meta.messageID : null,
      media: meta.media === true,
      announce: meta.announce === true,
      announcedAt: typeof meta.announcedAt === "number" ? meta.announcedAt : null,
    };
  } catch {
    return {
      path,
      name,
      size: 0,
      sessionID,
      mtime: 0,
      expiresAt: null,
      messageID: null,
      media: false,
      announce: false,
      announcedAt: null,
    };
  }
}

// Copy a local file into the workspace-linked mailbox and return its row. The
// source is NOT removed (the push is a copy; the AI keeps its working copy). `name`: the file name the person sees, when the copy is read from
// another path than the one the sender named (a resolved symlink). `readFrom`: where the bytes are, when `filePath` is a path on a task's machine.
// Used by the `send_file` tool via POST /api/outbox/push.
export async function pushArtifact(
  filePath,
  sessionID,
  { root = defaultOutboxRoot(), ttlHours, messageID, callID, media, announce, deliveryCapture, name, readFrom } = {},
) {
  if (!sessionID || typeof sessionID !== "string" || !sessionID.trim()) {
    return { ok: false, error: "sessionID is required" };
  }
  // it names a folder of the mailbox
  if (sessionID === "." || sessionID === ".." || /[/\\\0]/.test(sessionID)) {
    return { ok: false, error: "sessionID must be a plain folder name" };
  }
  // checked before anything is copied, the request's own snapshot included
  let source;
  try {
    source = await openSendable(readFrom ?? filePath);
  } catch (e) {
    return { ok: false, error: e.message };
  }
  // without a readable file, a tracked delivery still goes to the capture, which says why
  const unreadable = { ok: false, error: `Source file "${filePath}" not found or not readable as a regular file` };
  if (!source && !deliveryCapture) return unreadable;
  let capture, safe, destDir, dest;
  try {
    // The integration registrar verifies the real tool call before capturing.
    // Media is a different surface and is never inferred as a request output.
    capture = !media && deliveryCapture ? await deliveryCapture.prepare({
      tool: "send_file", input: { path: filePath, ttlHours, notify: announce === true },
      filePath: readFrom ?? filePath, sessionID, messageID, callID,
    }) : null;
    safe = basename(typeof name === "string" && name ? name : filePath).replace(/["\\/]/g, "_");
    destDir = join(root, sessionID);
    await homeFs.mkdir(destDir, { recursive: true });
    dest = join(destDir, safe);
    if (!source && !capture) return unreadable;
    if (capture) {
      const snapshot = await openSendable(capture.path);
      if (!snapshot) return { ok: false, error: `Source file "${filePath}" not found or not readable` };
      try { await copyOpened(snapshot, dest); } finally { await snapshot.handle.close(); }
    } else await copyOpened(source, dest);
  } catch (e) {
    if (e?.name !== "RefusedFileError") throw e;
    return { ok: false, error: e.message };
  } finally {
    await source?.handle.close();
  }
  const msgId =
    typeof messageID === "string" && messageID.trim() ? messageID : null;
  // Always (re)write the sidecar: a re-push of a same-named file is a new
  // artifact, so stale metadata from the previous one (notably `announcedAt`)
  // must not carry over.
  {
    const st = await stat(dest);
    const meta = {};
    if (msgId) meta.messageID = msgId;
    if (ttlHours != null) meta.expiresAt = resolveExpiry(ttlHours, st.mtimeMs);
    if (media) meta.media = true;
    // Announce (toast) ONLY when the sender says the user asked for this file.
    // Everything else lands silently in the Artifacts panel.
    if (announce === true) meta.announce = true;
    await writeSidecar(sidecarPath(dest), meta);
  }
  const row = await statRow(dest, safe, sessionID, Date.now());
  if (capture) await capture.complete({ expiresAt: row.expiresAt });
  return { ok: true, row, ...(capture ? { receiptId: capture.receiptId } : {}) };
}

// Remove expired artifacts (TTL past) and prune now-empty session dirs.
// Injectable now/ttlMs so tests need no timers.
export async function expireArtifacts(
  root = defaultOutboxRoot(),
  { ttlMs = DEFAULT_TTL_MS, now = Date.now() } = {},
) {
  let topEntries;
  try {
    topEntries = await readdir(root, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const ent of topEntries) {
    if (!ent.isDirectory()) continue;
    const full = join(root, ent.name);
    try {
      const subs = await readdir(full, { withFileTypes: true });
      for (const sub of subs) {
        if (!sub.isFile()) continue;
        if (isSidecar(sub.name)) continue;
        const subFull = join(full, sub.name);
        let st;
        try {
          st = await stat(subFull);
        } catch {
          continue;
        }
        if (now - st.mtimeMs > ttlMs) {
          await homeFs.rm(subFull, { force: true });
          await homeFs.rm(sidecarPath(subFull), { force: true });
          removed++;
        }
      }
      if ((await readdir(full, { withFileTypes: true })).length === 0) {
        await homeFs.rm(full, { recursive: true, force: true });
      }
    } catch {
      /* per-dir best effort */
    }
  }
  return removed;
}

// Thin poller wiring for the box (mirrors servePage's cleanup sweep).
export function createArtifactSweep({
  root = defaultOutboxRoot(),
  intervalMs = SWEEP_MS,
  ttlMs = DEFAULT_TTL_MS,
} = {}) {
  let running = false;
  const sweep = async () => {
    if (running) return;
    running = true;
    try {
      await expireArtifacts(root, { ttlMs });
    } finally {
      running = false;
    }
  };
  return sweepTimer(sweep, intervalMs);
}

/**
 * Build a single outbox scan step (testable without timers). Returns an async
 * `tick()` that scans the mailbox once, publishes one `agentFile` event per
 * newly-seen file, and reconciles its internal seen-set against the live
 * listing (so a removed/expired file drops out and a future same-named push is
 * announced again). Re-entrancy guarded.
 *
 * @param {object} bus  - event bus with .publish({ kind, payload })
 * @param {string} root - mailbox dir
 * @returns {{ tick: () => Promise<void> }}
 */
// Record that a file has been announced (best-effort; the in-memory seen-set
// still prevents a repeat within this run if the write fails).
export async function markAnnounced(filePath, nowMs = Date.now()) {
  const meta = await readSidecar(sidecarPath(filePath));
  await writeSidecar(sidecarPath(filePath), { ...meta, announcedAt: nowMs });
}

export function createOutboxScanner(bus, root) {
  // Paths already announced this run, so the same file isn't re-toasted every
  // tick while it waits for the user to tap Save.
  const seen = new Set();
  let inFlight = false;

  async function tick() {
    if (inFlight) return;
    inFlight = true;
    try {
      const entries = await listOutbox(root);
      const present = new Set(entries.map((e) => e.path));
      for (const p of [...seen]) {
        if (!present.has(p)) seen.delete(p);
      }
      for (const entry of entries) {
        if (seen.has(entry.path)) continue;
        if (entry.media === true) continue;
        // Only files the user explicitly asked for are announced, and each is
        // announced once EVER: the announcement is recorded in the file's
        // sidecar, so a server restart (which empties `seen`) never re-toasts
        // files that are already in the mailbox.
        if (entry.announce !== true || entry.announcedAt != null) continue;
        seen.add(entry.path);
        await markAnnounced(entry.path);
        bus.publish({
          kind: "agentFile",
          payload: {
            remotePath: entry.path,
            name: entry.name || basename(entry.path),
            size: entry.size,
            sessionName: entry.sessionID,
            // Always a confirm toast — no silent disk write to a device.
            autoPulled: false,
          },
        });
      }
    } catch (e) {
      console.warn("[outbox] tick failed:", e?.message ?? e);
    } finally {
      inFlight = false;
    }
  }

  return { tick };
}

/**
 * Start the outbox poller. Returns a stop() function.
 *
 * @param {object} bus  - event bus with .publish({ kind, payload })
 * @param {object} [opts]
 * @param {number} [opts.intervalMs=3000]
 * @param {string} [opts.root]  - outbox dir override (tests)
 * @param {() => boolean} [opts.skip]  - asked before each tick; true skips it (opencode's main pool has a queue: ocBackoff.mjs)
 * @returns {{ stop: () => void }}
 */
export function startOutboxPoller(bus, { intervalMs = POLL_MS, root, skip = null } = {}) {
  const outboxRoot = root ?? defaultOutboxRoot();
  const { tick } = createOutboxScanner(bus, outboxRoot);

  return startPoller(tick, { intervalMs, label: "outbox", skip });
}
