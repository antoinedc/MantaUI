// The context text of a tracker question (work modes W5b, spec §5.2, A5.1): a hold that is the user's raises one `due` context row in the transaction
// that writes it; the settle check's hand-over raises it when the question reaches the user; it is settled when the question leaves. Real request store.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequestStore } from "../requests/store.mjs";
import { DAY_MS, createTrackerEngine } from "./engine.mjs";
import { effectivePolicy } from "../autonomy.mjs";

const T0 = 1_800_000_000_000;
const P = "proj-1";
const SETUP = { labels: [{ name: "L1", handlers: ["h1"], next: [], oneAtATime: false }], rules: [] };
const you = { kind: "you", id: "user", project: P };
const sorter = { kind: "sorter", id: "s", project: P };
const MERGE_NOW = { reason: "user-visible", text: "Merge it now?", options: ["Merge it", "Hold it"], recommended: "Merge it", act: { kind: "merge" } };

function world(t, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "manta-context-raise-"));
  const w = { now: T0 };
  const store = createRequestStore({ path: join(dir, "state.sqlite"), now: () => w.now });
  const engine = createTrackerEngine({
    requestStore: store, setup: async () => SETUP, capabilities: async () => [{ slug: "h1", duties: ["handle L1"] }], now: () => w.now, autoKick: false,
    hasSeat: async () => true, ensureTrackerSession: async (project, existing) => existing ?? `ses_${project}`, launch: async () => ({ ok: false, error: "not wired" }),
    jobById: async () => null, ask: async () => ({ ok: false, code: "budget" }), postToManta: async () => ({ ok: true }),
    setTimer: () => ({ unref() {} }), clearTimer: () => {}, log: { warn() {} }, projectChoices: async () => [{ slug: P, name: "Proj" }], ...extra,
  });
  t.after(() => { engine.stop(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return Object.assign(w, { engine, store });
}
const idOf = async (w, title) => (await w.engine.file(you, { title, why: "because" })).item.id;
const askUser = (w, item, text) => w.engine.set(you, { item, ask: { reason: "scope", text } });
const rows = (w) => w.store.trackerHandle().all("SELECT key, kind, state, item_id, settled_at FROM context_text ORDER BY key").map((r) => ({ ...r }));
const holdSeq = (w, id) => w.engine.fleetView().waits.find((x) => x.itemId === id).holdSeq;
const dueRow = (id, seq) => ({ key: `q:item:${id}:${seq}`, kind: "question", state: "due", item_id: id, settled_at: null });
const settledOf = (w, id) => rows(w).filter((r) => r.item_id === id).map((r) => r.settled_at != null);

test("A5.1 a hold that is the user's raises exactly one due context row keyed by its hold; a hold of the lead's raises none", async (t) => {
  const w = world(t);
  const id = await idOf(w, "Something is wrong");
  await askUser(w, id, "Which part?");
  assert.deepEqual(rows(w), [dueRow(id, holdSeq(w, id))]);
  await w.engine.tick(); await w.engine.tick();
  assert.equal(rows(w).length, 1, "later passes raise nothing more");
  const looping = await idOf(w, "Loops");
  await w.engine.label(you, { item: looping, add: ["L1"], note: "first" });
  for (const note of ["again", "third"]) { await w.engine.label(you, { item: looping, remove: ["L1"], note: "x" }); await w.engine.label(you, { item: looping, add: ["L1"], note }); }
  assert.equal(w.engine.item(looping).held.reason, "label-repeat");
  assert.deepEqual(settledOf(w, looping), [], "the lead's hold is nobody's question yet: no row");
  assert.equal(rows(w).length, 1);
});

test("A5.1 a hold the settle check is looking at raises none; the pass that hands it to the user raises exactly one", async (t) => {
  const w = world(t, { settleChecks: true, autonomyPolicy: async () => effectivePolicy({ mode: "balanced" }) });
  const id = await idOf(w, "Ready to merge");
  await w.engine.set(sorter, { item: id, ask: MERGE_NOW });
  assert.equal(w.engine.item(id).held.settle.pending, true);
  assert.deepEqual(rows(w), [], "pending: not the user's yet");
  await w.engine.tick();
  assert.deepEqual(rows(w), [dueRow(id, holdSeq(w, id))], "handed to the user: one row");
  await w.engine.tick();
  assert.equal(rows(w).length, 1);
});

test("a question's context is settled when it is answered or dismissed, when the item closes, and the replaced question's when the next one is raised", async (t) => {
  const w = world(t);
  const answered = await idOf(w, "Answered");
  await askUser(w, answered, "Which part?");
  const answer = { waitId: answered, holdSeq: holdSeq(w, answered), answer: "Only the API" };
  await w.engine.answerWait(answer);
  const dismissed = await idOf(w, "Dismissed");
  await askUser(w, dismissed, "Which part again?");
  await w.engine.dismissWait({ waitId: dismissed, holdSeq: holdSeq(w, dismissed) });
  const closed = await idOf(w, "Closed");
  await askUser(w, closed, "Close it?");
  await w.engine.set(you, { item: closed, state: "done" });
  const replaced = await idOf(w, "Replaced");
  await askUser(w, replaced, "First?");
  await askUser(w, replaced, "Second?");
  assert.deepEqual([answered, dismissed, closed].map((id) => settledOf(w, id)), [[true], [true], [true]]);
  assert.deepEqual(settledOf(w, replaced), [true, false], "the first question is settled, the second is the open one");
});

test("placing an item the tracker held for having no project settles that question's context; another question on the item keeps its own", async (t) => {
  const w = world(t);
  const loose = { ...you, project: null };
  const a = (await w.engine.file({ kind: "filer", project: null, filerKind: "agent", filerId: "a", capKey: "a", jobId: "job-a" }, { title: "Loose end", why: "no project known" })).item;
  const b = (await w.engine.file({ kind: "filer", project: null, filerKind: "agent", filerId: "a", capKey: "a", jobId: "job-a" }, { title: "Loose and asked", why: "no project known" })).item;
  w.now += DAY_MS + 1;
  await w.engine.tick();
  assert.equal(w.engine.item(a.id).held.reason, "no-project");
  await w.engine.set(loose, { item: b.id, ask: null });
  await w.engine.set(loose, { item: b.id, ask: { reason: "scope", text: "which part?" } });
  await w.engine.set(loose, { item: a.id, project: P });
  await w.engine.set(loose, { item: b.id, project: P });
  assert.deepEqual([settledOf(w, a.id), settledOf(w, b.id)], [[true], [true, false]]);
});
