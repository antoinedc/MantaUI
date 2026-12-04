// storeKit.mjs — the generic durable-JSON-store helpers shared by the stores that need
// crash-safe, versioned, serialized read-modify-write files: endpoint health, endpoint
// attempts and the internal-sessions provenance store.
//
// Conventions (born in the former CTO storage layer, kept unchanged):
//   - JSON stores write atomically via jsonStore (temp file + rename), mode 0600.
//   - Every JSON payload carries `v` (current = CURRENT_VERSION); loads run the payload
//     through migrateStore(). A payload with a `v` NEWER than the supported version
//     throws loudly naming the store — never silently truncates. No `v` means v1.
//   - patchStore() is the one sanctioned save path: under ONE mutex PER STORE PATH it
//     loads FRESH, applies only the keys the writer owns, and atomically saves, so a
//     writer that does not own a key can never revert it.
//   - createQuarantinedJsonStore() is the load/quarantine/alarm/save dance for state
//     stores that must never wedge their caller when the file is corrupt.

import { readFileSync } from "node:fs";
import { readFile, stat, rename } from "node:fs/promises";
import { readJsonSync, writeJsonAtomic, createMutex } from "./jsonStore.mjs";

const MODE = 0o600;

// ---------------------------------------------------------------------------
// Schema versioning
// ---------------------------------------------------------------------------

export const CURRENT_VERSION = 1;

// Forward-migration table: `{ [fromVersion]: (payload) => payload }`. Migrates
// a payload one version at a time from its stored `v` up to CURRENT_VERSION.
// Empty today (v1 is the first schema); later schema bumps register a step
// here plus a unit test. The harness is what this issue ships.
export const MIGRATIONS = Object.freeze({});

/**
 * Validate + forward-migrate a store payload. Returns the (possibly migrated)
 * payload. Throws naming the store (per §13.2) when:
 *   - `v` is newer than CURRENT_VERSION (never silently truncate), or
 *   - `v` is present but not a positive integer, or
 *   - a migration step is missing for a stored version.
 * A payload with no `v` is treated as v1.
 */
export function migrateStore(name, data) {
  if (data === null || data === undefined) return data;
  const rawV = data && typeof data === "object" && "v" in data ? data.v : 1;
  if (typeof rawV !== "number" || !Number.isInteger(rawV) || rawV < 1) {
    throw new Error(
      `store "${name}" has invalid schema version ${JSON.stringify(data.v)} (expected a positive integer)`,
    );
  }
  if (rawV > CURRENT_VERSION) {
    throw new Error(
      `store "${name}" has schema version ${rawV}, which is newer than the supported version ` +
        `${CURRENT_VERSION} — refusing to read (never silently truncate)`,
    );
  }
  let migrated = data;
  for (let v = rawV; v < CURRENT_VERSION; v++) {
    const step = MIGRATIONS[v];
    if (!step) {
      throw new Error(`store "${name}": no migration path from schema version ${v}`);
    }
    migrated = step(migrated);
  }
  return migrated;
}

export async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, "utf-8"));
  } catch {
    return fallback;
  }
}

export function defaultPayload() {
  return { v: CURRENT_VERSION };
}

// ---------------------------------------------------------------------------
// Single-file JSON stores (atomic jsonStore writes, mode 0600)
// ---------------------------------------------------------------------------

// A strict store's parsed payload must be a JSON OBJECT: a top-level null,
// array or string is CORRUPTION (fail loudly naming the store), never the
// store's empty/default value — silently reading `null` as "unbound" would
// let a caller create a duplicate durable resource (P3a1 review blocker 5).
// Only a MISSING file initializes the default payload.
function parseStrictStorePayload(name, parsed) {
  if (parsed === null || Array.isArray(parsed) || typeof parsed !== "object") {
    const kind = parsed === null ? "null" : Array.isArray(parsed) ? "array" : typeof parsed;
    throw new Error(`store "${name}" payload is corrupt (top-level ${kind}) — refusing to read`);
  }
  return parsed;
}

