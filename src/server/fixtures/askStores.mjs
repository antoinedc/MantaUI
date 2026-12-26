import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "../requests/store.mjs";
import { createPromptOrigins } from "../promptOrigins.mjs";

/** A real request store and origin record in a folder that goes away with the test. */
export function askStores(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const store = createRequestStore({ path: join(dir, "state.sqlite") });
  const origins = createPromptOrigins({ path: join(dir, "origins.sqlite"), warn: () => {} });
  t.after(() => { store.close(); origins.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, store, origins };
}
