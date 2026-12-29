// Separate receipt authority. Only trusted, invocation-verified collectors call
// capture/assign/complete; none of these methods is a model ingestion endpoint.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { open, rename, rm, readlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { statePath } from "../../shared/paths.mjs";
import { createFilePath } from "../filePath.mjs";
import { isSecretPlace } from "../sendableFile.mjs";
import { refuse, requireString } from "./errors.mjs";

export const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
}
const fingerprint = (s) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
export const DELIVERY_ERRORS = {
  expired: "This version expired. The answer is still here",
  missing: "This version is no longer available",
  stopped: "This version is no longer available",
  changed: "This version changed unexpectedly and wasn't opened",
  revision_conflict: "A newer revision exists. Open the latest request",
  permission: "This action isn't allowed by the current permissions — continue in chat",
  pending: "This version is still being captured. Try again",
};
export function deliveryRefuse(code, status = 409) {
  refuse(code, DELIVERY_ERRORS[code], status);
}
function fileRefusal(reason, sourcePath) {
  // Only echo the caller's source, never a private snapshot path.
  if (sourcePath !== undefined) {
    if (reason === "missing") refuse("missing", `File not found: ${sourcePath}`, 404);
    if (reason === "invalid_input") refuse(reason, "Use an absolute path", 400);
    if (reason === "not-file") refuse(reason, "Use a regular file, not a folder or special file", 400);
  }
  if (reason === "permission") deliveryRefuse("permission", 403);
  if (reason === "changed") deliveryRefuse("changed");
  if (reason === "unavailable") refuse("unavailable", "Couldn't read this version. Try again", 503);
  deliveryRefuse("missing", 404);
}

