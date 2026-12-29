// How long the box takes to prepare the made-up home's snapshot, and the longest stop of its thread while it does.
//   node measure.mjs <empty scratch dir>
import { monitorEventLoopDelay } from "node:perf_hooks";
import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import { createSkills } from "../../../../src/coordinator/workers/skills.mjs";
import { makeHome, SENT_THEN_SECRET } from "./makehome.mjs";

const scratch = resolve(process.argv[2]);
const home = join(scratch, "home");
makeHome(home, join(scratch, "outside"));
const values = [];
const skills = createSkills({ home, dir: join(scratch, "snapshot"), secretValues: () => values });
async function timed(name, work) {
  const delay = monitorEventLoopDelay({ resolution: 5 });
  delay.enable();
  const from = Date.now();
  const out = await work();
  const ms = Date.now() - from;
  delay.disable();
  console.log(`${name}: ${ms} ms, longest stop of the thread ${Math.round(delay.max / 1e6)} ms`);
  return out;
}
await timed("first snapshot", () => skills.current());
for (let i = 0; i < 3; i++) await timed("nothing changed", () => skills.current());
const whole = join(scratch, "whole.bundle");
const { commit } = await skills.current();
await timed("the whole snapshot as a bundle", () => skills.bundle(commit, null, whole));
console.log(`whole bundle: ${statSync(whole).size} bytes`);
values.push(SENT_THEN_SECRET);
await timed("a value already sent became a secret", () => skills.current());
