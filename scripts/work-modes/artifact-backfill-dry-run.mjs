#!/usr/bin/env node
// Dry run of the W2 artifact backfill against a READ-ONLY COPY of the request store: counts what the 7-day backfill would create, by kind.
//   sqlite3 -readonly ~/.manta/requests/state.sqlite ".backup /tmp/opencode/w2-state-copy.sqlite"
//   node scripts/work-modes/artifact-backfill-dry-run.mjs /tmp/opencode/w2-state-copy.sqlite
// It writes nothing: the copy is opened for lookups only, the outbox and the page registry are only listed, and `dryRun` skips every insert and the marker.
// A session the request store doesn't know is placed on the live box by the project registry (the session's folder); the script has no registry, so it
// prints the count twice: store-bound only (a floor) and with every such session assumed placeable (a ceiling).
import { createRequestStore } from "../../src/server/requests/store.mjs";
import { createArtifactBook } from "../../src/server/work/artifactBook.mjs";
import { createRunLookup } from "../../src/server/work/runLookup.mjs";
import { backfillArtifacts } from "../../src/server/work/artifactBackfill.mjs";
import { listOutbox } from "../../src/server/outbox.mjs";
import { loadPages } from "../../src/server/servePage.mjs";

const path = process.argv[2];
if (!path) { console.error("usage: artifact-backfill-dry-run.mjs <copy of state.sqlite>"); process.exit(2); }
const store = createRequestStore({ path });
const handle = store.trackerHandle();
const book = createArtifactBook({ handle });
const runs = createRunLookup({ handle });
const files = await listOutbox();
const pages = loadPages();
const common = { book, runs, listFiles: async () => files, loadPages: () => pages, pageUrl: (s) => `https://box.example/pages/${s}/`, dryRun: true };
const placed = new Set();
const floor = await backfillArtifacts({ ...common, projectOfSession: async () => null });
const ceiling = await backfillArtifacts({ ...common, projectOfSession: async (sid) => { placed.add(sid); return "registry-placed"; } });
console.log(JSON.stringify({ sources: { outboxFilesListed: files.length, pagesInRegistry: pages.length },
  storeBoundOnly: floor, withRegistryFallback: ceiling, sessionsNeedingTheRegistry: placed.size }, null, 2));
store.close();
