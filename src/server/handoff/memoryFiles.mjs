// The handoff store's file operations in memory, for tests (store.mjs `createHandoffFiles` is the real one).
//
// Every step a real write goes through is a place the process can die (`dieAt = n` stops everything from the nth
// step on: the promise never settles, as in a dead process). `powerCut()` additionally loses what was never made
// durable: a rename into the record folder that the folder was not synced after is undone. The main file is not
// flushed, as before this store.
//
// The main file lands as soon as it is written (no extra turns of the event loop), like the engine tests' plain disk.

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
      const mine = (held = { wait, reach });
      return {
        reached,
        open: () => {
          if (held === mine) held = null;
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
      if (dies()) await hang(); // the temp file is being written
      if (fs.refuseMain) throw new Error("disk full");
      if (dies()) await hang(); // before the rename
      fs.main = data;
      fs.bytes += Buffer.byteLength(data);
      if (dies()) await hang(); // after the rename
    },
    async writeRecord(id, data) {
      if (dies()) await hang(); // the temp file is being written
      if (held) {
        held.reach();
        await held.wait;
      }
      if (fs.refuseRecords) throw new Error("disk full");
      if (dies()) await hang(); // before the flush
      if (dies()) await hang(); // flushed, before the rename
      if (!unsynced.has(id)) unsynced.set(id, fs.records.get(id));
      fs.records.set(id, data);
      fs.bytes += Buffer.byteLength(data);
      fs.recordWrites++;
      if (dies()) await hang(); // renamed, the folder not yet synced
    },
    async syncRecords() {
      if (dies()) await hang();
      if (fs.refuseSync) throw new Error("sync failed");
      unsynced = new Map();
      if (dies()) await hang();
    },
    async removeRecord(id) {
      if (dies()) await hang();
      fs.records.delete(id);
      if (dies()) await hang();
    },
  };

  /** Count one step; true when the process dies here (or already has). */
  function dies() {
    if (!fs.dead && ++fs.ops >= fs.dieAt) fs.dead = true;
    return fs.dead;
  }
  return fs;
}

const hang = () => new Promise(() => {});
