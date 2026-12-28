#!/usr/bin/env node
// Start, read or stop the shared-knowledge test on this box (src/server/knowledge/notesTrial.mjs). Run by a maintainer only:
// no install, update or server start calls this.
//   node scripts/knowledge-trial.mjs start --id <id> --days 14 | status | stop

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { MAX_TRIAL_MS, activeTrial, trialFile } from "../src/server/knowledge/notesTrial.mjs";

const DAY = 24 * 3600 * 1000;
const USAGE = "usage: knowledge-trial.mjs start --id <id> --days <1-31> | status | stop";

function read() {
  try {
    return JSON.parse(readFileSync(trialFile(), "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

function write(trial) {
  mkdirSync(dirname(trialFile()), { recursive: true });
  writeFileSync(`${trialFile()}.tmp`, `${JSON.stringify(trial)}\n`);
  renameSync(`${trialFile()}.tmp`, trialFile());
}

const describe = (t) => `test "${t.id}" from ${new Date(t.startsAt).toISOString()} (${t.startsAt}) to ${new Date(t.endsAt).toISOString()} (${t.endsAt})`;

function main() {
  const { values, positionals } = parseArgs({ options: { id: { type: "string" }, days: { type: "string" } }, allowPositionals: true });
  const command = positionals[0];
  const now = Date.now();
  if (command === "start") {
    const days = Number(values.days);
    if (!values.id || !(days > 0 && days * DAY <= MAX_TRIAL_MS)) throw new Error(USAGE);
    const running = activeTrial(now);
    if (running) throw new Error(`already on: ${describe(running)}; stop it first`);
    if (read()?.id === values.id) throw new Error(`the id "${values.id}" was used by the last test; pick another`);
    const trial = { id: values.id, startsAt: now, endsAt: now + days * DAY };
    write(trial);
    console.log(`started: ${describe(trial)}`);
  } else if (command === "status") {
    const trial = read();
    console.log(!trial ? "no test on this box" : `${activeTrial(now) ? "on" : "off"}: ${describe(trial)}`);
  } else if (command === "stop") {
    if (!activeTrial(now)) return console.log("no test is on");
    const trial = { ...read(), endsAt: now };
    write(trial);
    console.log(`stopped: ${describe(trial)}`);
  } else throw new Error(USAGE);
}

try {
  main();
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