export function createDeliverables({ root = statePath("requests", "deliverables"), now = Date.now, files = createFilePath(), onCaptured = null, captureHookMs = 5_000, warn = console.warn } = {}) {
  let db;
  const locks = new Map();
  function database() {
    if (db) return db;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
    const path = join(root, "receipts.sqlite");
    const d = new DatabaseSync(path);
    try {
      d.exec("PRAGMA busy_timeout=1000");
      const version = Number(d.prepare("PRAGMA user_version").get().user_version);
      if (version > 1) refuse("unsupported_version", "Deliveries need a newer box version", 503);
      if (!version) {
        if (d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get()) refuse("tracking_unavailable", "Couldn't read deliveries", 503);
        d.exec("BEGIN IMMEDIATE; CREATE TABLE receipt (id TEXT PRIMARY KEY, call_key TEXT UNIQUE NOT NULL, input_hash TEXT NOT NULL, data TEXT NOT NULL); PRAGMA user_version=1; COMMIT");
      }
      d.prepare("SELECT id,call_key,input_hash,data FROM receipt LIMIT 1").get();
      chmodSync(path, 0o600);
      db = d;
      return d;
    } catch (e) { d.close(); throw e; }
  }
  const row = (r) => r ? JSON.parse(r.data) : null;
  const get = (id) => row(database().prepare("SELECT data FROM receipt WHERE id=?").get(id));
  const save = (r) => {
    // A copy may have yielded while the trusted extractor bound its receipt
    // or a stop invalidated it. Neither fact can be overwritten by that copy.
    const previous = get(r.id);
    if (previous?.request) { r.request = previous.request; r.requestRevision = previous.requestRevision; }
    if (previous?.state === "stopped") r.state = "stopped";
    database().prepare("UPDATE receipt SET data=? WHERE id=?").run(JSON.stringify(r), r.id);
  };
  async function locked(key, fn) {
    const previous = locks.get(key) ?? Promise.resolve();
    // Each caller receives its own rejection. A previous caller's failure
    // must release the queue, not poison an independent retry behind it.
    const next = previous.then(fn, fn);
    locks.set(key, next);
    try { return await next; } finally { if (locks.get(key) === next) locks.delete(key); }
  }
  /** Told once of each new receipt, after it is saved (the ask it belongs to). It never fails or holds up a delivery. */
  async function announce(receipt) {
    if (!onCaptured) return;
    let timer;
    try {
      const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`took more than ${captureHookMs} ms`)), captureHookMs); });
      await Promise.race([onCaptured(structuredClone(receipt)), late]);
    } catch (e) {
      warn(`[requests] couldn't note the new delivery ${receipt.id}:`, e?.message ?? e);
    } finally {
      clearTimeout(timer);
    }
  }
  async function capture({ tool, input, filePath, producer, request = null, requestRevision = null }) {
    if (!["send_file", "serve_page"].includes(tool)) refuse("invalid_input", "Invalid delivery tool");
    for (const k of ["sessionId", "messageId", "callId"]) requireString(producer?.[k], 200);
    const callKey = canonical([producer.sessionId, producer.messageId, producer.callId]);
    const inputHash = digest(canonical({ tool, input }));
    return locked(callKey, async () => {
      let r = row(database().prepare("SELECT * FROM receipt WHERE call_key=?").get(callKey));
      if (r && r.inputHash !== inputHash) refuse("invalid_input", "This delivery call has different inputs");
      if (r && canonical(r.producer) !== canonical(producer)) refuse("scope_mismatch", "This delivery belongs to another execution", 403);
      if (r && request && (canonical(r.request) !== canonical(request) || r.requestRevision !== requestRevision)) refuse("scope_mismatch", "This delivery belongs to another request", 403);
      if (producer.attemptId && !request) refuse("invalid_input", "A bound delivery needs its verified request");
      if (r?.state === "stopped") deliveryRefuse("stopped", 410);
      if (r && r.expiresAt !== null && now() >= r.expiresAt) deliveryRefuse("expired", 410);
      if (r?.sha256) {
        try {
          const opened = await openSnapshot(r);
          await opened.handle.close();
          if (r.state === "pending") { r.state = "captured"; save(r); }
          return structuredClone(r);
        } catch (e) {
          // A digest persisted before rename can finish from the unchanged
          // original source. A published missing/changed snapshot never can.
          if (r.state !== "pending" || e.code !== "missing") throw e;
        }
      }
      const opened = await files.openPath(filePath);
      if (!opened.ok) fileRefusal(opened.reason, filePath);
      try {
        const place = await readlink(`/proc/self/fd/${opened.handle.fd}`).catch(() => opened.canonical);
        if (await isSecretPlace(place)) refuse("invalid_input", "That is one of Manta's own secret files; it can't be sent or published", 403);
        if (r && r.fingerprint !== fingerprint(opened.stat)) deliveryRefuse("changed");
        if (!r) {
          const createdAt = now();
          const ttl = input.ttlHours ?? (tool === "send_file" ? 168 : 24);
          if (typeof ttl !== "number" || !Number.isFinite(ttl) || ttl < 0) refuse("invalid_input", "Invalid delivery lifetime");
          r = { id: `rcpt_${randomUUID()}`, request: structuredClone(request), requestRevision, producer: structuredClone(producer), inputHash,
            kind: tool === "serve_page" || /\.html?$/i.test(filePath) ? "page" : "file",
            label: basename(filePath).replace(/[\x00-\x1f\x7f"\\/]/g, "_"),
            mime: /\.html?$/i.test(filePath) || tool === "serve_page" ? "text/html" : /\.csv$/i.test(filePath) ? "text/csv" : "application/octet-stream",
            size: null, sha256: null, createdAt, expiresAt: ttl === 0 ? null : Math.floor(createdAt + ttl * 3_600_000),
            storageRef: null, sourceRef: { path: filePath, slug: input.subdomain ?? null, publicationId: null },
            fingerprint: fingerprint(opened.stat), state: "pending" };
          database().prepare("INSERT INTO receipt VALUES (?,?,?,?)").run(r.id, callKey, inputHash, JSON.stringify(r));
          await announce(r);
        }
        if (r.expiresAt !== null && now() >= r.expiresAt) deliveryRefuse("expired", 410);
        const destination = join(root, `${r.id}.bytes`);
        const stage = `${destination}.stage`;
        const hasher = createHash("sha256");
        let size = 0;
        // A pending retry may replace only its own incomplete stage. Published
        // snapshots are never overwritten, even for an identical basename.
        await rm(stage, { force: true });
        const target = await open(stage, "wx", 0o600);
        try {
          for await (const chunk of opened.handle.createReadStream({ autoClose: false })) {
            hasher.update(chunk); size += chunk.length;
            await target.writeFile(chunk);
          }
          await target.sync();
        } finally { await target.close(); }
        if (fingerprint(await opened.handle.stat()) !== r.fingerprint) { await rm(stage, { force: true }); deliveryRefuse("changed"); }
        const sha256 = hasher.digest("hex");
        if (r.sha256 && (sha256 !== r.sha256 || size !== r.size)) { await rm(stage, { force: true }); deliveryRefuse("changed"); }
        r.size = size; r.sha256 = sha256; r.storageRef = `${r.id}.bytes`;
        // Persist the digest before rename. Recovery validates the final bytes,
        // never trusts the mutable input after a completed copy.
        save(r);
        await rename(stage, destination);
        const directory = await open(root, "r");
        try { await directory.sync(); } finally { await directory.close(); }
        r.state = "captured"; save(r);
        return structuredClone(r);
      } finally { await opened.handle.close(); }
    });
  }
  async function complete(id, { expiresAt, publicationId = null } = {}) {
    const r = get(id);
    if (!r) deliveryRefuse("missing", 404);
    if (r.state === "stopped") deliveryRefuse("stopped", 410);
    if (!["captured", "ready"].includes(r.state)) deliveryRefuse("pending");
    // Filesystem mtimeMs can carry sub-millisecond fractions; the core's
    // timestamp contract is integer milliseconds. Round down, never extend TTL.
    if (expiresAt != null) r.expiresAt = Math.floor(Math.min(r.expiresAt ?? Infinity, expiresAt));
    if (r.sourceRef.publicationId && publicationId && r.sourceRef.publicationId !== publicationId) deliveryRefuse("stopped", 410);
    r.sourceRef.publicationId = publicationId ?? r.sourceRef.publicationId;
    r.state = "ready"; save(r);
    return structuredClone(r);
  }
  function notePublication(id, { publicationId }) {
    const r = get(id);
    if (!r) deliveryRefuse("missing", 404);
    if (r.state === "stopped") deliveryRefuse("stopped", 410);
    if (r.sourceRef.publicationId && r.sourceRef.publicationId !== publicationId) deliveryRefuse("stopped", 410);
    requireString(publicationId, 200);
    r.sourceRef.publicationId = publicationId; save(r);
  }
  function assign(id, request, requestRevision) {
    const r = get(id);
    if (!r) deliveryRefuse("missing", 404);
    if (r.request && (canonical(r.request) !== canonical(request) || r.requestRevision !== requestRevision)) refuse("scope_mismatch", "This delivery already belongs to another request", 403);
    if (!request?.projectSlug || !request?.requestId || !Number.isSafeInteger(requestRevision) || requestRevision < 1) refuse("invalid_input", "Invalid delivery scope");
    r.request = structuredClone(request); r.requestRevision = requestRevision; save(r);
    return structuredClone(r);
  }
  async function openReceipt(id) {
    const r = get(id);
    if (!r) deliveryRefuse("missing", 404);
    if (r.state === "stopped") deliveryRefuse("stopped", 410);
    if (r.expiresAt !== null && now() >= r.expiresAt) deliveryRefuse("expired", 410);
    if (r.state !== "ready") deliveryRefuse("pending");
    return openSnapshot(r);
  }
  async function openSnapshot(r) {
    const opened = await files.openPath(join(root, `${r.id}.bytes`));
    if (!opened.ok) fileRefusal(opened.reason);
    try {
      const hash = createHash("sha256");
      let size = 0;
      for await (const chunk of opened.handle.createReadStream({ autoClose: false })) { hash.update(chunk); size += chunk.length; }
      if (size !== r.size || hash.digest("hex") !== r.sha256 || fingerprint(await opened.handle.stat()) !== fingerprint(opened.stat)) deliveryRefuse("changed");
      return { receipt: r, handle: opened.handle };
    } catch (e) { await opened.handle.close(); throw e; }
  }
  async function read(id) {
    const { receipt, handle } = await openReceipt(id);
    try {
      const chunks = [];
      for await (const chunk of handle.createReadStream({ start: 0, autoClose: false })) chunks.push(chunk);
      return { receipt, bytes: Buffer.concat(chunks) };
    } finally { await handle.close(); }
  }
  function stopPublication(publicationId, slug) {
    const stopped = [];
    for (const entry of database().prepare("SELECT data FROM receipt").all()) {
      const r = row(entry);
      if (r.sourceRef.publicationId === publicationId && r.sourceRef.slug === slug) { r.state = "stopped"; save(r); stopped.push(r); }
    }
    return stopped;
  }
  async function sweep() {
    for (const entry of database().prepare("SELECT data FROM receipt").all()) {
      const r = row(entry);
      if (r.state === "stopped" || (r.expiresAt !== null && now() >= r.expiresAt)) {
        await rm(join(root, `${r.id}.bytes`), { force: true });
        await rm(join(root, `${r.id}.bytes.stage`), { force: true });
      }
    }
  }
  return { capture, complete, notePublication, assign, get, openReceipt, read, stopPublication, sweep,
    available() { database(); return true; },
    forProducer({ sessionId, messageId, callId }) { return row(database().prepare("SELECT data FROM receipt WHERE call_key=?").get(canonical([sessionId, messageId, callId]))); },
    snapshotPath: (id) => { if (!get(id)) deliveryRefuse("missing", 404); return join(root, `${id}.bytes`); },
    close() { db?.close(); db = undefined; } };
}
