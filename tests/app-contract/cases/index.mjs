// cases/index.mjs — every case, in the ORDER they run. Order matters: the cases share one seeded box (fixture/seed.mjs) and later cases see what
// earlier ones changed. record.mjs and run.mjs run them in this order, so recorded and replayed state evolve identically.
//
// A case: { id, area, title, surfaces: [surface ids it exercises], slow?, local?, run(ctx) }. `surfaces` is checked three ways: by
// inventory.mjs (each must exist in the inventory — a typo or a removed channel fails), by record.mjs (the case must really have
// exercised each one) and by run.mjs (the same on replay).

import { cases as pairing } from "./pairing.mjs";
import { cases as topologyCases } from "./topology.mjs";
import { cases as chat } from "./chat.mjs";
import { cases as jobs } from "./jobs.mjs";
import { cases as work } from "./work.mjs";
import { cases as files } from "./files.mjs";
import { cases as tools } from "./tools.mjs";
import { cases as terminals } from "./terminals.mjs";
import { cases as channels } from "./channels.mjs";
import { cases as events } from "./events.mjs";
import { cases as extras } from "./chat-extras.mjs";

const byId = (list) => Object.fromEntries(list.map((c) => [c.id, c]));
const t = byId(topologyCases);
const c = byId(chat);
const w = byId(work);
const f = byId(files);
const tl = byId(tools);

export const CASES = [
  pairing[0],
  pairing[1],
  t["projects-read"],
  c["chat-read"],
  c["chat-send-stream"],
  c["chat-tool-turn"],
  c["chat-question"],
  c["chat-abort"],
  c["chat-inbox"],
  c["chat-sessions"],
  ...extras,
  ...jobs,
  w["tracker"],
  w["routines"],
  w["schedules"],
  w["webhooks-secrets"],
  f["files"],
  f["pages-widgets-outbox"],
  tl["tools-session"],
  tl["tools-box"],
  tl["push-notify"],
  ...terminals,
  ...events,
  ...channels,
  t["projects-mutate"],
  c["chat-thread"],
  pairing[2], // unpairs the whole box: always last
].filter(Boolean);

export const AREAS = [...new Set(CASES.map((x) => x.area))];
