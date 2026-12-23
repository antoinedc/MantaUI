import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { memStore } from "../../shared/workerProtocol/index.mjs";
import { createSqliteStore } from "./sqliteStore.mjs";
import { storeContract } from "./storeContract.mjs";

const dir = mkdtempSync(join(tmpdir(), "manta-contract-"));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const paths = new WeakMap();
const sqlite = (path = join(dir, `${++n}.sqlite`)) => {
  const s = createSqliteStore(path);
  paths.set(s, path);
  return s;
};

storeContract("memStore", memStore, (s) => {
  const next = memStore();
  next.load(s.dump());
  return next;
});
storeContract("sqlite", sqlite, (s) => sqlite(paths.get(s)));
