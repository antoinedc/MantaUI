// The frozen conformance suite and the protocol's own seeded simulation, with this store in place of memStore: a copy of the protocol
// package whose memStore.mjs hands out the SQLite store is given to them (the mechanism of the mutation runner). Nothing frozen is edited.
// The store is copied beside it, so that both see one `BadPart`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));

function swappedPackage(t) {
  const root = mkdtempSync(join(tmpdir(), "manta-proto-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const path of ["shared/workerProtocol", "shared/paths.mjs", "coordinator/store"]) cpSync(here(`../../${path}`), join(root, path), { recursive: true });
  const dir = join(root, "shared/workerProtocol");
  const marker = join(root, "used");
  writeFileSync(
    join(dir, "memStore.mjs"),
    `import { writeFileSync } from "node:fs";
import { createSqliteStore } from "../../coordinator/store/sqliteStore.mjs";
export const memStore = () => (writeFileSync(${JSON.stringify(marker)}, "sqlite"), createSqliteStore(":memory:"));
`,
  );
  return { dir, marker };
}

test("every conformance scenario passes on the SQLite store", { timeout: 600000 }, async (t) => {
  const { dir, marker } = swappedPackage(t);
  const seeds = process.env.MANTA_CONFORMANCE_SEEDS ?? "5";
  const r = spawnSync(process.execPath, [here("../../../tests/worker-conformance/run.mjs"), "--seeds", seeds], { encoding: "utf8", maxBuffer: 1 << 28, env: { ...process.env, MANTA_PROTOCOL_DIR: dir } });
  assert.equal(r.status, 0, `${r.stdout.split("\n").filter((l) => /[1-9]\d* failed$/.test(l)).join("\n")}\n${r.stderr.slice(0, 3000)}`);
  assert.match(r.stdout, /all scenarios passed/);
  assert.ok(existsSync(marker), "the SQLite store was not the one used");
});

test("seeded crash simulation passes on the SQLite store", { timeout: 600000 }, async (t) => {
  const { dir } = swappedPackage(t);
  const { simulate } = await import(pathToFileURL(join(dir, "simulation.mjs")).href);
  for (let seed = 1; seed <= Number(process.env.MANTA_SIMULATION_SEEDS ?? 100); seed++) await simulate(seed);
});
