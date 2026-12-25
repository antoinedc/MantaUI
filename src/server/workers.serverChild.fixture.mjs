// Preloaded into a real server start by workers.e2e.mjs: points it at the sandbox's OpenCode and the fake Freestyle, and lets the test
// start a task through the server's own engine (a specialist is otherwise started by the lead's tool call).
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import { effectivePolicy } from "./autonomy.mjs";
import * as oc from "./opencode.mjs";
import { _setWorkerTestOverrides } from "./workers.mjs";

const test = JSON.parse(process.env.WORKERS_E2E);
oc._setApiBase(test.opencodeUrl);
// A slow disk for what the server waits on while it is still starting (its sign-in, its version): whatever it has set going by
// then gets all the time it wants, so a boot that is only right when those reads win the race fails here every time.
let booting = Boolean(test.slowBoot); // until the server listens
if (test.slowBoot) {
  const readFile = fsp.readFile;
  fsp.readFile = async (path, ...rest) => {
    if (booting && /\/(auth|package)\.json$/.test(String(path))) await new Promise((r) => setTimeout(r, 3000));
    return readFile(path, ...rest);
  };
  syncBuiltinESMExports();
}
_setWorkerTestOverrides({
  publicUrl: test.publicUrl,
  // (`ownServer`: a real server of the user's own, so the real plugin; not the fake Freestyle's)
  ...(test.ownServer ? {} : { plugin: fileURLToPath(new URL("../coordinator/runs/plugin.fixture.mjs", import.meta.url)) }),
  allowLocalRemotes: true,
  config: { dir: test.dir },
  machines: { releaseRoot: test.releaseRoot, prefix: "dev-mantaui-e2e-" },
  started: ({ engine, registry }) => {
    booting = false;
    const autonomy = { load: async () => effectivePolicy({}), check: () => null };
    // (a task that waited for a slot gets its checks back, as the agents engine gives them)
    engine().setQueueRestorer((input) => ({ ...input, autonomy }));
    process.on("message", async ({ id, op, args }) => {
      try {
        const ops = {
          start: () => engine().startJob({ ...args, specialist: true, autonomy }),
          records: () => engine().loadRecords(),
          send: () => engine().continueJob(args.id, args.input),
          slug: async () => (await (await registry()).identify(args.directory, { userOpened: true }))?.slug ?? null,
        };
        process.send({ id, value: await ops[op]() });
      } catch (e) {
        process.send({ id, error: String(e?.stack ?? e) });
      }
    });
    process.send({ ready: true });
  },
});
