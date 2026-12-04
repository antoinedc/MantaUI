#!/usr/bin/env node
// Candidate-shipped human operator entry point. No npm/build on the live box.
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { statePath } from "../src/shared/paths.mjs";
import { createRequestStore } from "../src/server/requests/store.mjs";
import { createRequestDelivery } from "../src/server/requests/delivery.mjs";
import { createFixtureController } from "../src/server/requests/fixture.mjs";

export async function main(argv = process.argv.slice(2), io = { stdin: process.stdin, stdout: process.stdout }) {
  const [action, ...args] = argv;
  if (action === "prepare") {
    if (args.length) throw new Error("prepare takes no paths, URLs or project IDs");
    const auth = JSON.parse(await readFile(statePath("auth.json"), "utf8"));
    const port = Number(process.env.MANTA_MOBILE_PORT ?? 8787);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("The local Manta server port is invalid");
    const response = await fetch(`http://127.0.0.1:${port}/api/requests/fixture/prepare`, { method: "POST", headers: { authorization: `Bearer ${auth.box_token}`, "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`Fixture preparation refused (${response.status}); the candidate's fixture controller must be connected`);
    const descriptor = await response.json();
    io.stdout.write(`${JSON.stringify(descriptor)}\n`);
    return descriptor;
  }
  if (!["run", "stop"].includes(action) || args.length !== 2 || args[0] !== "--target" || !/^target_[a-f0-9-]+$/.test(args[1])) throw new Error("Usage: request-pilot.mjs prepare | run --target <operator-issued-target> | stop --target <operator-issued-target>");
  if (!io.stdin.isTTY || !io.stdout.isTTY) throw new Error("Fixture activation/stop requires the human operator's interactive terminal");
  const store = createRequestStore();
  const delivery = createRequestDelivery({ store });
  const controller = createFixtureController({ store, delivery });
  const terminal = createInterface({ input: io.stdin, output: io.stdout });
  try {
    const result = action === "stop" ? await controller.stop(args[1]) : await controller.run({ targetId: args[1], terminal: { isTTY: true, question: (text) => terminal.question(text) } });
    io.stdout.write(`${JSON.stringify(result)}\n`);
    return result;
  } finally { terminal.close(); delivery.close(); store.close(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(); } catch (e) { console.error(`Request pilot: ${e.message}`); process.exitCode = 1; }
}
