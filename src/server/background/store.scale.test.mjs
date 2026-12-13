// Spec 2026-12-13 §1/§5: at 100× the replay's receipt volume (19,600 receipts) the per-event queries must be answered from an
// index, never by walking a chain's settled history. Plans are read from SQLite itself; the clock check is deliberately loose.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createBackgroundStore, HEAD_SQL, CAP_SQL, FAILED_SQL } from "./store.mjs";

const TOTAL = 19_600;
const CHAINS = 20;

test("100x volume: a chain's head, the external cap count and the failed count read a partial index; list pages stay bounded", () => {
  const dir = mkdtempSync(join(tmpdir(), "bg-scale-"));
  const path = join(dir, "state.sqlite");
  const store = createBackgroundStore({ path, warn: () => {} });
  try {
    store.get("nothing"); // creates the schema; the volume is then seeded in ONE transaction (19,600 fsynced commits would take minutes)
    const seed = new DatabaseSync(path);
    seed.exec("BEGIN");
    const ins = seed.prepare(
      `INSERT INTO receipt (id, ukey, origin, event_key, source_ref, session_id, chain_root, mode, led, envelope, payload_hash, content_hash, created_at, settled_at, state, message_id, due_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    for (let i = 0; i < TOTAL; i++) {
      const chain = `ses_${i % CHAINS}`;
      const waiting = i >= TOTAL - CHAINS; // the newest per chain is still owed; everything before it is settled
      ins.run(`id${i}`, `${chain}|webhook|k${i}`, "webhook", `k${i}`, "h", chain, chain, "drain", "led", JSON.stringify({ text: `check ${i}` }), "p", "c", 1000 + i, waiting ? null : 2000 + i, waiting ? "waiting" : "posted", waiting ? null : `msg_${i}`, 1000 + i);
    }
    seed.exec("COMMIT");
    seed.close();
    const ro = new DatabaseSync(path, { readOnly: true });
    for (const [name, sql] of [["head", HEAD_SQL], ["cap", CAP_SQL], ["failed", FAILED_SQL]]) {
      const plan = ro.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("ses_3").map((r) => r.detail).join(" | ");
      assert.match(plan, /USING (COVERING )?INDEX receipt_(pending|failed)/, `${name}: ${plan}`);
    }
    const planPage = ro.prepare("EXPLAIN QUERY PLAN SELECT * FROM receipt WHERE chain_root = ? AND orphan = 0 AND seq < ? ORDER BY seq DESC LIMIT 26").all("ses_3", 99999).map((r) => r.detail).join(" | ");
    assert.match(planPage, /INDEX receipt_chain_seq/);
    ro.close();

    const t0 = performance.now();
    for (let i = 0; i < 200; i++) {
      assert.ok(store.headOf(`ses_${i % CHAINS}`));
      store.failedCount({ chainRoot: `ses_${i % CHAINS}` });
      assert.equal(store.page({ chainRoot: `ses_${i % CHAINS}` }).length, 26);
    }
    assert.ok(performance.now() - t0 < 3000, "600 indexed reads over 19,600 receipts stay far below a second each");
    assert.equal(store.dueChains(Number.MAX_SAFE_INTEGER).length, CHAINS);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
