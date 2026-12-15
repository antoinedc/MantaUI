// legacyCleanup.mjs — the one-time removal of what the retired CTO feature left on the box.
//
// Both steps are idempotent and cheap on a box that never had (or no longer has) the leftovers, so they run on
// every boot instead of keeping a marker: nothing to remove is a plain no-op (no write, no config reload).
//
//   removeLegacyCtoData     deletes the CTO's state folder (~/.manta/cto/) and its conversation uploads
//                           (~/.manta-uploads/__manta_cto_conversation__/). The only thing in them that is still needed —
//                           the internal-sessions provenance store — is copied out FIRST by internalSessions.mjs; the
//                           caller passes that step's outcome, and nothing is deleted when it did not finish.
//   removeLegacyCtoAgents   deletes the `cto` / `cto-plan` agent blocks the retired feature wrote into opencode.jsonc,
//                           and only a block that still carries the tool grants it wrote (a user's own agent that
//                           happens to be called `cto` is left alone). Every other block stays byte-identical: the
//                           edit goes through the one surgical config writer, and opencode reloads only if it changed.

import { rm } from "node:fs/promises";
import { statePath, uploadRoot } from "../shared/paths.mjs";
import { editConfig } from "./providers.mjs";

export const LEGACY_CTO_STATE_DIR = () => statePath("cto");
export const LEGACY_CTO_UPLOADS_DIR = () => `${uploadRoot()}/__manta_cto_conversation__`;
const LEGACY_AGENT_NAMES = ["cto", "cto-plan"];
// A block the retired feature wrote always granted its own gateway tool; nothing a user writes by hand does.
const LEGACY_AGENT_MARKER = "cto_cto";

/**
 * @param {object} [deps]
 * @param {(path: string, opts: object) => Promise<void>} [deps.remove]  fs rm (injectable for tests)
 * @param {string[]} [deps.paths]  the folders to delete (default: the CTO state folder and its uploads)
 * @param {{warn?: Function}} [deps.log]
 * @returns {Promise<{ok: boolean, error?: string}>} never throws: a failure is logged and retried on the next boot
 */
export async function removeLegacyCtoData({ remove = rm, paths = [LEGACY_CTO_STATE_DIR(), LEGACY_CTO_UPLOADS_DIR()], log = console } = {}) {
  try {
    for (const path of paths) await remove(path, { recursive: true, force: true });
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn?.("[legacy-cleanup] couldn't delete the retired CTO data; will retry on the next start:", message);
    return { ok: false, error: message };
  }
}

/**
 * @param {object} [deps]
 * @param {typeof editConfig} [deps.edit]  providers.editConfig (injectable for tests)
 * @param {{warn?: Function}} [deps.log]
 * @returns {Promise<{ok: boolean, changed: boolean, error?: string}>} never throws
 */
export async function removeLegacyCtoAgents({ edit = editConfig, log = console, ...editDeps } = {}) {
  try {
    const r = await edit(
      (cfg) =>
        LEGACY_AGENT_NAMES.filter((name) => cfg?.agent?.[name]?.permission?.[LEGACY_AGENT_MARKER] !== undefined).map((name) => ({
          path: ["agent", name],
          value: undefined,
        })),
      editDeps,
    );
    if (!r.ok) log.warn?.("[legacy-cleanup] couldn't remove the retired CTO agent from opencode.jsonc:", r.error);
    return { ok: r.ok === true, changed: r.changed === true, ...(r.ok ? {} : { error: r.error }) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn?.("[legacy-cleanup] couldn't remove the retired CTO agent from opencode.jsonc:", message);
    return { ok: false, changed: false, error: message };
  }
}
