import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTopicStore } from "../src/server/topics/store.mjs";
import { BANDS, OTHER_BAND, bandOf, contentHashes, nameOf } from "./topic-resort-gate.mjs";

test("the pass marks are the brief's: Leasebot 1–2, Envie 10–17, ronda 3–6, mantaui 3–8, cantina 0–1, every other project 0–1; a project is named without its hash", () => {
  assert.deepEqual(BANDS, { leasebot: [1, 2], envie: [10, 17], ronda: [3, 6], mantaui: [3, 8], cantina: [0, 1] });
  assert.equal(nameOf("envie-e62e8dd2a3"), "envie");
  assert.equal(nameOf("plugin-builder-d874132f06"), "plugin-builder");
  assert.deepEqual(bandOf("leasebot-1386489c9a"), [1, 2]);
  assert.deepEqual(bandOf("airtranscript-c0c60a5fe9"), OTHER_BAND);
});

test("content hashes cover every table but the run bookkeeping, and change when a row does", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-test-"));
  const store = createTopicStore({ path: join(dir, "s.sqlite") });
  try {
    store.ensure();
    store.write(({ run }) => run("INSERT INTO topic (id, project_slug, thread_key, title, created_by) VALUES ('t','p','k','A','migration')"));
    const a = contentHashes(store);
    assert.ok(a.topic && a.topic_message && a.topic_replaced, "a table the file does not have yet reads as empty");
    assert.equal(a.topic_migration, undefined, "run bookkeeping is not content");
    store.write(({ run }) => run("UPDATE topic SET title = 'B' WHERE id = 't'"));
    const b = contentHashes(store);
    assert.notDeepEqual(a.topic, b.topic);
    assert.deepEqual(a.topic_message, b.topic_message);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
