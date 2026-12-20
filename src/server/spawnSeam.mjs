// spawnSeam.mjs — the one place `node:child_process` is patched for the server (docs/reviews/2026-12-20-fix-design-backend-speed.md, B2).
//
// MUST be the FIRST import of src/server/index.mjs. Modules read `spawn` / `execFile` / `exec` from the builtin when they are evaluated
// (`const run = promisify(execFile)` at module level binds to whatever is installed THEN), and simple-git imports `spawn` itself, so the
// seam has to be in place before any of them loads. ES-module imports of the builtin are live bindings that follow
// `module.syncBuiltinESMExports()`, so a module imported later sees the wrapper too.

import { createRequire, syncBuiltinESMExports } from "node:module";
import { installSpawnCounter } from "./spawnCounter.mjs";

const require = createRequire(import.meta.url);

installSpawnCounter({ cp: require("node:child_process") });
syncBuiltinESMExports();
