// OpenCode's database and the coordinator's store (tasks that ran on a machine), filled with the same conversations.
import { rmSync } from "node:fs";
import { splitRecord } from "../../shared/workerProtocol/index.mjs";
import { statePath } from "../../shared/paths.mjs";
import { createSqliteStore } from "../../coordinator/store/sqliteStore.mjs";
import { createFixtureDb, withFixtureDb } from "./opencodeV2DbFixture.mjs";

export const STORE = statePath("coordinator.sqlite");
export const T = 1_700_000_000_000;
export const DIR = "/repo-a";

export const removeStore = () => {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(STORE + suffix, { force: true });
};

/** OpenCode's database: the given conversations (`{ id, updated, records }`); it always knows the folder's project. */
export function engineSeed(convs) {
  return createFixtureDb({
    projectDirectories: [{ projectId: "prj_a", directory: DIR }],
    sessions: convs.map((c) => ({ id: c.id, projectId: "prj_a", directory: DIR, title: `title ${c.id}`, agent: "dev", timeCreated: c.updated, timeUpdated: c.updated })),
    messages: convs.flatMap((c) =>
      c.records.map((r) => {
        const { id, type, ...data } = r;
        return { id, sessionId: c.id, timeCreated: r.time.created, v2: { type, data } };
      }),
    ),
  });
}

/** The coordinator's store at its real place. Each: a conversation, plus how it is marked. */
export function writeStore(entries) {
  removeStore();
  for (const { conv: c, source = "bundle", closed, abandoned } of entries) {
    const store = createSqliteStore(STORE, { now: () => c.updated });
    store.tx(() => {
      const runKey = `job-${c.id}:1`;
      store.putRun({ key: runKey, run: { status: "terminal" }, params: { session: { id: c.id, title: `title ${c.id}` } }, abandoned });
      const open = { convId: `conv-${c.id}`, sessionId: c.id, projectId: "my-slug", workdir: { source, localPath: DIR }, agent: "dev" };
      store.putConv({ id: open.convId, runKey, closed, conv: { convId: open.convId, workerId: "w1", holders: ["w1"], open, prompts: [], asks: [] } });
      c.records.forEach((record, seq) => {
        for (const p of splitRecord(record, seq)) store.putPart({ convId: open.convId, sessionId: c.id, rev: 1, final: true, ...p }, { workerId: "w1", seq: 1, records: "opencode-2.0", era: 0 });
      });
    });
    store.close();
  }
}

/** OpenCode holds `local`, the store holds `stored` (null: no store file). */
export async function withFiles({ local = [], stored = null }, fn) {
  const fixture = await engineSeed(local);
  try {
    if (stored) writeStore(stored);
    else removeStore();
    return await withFixtureDb(fixture, fn);
  } finally {
    fixture.close();
    removeStore();
  }
}
