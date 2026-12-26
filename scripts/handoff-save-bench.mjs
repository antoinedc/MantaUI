#!/usr/bin/env node
// How long a handoff waits on the server's own saves (spec 2026-12-26-handoff-cheap-saves.md): the real engine and real
// files on a made-up store the size of a months-old box's, with a fake OpenCode that answers at once. Everything is
// written to a temporary folder that is deleted afterwards; nothing of the box's own state is read.
//
//   node scripts/handoff-save-bench.mjs             this checkout; exits 1 when over 50 ms or 3 s
//   node scripts/handoff-save-bench.mjs <checkout>  another one, e.g. an older version to compare with (no verdict)

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = resolve(fileURLToPath(import.meta.url), "../..");
const root = resolve(process.argv[2] ?? here);
const from = (base, path) => import(pathToFileURL(join(base, "src/server", path)).href);

const { createWorld } = await from(root, "handoff/testWorld.mjs");
const { mintRecordId } = await from(root, "handoff/state.mjs");
const { writeJsonAtomic, settleJsonWrites } = await from(root, "jsonStore.mjs");
const { madeUpState } = await from(here, "handoff/madeUpStore.mjs");

const dir = mkdtempSync(join(tmpdir(), "handoff-bench-"));
const file = join(dir, "handoffs.json");

/** The box's wiring of the checkout under test (index.mjs). */
let io;
let filed = async () => {};
if (existsSync(join(root, "src/server/handoff/store.mjs"))) {
  const { createHandoffFiles, createHandoffStore } = await from(root, "handoff/store.mjs");
  const store = createHandoffStore({ files: createHandoffFiles({ file, dir: join(dir, "handoff-records") }) });
  io = { load: () => store.load(), snapshot: (state) => store.snapshot(state), save: (snap) => store.write(snap) };
  filed = () => store.idle();
} else {
  io = { load: () => JSON.parse(readFileSync(file, "utf-8")), save: (snap) => writeJsonAtomic(file, JSON.stringify(snap, null, 2)) };
}

/** The longest the event loop was held while `act` ran, and how long `act` took. */
async function timed(act) {
  let block = 0;
  let last = performance.now();
  let running = true;
  const tick = () => {
    const t = performance.now();
    block = Math.max(block, t - last);
    last = t;
    if (running) setImmediate(tick);
  };
  setImmediate(tick);
  await new Promise((r) => setImmediate(r));
  const start = performance.now();
  await act();
  const took = performance.now() - start;
  await new Promise((r) => setImmediate(r));
  running = false;
  return { block, took };
}

try {
  writeFileSync(file, JSON.stringify(madeUpState(), null, 2));
  const before = statSync(file).size;
  const w = createWorld();
  w.addSession("ses_p");
  w.addWindow("proj", 3, "work", "ses_p");
  const seen = {};
  const engine = w.build({
    ...io,
    mintRecordId,
    publish: (e) => (seen[e.payload?.state] ??= performance.now()),
  });

  const first = await timed(() => engine._persist()); // what the first save after an update costs
  await filed();
  const saves = [];
  for (let i = 0; i < 25; i++) saves.push(await timed(() => engine._persist()));
  await filed();
  const blocks = saves.map((s) => s.block).sort((a, b) => a - b);
  const worst = blocks.at(-1);
  const after = statSync(file).size;

  const press = await timed(async () => {
    await engine.create({ sessionId: "ses_p", trigger: "button", action: "suggest", start: true });
    while (!seen.committed) {
      if (seen.failed) throw new Error("the handoff failed");
      await new Promise((r) => setImmediate(r));
    }
  });
  const commit = seen.committed - seen.ready;
  await new Promise((r) => setTimeout(r, 500)); // the engine's last saves after the commit
  await filed();
  await settleJsonWrites();

  const ms = (n) => `${n.toFixed(0)} ms`;
  console.log(`main file            ${(before / 1e6).toFixed(1)} MB -> ${(after / 1e6).toFixed(2)} MB`);
  console.log(`first save           blocks ${ms(first.block)}`);
  console.log(`one save (of 25)     blocks ${ms(blocks[12])} median, ${ms(worst)} longest`);
  console.log(`ready -> committed   ${ms(commit)} (longest block during the press ${ms(press.block)})`);
  if (root === here) {
    const pass = worst < 50 && commit < 3000;
    console.log(pass ? "PASS (a save blocks under 50 ms, ready to committed under 3 s)" : "FAIL (limits: a save blocks under 50 ms, ready to committed under 3 s)");
    process.exitCode = pass ? 0 : 1;
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
