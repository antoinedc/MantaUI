// spawnSeam.mjs — the one place `node:child_process` is patched for the server (docs/reviews/2026-12-20-fix-design-backend-speed.md, B2).
//
// MUST be the FIRST import of src/server/index.mjs. Modules read `spawn` / `execFile` / `exec` from the builtin when they are evaluated
// (`const run = promisify(execFile)` at module level binds to whatever is installed THEN), and simple-git imports `spawn` itself, so the
// seam has to be in place before any of them loads. ES-module imports of the builtin are live bindings that follow
// `module.syncBuiltinESMExports()`, so a module imported later sees the wrapper too. It is also the moment the server is smallest: the
// spawn helper (spawnHelper.mjs) is forked here, while a fork is still cheap.
//
// Layers, inside out: the real child_process; the spawn helper (B2b) when this runtime needs it; the spawn counter (B2a), outermost, so
// its `[latency] spawn` line measures what a caller actually waits for.
//
// `MANTA_SPAWN_HELPER=off` in the service environment skips the helper (an operator switch; there is no UI control): every start is
// then direct, as before B2b, and still counted.

import { createRequire, syncBuiltinESMExports } from "node:module";
import { installSpawnCounter } from "./spawnCounter.mjs";
import { installSpawnHelper, needsHelper } from "./spawnHelper.mjs";

const require = createRequire(import.meta.url);
const cp = require("node:child_process");

/** The helper's handle (`status()`, `helperPid()`), or null when this runtime does not use one. */
export const spawnHelper = process.env.MANTA_SPAWN_HELPER !== "off" && needsHelper() ? installSpawnHelper({ cp }) : null;
installSpawnCounter({ cp });
syncBuiltinESMExports();