export function createJsonStore(name, path, { strict = false } = {}) {
  return {
    name,
    path,
    stamp: async () => {
      try {
        const s = await stat(path);
        return `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
      } catch (error) {
        if (error.code === "ENOENT") return "missing";
        throw error;
      }
    },
    migrate: (data) => migrateStore(name, data),
    loadSync: () => {
      if (strict) {
        try {
          return migrateStore(name, parseStrictStorePayload(name, JSON.parse(readFileSync(path, "utf-8"))));
        } catch (error) {
          if (error.code === "ENOENT") return defaultPayload();
          throw error;
        }
      }
      const raw = readJsonSync(path, null);
      return raw === null ? defaultPayload() : migrateStore(name, raw);
    },
    load: async () => {
      if (strict) {
        try {
          return migrateStore(name, parseStrictStorePayload(name, JSON.parse(await readFile(path, "utf-8"))));
        } catch (error) {
          if (error.code === "ENOENT") return defaultPayload();
          throw error;
        }
      }
      const raw = await readJson(path, null);
      return raw === null ? defaultPayload() : migrateStore(name, raw);
    },
    save: async (data) => {
      await writeJsonAtomic(path, JSON.stringify({ ...data, v: CURRENT_VERSION }, null, 2), {
        mode: MODE,
      });
    },
  };
}

// One mutex per store path (BET-1464 defect 3): the five CTO writer files
// (cards/watchers/trust/budget/tool-registry) each serialize on their own
// key. Keyed by the real path so two wrapper instances around the same file
// still serialize; injected test stores without a path fall back to the
// object identity (over-serialization is always safe, under-serialization
// is not).
//
// Exported (P2a, unified-cto-spec §8.1): ctoWork.mjs builds per-envelope
// store adapters keyed by the envelope's own file path and reuses THIS lock
// map — one serialization primitive per path box-wide, never two.
const storeWriteLocks = new Map();

export function lockForStore(store) {
  const key =
    typeof store?.path === "string" && store.path
      ? store.path
      : typeof store?.name === "string" && store.name
        ? `name:${store.name}`
        : (store ?? ":anon:");
  let lock = storeWriteLocks.get(key);
  if (!lock) {
    lock = createMutex();
    storeWriteLocks.set(key, lock);
  }
  return lock;
}

export async function patchStore(store, mutation) {
  if (!store || typeof store.load !== "function" || typeof store.save !== "function") {
    throw new Error("patchStore requires a store with load and save");
  }
  if (
    typeof mutation !== "function" &&
    (mutation === null || typeof mutation !== "object" || Array.isArray(mutation))
  ) {
    throw new Error("store patch must be a plain object or a (fresh) => patch function");
  }
  return lockForStore(store).runExclusive(async () => {
    const fresh = (await store.load()) ?? {};
    const patch = typeof mutation === "function" ? await mutation(fresh) : mutation;
    if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
      throw new Error("store patch must resolve to a plain object");
    }
    const next = { ...fresh };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete next[key];
      else next[key] = value;
    }
    if (Object.keys(patch).length === 0) return fresh; // pure no-op: no save
    await store.save(next);
    return next;
  });
}

// ---------------------------------------------------------------------------
// Quarantined versioned JSON store — the shared load/quarantine/alarm/save
// dance for the state stores (endpoint-attempts, endpoint-health). One
// factory, one contract: a missing file reads as the empty payload; a CORRUPT
// payload is renamed aside (`<path>.corrupt-<ts>.json`), warned about and
// rebuilt empty; a NEWER schema `v` is refused LOUDLY (never silently
// truncate; the validator must phrase it exactly "newer than the supported
// version"); writes are atomic 0600. Callers keep their own schema
// (createPayload/validate) and their own alarm kind.
// ---------------------------------------------------------------------------

export function createQuarantinedJsonStore({
  path,
  name,
  createPayload,
  validate,
  alarmKind,
  warn = (msg) => console.warn(msg),
  now = Date.now,
  mode = 0o600,
} = {}) {
  function alarm(kind, detail) {
    warn(`[${name}] ${kind}: ${detail}`);
  }

  async function quarantine(raw) {
    const aside = `${path}.corrupt-${now()}.json`;
    try {
      await rename(path, aside);
    } catch (e) {
      alarm(alarmKind, `rename failed (${e?.message ?? e}); rebuilding empty`);
    }
    alarm(alarmKind, `payload quarantined aside ${aside}${raw ? ` (${raw.length} bytes)` : ""}; rebuilt empty`);
    return createPayload();
  }

  return {
    name,
    path,
    async load() {
      let raw = null;
      try {
        raw = await readFile(path, "utf-8");
      } catch {
        return createPayload();
      }
      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        return quarantine(raw);
      }
      try {
        return validate(data);
      } catch (e) {
        if (String(e?.message ?? e).includes("newer than the supported version")) throw e;
        return quarantine(raw);
      }
    },
    async save(data) {
      await writeJsonAtomic(path, JSON.stringify(data, null, 2), { mode });
    },
  };
}
