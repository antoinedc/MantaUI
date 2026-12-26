// The handoff store's file operations in memory, for tests (store.mjs `createHandoffFiles` is the real one).
//
// Every step a real write goes through is a place the process can die (`dieAt = n` stops everything from the nth
// step on: the promise never settles, as in a dead process). `powerCut()` additionally loses what was never made
// durable: a record file written without a flush comes back empty, and a rename into the record folder that the
// folder was not synced after is undone. The main file is not flushed, as before this store.

export function memoryFiles() {
  let unsynced = new Map(); // id -> what the name held before (undefined = nothing)
  let held = null;
  const fs = {
    main: null,
    records: new Map(), // id -> text
    ops: 0,
    dieAt: Infinity,
    dead: false,
    bytes: 0,
    recordWrites: 0,
    refuseMain: false,
    refuseRecords: false,
    refuseSync: false,

    /** Stop the next record writes until `open()`; `reached` resolves when the first one gets there. */
    holdRecordWrites() {
      let open;
      let reach;
      const wait = new Promise((r) => (open = r));
      const reached = new Promise((r) => (reach = r));
      held = { wait, reach };
      return {
        reached,
        open: () => {
          held = null;
          open();
        },
      };
    },
    powerCut() {
      for (const [id, before] of unsynced) {
        if (before === undefined) fs.records.delete(id);
        else fs.records.set(id, before);
      }
      unsynced = new Map();
    },
    /** The process is back: the same disk, working again. */
    revive() {
      fs.dead = false;
      fs.dieAt = Infinity;
    },

    readMain: () => (fs.main === null ? null : JSON.parse(fs.main)),
    listRecords: () => [...fs.records.keys()].map((id) => `${id}.json`),
    readRecord: (name) => fs.records.get(name.slice(0, -".json".length)),
    async writeMain(data) {
      await step(); // the temp file is being written
      if (fs.refuseMain) throw new Error("disk full");
      await step(); // before the rename
      fs.main = data;
      fs.bytes += Buffer.byteLength(data);
      await step(); // after the rename
    },
    async writeRecord(id, data) {
      await step(); // the temp file is being written
      if (held) {
        held.reach();
        await held.wait;
      }
      if (fs.refuseRecords) throw new Error("disk full");
      await step(); // before the flush
      await step(); // flushed, before the rename
      if (!unsynced.has(id)) unsynced.set(id, fs.records.get(id));
      fs.records.set(id, data);
      fs.bytes += Buffer.byteLength(data);
      fs.recordWrites++;
      await step(); // renamed, the folder not yet synced
    },
    async syncRecords() {
      await step();
      if (fs.refuseSync) throw new Error("sync failed");
      unsynced = new Map();
      await step();
    },
    async removeRecord(id) {
      await step();
      fs.records.delete(id);
      await step();
    },
  };

  async function step() {
    await null;
    if (fs.dead || ++fs.ops >= fs.dieAt) {
      fs.dead = true;
      await new Promise(() => {});
    }
  }
  return fs;
}
