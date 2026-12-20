#!/usr/bin/env node
// Live parity gate for "the agents' conversation list from opencode's own database" (docs/reviews/2026-12-20-fix-design-backend-speed.md, brief B4). READ-ONLY.
//
// `agents:conversations` (and the profile's Conversations tab, which reads the same function) lists each agent's top-level, non-internal sessions in its home folder. It
// reads them from opencode's database in ONE query (`sessionsInDirectories`, a worker thread) and, when that can't be read, from opencode over HTTP, one listing per agent.
// This compares the two sources on the box as it is now:
//   1. per agent, the sessions of its home folder through both, with the filter `conversationsOfAgent` applies (top-level, not internal, the agent's own folder);
//   2. per agent, the conversation list `buildAgentConversations` makes from each (no task records, no handoff links: the SOURCES are what could differ);
//   3. the time each source took.
// Only reads: the agents folder, the opencode database opened read-only, and `GET` session lists through the box's own opencode client (its credential is read by that
// client, never printed here). Nothing is written.
//
//   node scripts/conversations-parity.mjs        (with the box's Node: /home/dev/manta/runtime/node/bin/node; needs node_modules next to the checkout)
// Exit 0 when no agent's list differs; 1 otherwise.
import { readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runDbTask, _shutdownOffload } from "../src/server/dbOffload.mjs";
import { listSessions } from "../src/server/opencode.mjs";
import { isMarkedInternal } from "../src/server/internalSessionMarker.mjs";
import { agentOfDirectory, buildAgentConversations } from "../src/server/agentConversations.mjs";

const root = process.env.MANTA_AGENTS_DIR || join(homedir(), ".manta", "agents");
const ms = (t) => `${Math.round(t)} ms`;
const spellings = (plain) => {
  try {
    const real = realpathSync(plain);
    return real === plain ? [plain] : [plain, real];
  } catch {
    return [plain];
  }
};
const agents = readdirSync(root, { withFileTypes: true })
  .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !e.name.startsWith("agents-removed-"))
  .map((e) => ({ slug: e.name, home: join(root, e.name, "home") }))
  .map((a) => ({ ...a, homes: spellings(a.home) }));
const mine = (sessions, a) => sessions.filter((s) => !s.parentID && !isMarkedInternal(s) && agentOfDirectory(s.directory, [a]) === a.slug);
const conversationsOf = (a, sessions) => buildAgentConversations({ slug: a.slug, sessions: mine(sessions, a) });
const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);

const lines = [];
const say = (s = "") => { lines.push(s); console.log(s); };
say("# Conversation-list parity gate (database vs opencode HTTP)");
say();
say(`- when: ${new Date().toISOString()}; node ${process.version}; ${agents.length} agent folders under ${root}`);

// 1. the database, one query. The first call of a process also starts the worker and opens the database; the second is what a screen pays on a running server.
let db, dbStart, dbQuery;
const dirs = agents.flatMap((a) => a.homes);
try {
  const t0 = performance.now();
  await runDbTask("sessionsInDirectories", { dirs: dirs.slice(0, 1), topLevelOnly: true }, { timeoutMs: 5_000 });
  dbStart = performance.now() - t0;
  const t1 = performance.now();
  db = (await runDbTask("sessionsInDirectories", { dirs, topLevelOnly: true }, { timeoutMs: 5_000 })).sessions;
  dbQuery = performance.now() - t1;
} catch (e) {
  say(`- DB read FAILED (${e?.code ?? e?.message ?? e}): the box would list each agent through opencode`);
  await _shutdownOffload();
  process.exit(1);
}

// 2. HTTP: one listing per agent home, as the fallback does
const tH = performance.now();
const http = new Map();
for (const a of agents) http.set(a.slug, (await listSessions(a.home)) ?? []);
const httpTime = performance.now() - tH;

// 3. per agent
const differing = [];
let sessionsCompared = 0;
say();
say("| agent | conversations (DB) | conversations (HTTP) | same |");
say("|---|---|---|---|");
for (const a of agents) {
  const fromDb = conversationsOf(a, db.filter((s) => agentOfDirectory(s.directory, [a]) === a.slug));
  const fromHttp = conversationsOf(a, http.get(a.slug));
  sessionsCompared += fromDb.length;
  // a session written between the two reads differs in `updatedAt` only: re-read both once before calling it a mismatch
  let ok = same(fromDb, fromHttp);
  if (!ok) {
    const again = (await runDbTask("sessionsInDirectories", { dirs: a.homes, topLevelOnly: true }, { timeoutMs: 5_000 })).sessions;
    ok = same(conversationsOf(a, again), conversationsOf(a, (await listSessions(a.home)) ?? []));
  }
  if (!ok) differing.push({ a, fromDb, fromHttp });
  say(`| ${a.slug} | ${fromDb.length} | ${fromHttp.length} | ${ok ? "yes" : "**NO**"} |`);
}
say();
say(`- conversations compared: ${sessionsCompared}; **agents whose list differs: ${differing.length}**`);
for (const { a, fromDb, fromHttp } of differing) {
  const ids = (l) => new Set(l.map((c) => c.id));
  const onlyDb = fromDb.filter((c) => !ids(fromHttp).has(c.id)).map((c) => c.id);
  const onlyHttp = fromHttp.filter((c) => !ids(fromDb).has(c.id)).map((c) => c.id);
  say(`  - ${a.slug}: only in DB [${onlyDb.join(", ")}]; only over HTTP [${onlyHttp.join(", ")}]; the rest differ in a field: ${onlyDb.length + onlyHttp.length === 0}`);
}

say();
say("## Timing");
say();
say(`- DB, one query for ${dirs.length} folders: **${ms(dbQuery)}** (one-time cost of the process's first call, worker start and opening the database: ${ms(dbStart)})`);
say(`- HTTP, ${agents.length} listings, one after another: ${ms(httpTime)}`);
say();
say(`## Result: ${differing.length === 0 ? "PASS" : "FAIL"}`);
await _shutdownOffload();
process.exit(differing.length === 0 ? 0 : 1);
