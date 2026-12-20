// execPromisified.mjs — `util.promisify` support for functions shaped like `child_process.execFile`. Builtins only (the spawn helper
// process imports it through spawnHelper.mjs).

import { promisify } from "node:util";

/**
 * Give an `execFile`-shaped function `util.promisify.custom`, so `promisify(fn)(…)` resolves `{stdout, stderr}`, carries `.child`, and
 * rejects with `stdout` / `stderr` on the error: the same result Node's own `execFile` gives (plain promisify would resolve only stdout).
 * Returns `fn`.
 */
export function definePromisifiedExec(fn) {
  Object.defineProperty(fn, promisify.custom, {
    value: (...args) => {
      let child;
      const promise = new Promise((resolve, reject) => {
        child = fn(...args, (err, stdout, stderr) => {
          if (err) {
            err.stdout = stdout;
            err.stderr = stderr;
            reject(err);
          } else resolve({ stdout, stderr });
        });
      });
      promise.child = child;
      return promise;
    },
    enumerable: false,
    configurable: true,
  });
  return fn;
}
