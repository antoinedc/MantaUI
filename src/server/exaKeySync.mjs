// exaKeySync.mjs — hand the box's own Exa key to OpenCode's websearch (#211).
//
// OpenCode's built-in websearch calls Exa without a key unless an `exa` integration credential exists; the keyless
// endpoint has a per-IP daily cap shared with the Reddit/X adapters. When the user keeps a shared `EXA_API_KEY` in
// Secrets (Settings → Secrets, nothing new to press), the box stores it as OpenCode's `exa` integration key, hot (no
// restart). Removing the secret disconnects that credential, so websearch falls back to keyless. A box with no such
// secret is never touched: no OpenCode call is made.
//
// Never fatal, never a key in a log line: a failure is one warning naming the step and OpenCode's error word.

export const EXA_SECRET_KEY = "EXA_API_KEY";
export const EXA_INTEGRATION_ID = "exa";

/** How long after boot the first sync waits, so OpenCode is up (a failure is retried on the next secret change or boot). */
export const BOOT_SYNC_DELAY_MS = 10_000;

/**
 * @param {object} deps
 * @param {() => object[]} deps.loadSecrets      the stored secrets (strict reads throw; that is a warning, not a disconnect)
 * @param {(id: string) => Promise<string>} deps.readKey   OpenCode's current key for an integration, "" when none
 * @param {(id: string, key: string) => Promise<{ok: boolean, error?: string}>} deps.setKey
 * @param {(id: string) => Promise<{ok: boolean, error?: string}>} deps.removeAuth
 * @param {(msg: string) => void} [deps.warn]
 */
export function createExaKeySync({ loadSecrets, readKey, setKey, removeAuth, warn = (m) => console.warn(m) }) {
  // True once this process has seen OpenCode holding the box's key: only then does a missing secret mean "disconnect".
  // A box that never had the secret never has its (possibly hand-set) exa credential removed.
  let connected = false;
  let running = null;
  let rerun = false;

  const fail = (step, error) => {
    // `error` is OpenCode's error word ("unreachable", "unauthorized"...); never the key or a raw message that may hold it.
    warn(`[exa-key] couldn't ${step} (${error})`);
    return { ok: false };
  };

  async function once() {
    let secrets;
    try {
      secrets = loadSecrets();
    } catch {
      return fail("read the secrets store", "unreadable");
    }
    const entry = (Array.isArray(secrets) ? secrets : []).find(
      (s) => s?.scope === "shared" && s.key === EXA_SECRET_KEY && typeof s.value === "string" && s.value.trim() !== "",
    );
    try {
      if (entry) {
        const key = entry.value.trim();
        if ((await readKey(EXA_INTEGRATION_ID)) !== key) {
          const r = await setKey(EXA_INTEGRATION_ID, key);
          if (!r?.ok) return fail("store the Exa key in OpenCode", r?.error ?? "failed");
        }
        connected = true;
        return { ok: true };
      }
      if (connected) {
        const r = await removeAuth(EXA_INTEGRATION_ID);
        if (!r?.ok) return fail("disconnect the Exa key from OpenCode", r?.error ?? "failed");
        connected = false;
      }
      return { ok: true };
    } catch {
      return fail("sync the Exa key with OpenCode", "unexpected error");
    }
  }

  return {
    /** Bring OpenCode's exa key in line with the secret. One run at a time; a call during a run schedules one more. Never rejects. */
    sync() {
      if (running) {
        rerun = true;
        return running;
      }
      running = (async () => {
        let result;
        try {
          do {
            rerun = false;
            result = await once();
          } while (rerun);
        } finally {
          running = null;
        }
        return result;
      })();
      return running;
    },
  };
}

/**
 * Run the sync once shortly after boot and on every `secrets.updated` bus event.
 * @param {object} deps
 * @param {{sync: () => Promise<unknown>}} deps.sync
 * @param {(fn: (evt: any) => void) => () => void} deps.subscribe  the bus
 * @param {(fn: () => void, ms: number) => {unref?: () => void}} [deps.setTimer]
 * @returns {() => void} stop
 */
export function wireExaKeySync({ sync, subscribe, setTimer = setTimeout }) {
  setTimer(() => void sync.sync(), BOOT_SYNC_DELAY_MS).unref?.();
  return subscribe((evt) => {
    if (evt?.kind === "secrets.updated") void sync.sync();
  });
}
