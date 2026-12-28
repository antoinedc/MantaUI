// The box's store of a person's changes to a page (docs/superpowers/specs/2026-12-28-visual-mockups-technical.md P1.4, P1.5), through its `/rpc` channels.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { openFixture, input } from "./artifactFixture.mjs";
import { RETENTION_MS } from "./artifactBook.mjs";
import { buildArtifactHandlers } from "./artifactRpc.mjs";
import { createPageChanges } from "./pageChanges.mjs";
import { createRequestStore } from "../requests/store.mjs";
import { dispatch } from "../rpc.mjs";
import { changeId, sampleChange, sampleDraw } from "../../shared/pageChanges.sample.mjs";

const T0 = 1_800_000_000_000;

function setup() {
  const clock = { t: T0 };
  const events = [], warnings = [];
  const fx = openFixture({ now: () => clock.t });
  const changes = createPageChanges({ handle: fx.handle, book: fx.book, publish: (e) => events.push(e), now: () => clock.t });
  const h = buildArtifactHandlers(fx.book, { changes, warn: (...a) => warnings.push(a.join(" ")) });
  const call = (channel, arg) => dispatch(h, channel, [arg]);
  const version = (title = "page:mock") => fx.book.record(input({ kind: "page", source: "deliver", versionKey: title, createdAt: ++clock.t, payload: { pageId: "a".repeat(64) } })).row.id;
  const id = version();
  const read = (at = id) => call("artifacts:page-changes", { id: at });
  const write = (set, remove = [], at = id) => call("artifacts:page-changes-write", { id: at, set, remove });
  const send = (sent, at = id, line = "") => call("artifacts:page-changes-sent", { id: at, sent, line });
  const check = (results, at) => call("artifacts:page-changes-checked", { id: at, results });
  return { fx, clock, events, warnings, h, call, version, id, read, write, send, check };
}
const run = (name, fn) => test(name, async () => { const t = setup(); try { await fn(t); } finally { t.fx.close(); } });
const of = (doc, c) => doc.changes.find((x) => x.id === c.id);
const ref = (doc, c) => ({ id: c.id, rev: of(doc, c).rev });
const resize = (over = {}) => sampleChange({ edits: { size: { from: { w: 290, h: 40 }, to: { w: 274 } } }, ...over });
const sizes = (c, w) => ({ id: c.id, how: "id", size: { w, h: 40 } });

run("a write is kept under the page's lineage, with the box's own state, number and revision, and says so on the bus", async ({ fx, id, events, read, write }) => {
  const c = sampleChange();
  const out = await write([{ ...c, state: "sent", sent: { on: id, version: 7, at: 1 }, outcome: { result: "built" }, rev: 40 }]);
  const lineage = (await fx.book.get({ id })).page.lineage;
  assert.equal(out.v, 1);
  assert.equal(out.lineage, lineage);
  assert.deepEqual(out.refused, []);
  assert.deepEqual(of(out, c), { ...c, n: 1, state: "draft", sent: null, outcome: null, rev: 1 });
  assert.equal(out.rev, 1);
  assert.deepEqual((await read()).changes, out.changes);
  assert.deepEqual(events, [{ kind: "page.changes", payload: { lineage, rev: 1 } }]);
  await write([c]);
  assert.equal(events.length, 1, "nothing changed: no new revision, no hint");
  assert.equal((await read()).rev, 1);
});

run("words about the whole page are kept with a null target", async ({ read, write }) => {
  const c = sampleChange({ target: null, text: "make the whole thing calmer" });
  await write([c]);
  const kept = of(await read(), c);
  assert.equal(kept.target, null);
  assert.equal(kept.text, "make the whole thing calmer");
});

run("every version of a page reads the same changes, and another page none of them", async ({ version, read, write }) => {
  const c = sampleChange();
  await write([c]);
  assert.equal((await read(version())).changes.length, 1);
  assert.equal((await read(version("page:other"))).changes.length, 0);
});

run("an unknown id, something that isn't a page, and a lineage named by the client are not accepted", async ({ fx, call, write }) => {
  const file = fx.book.record(input()).row.id;
  for (const channel of ["artifacts:page-changes", "artifacts:page-changes-write", "artifacts:page-changes-sent", "artifacts:page-changes-checked"]) {
    const arg = (id) => ({ id, set: [], remove: [], sent: [], line: "", results: [] });
    await assert.rejects(call(channel, arg(file)), (e) => e.rpcStatus === 400 && e.message === "This artifact is not a page", channel);
    await assert.rejects(call(channel, arg("art_00000000-0000-0000-0000-000000000000")), (e) => e.rpcStatus === 404, channel);
    await assert.rejects(call(channel, arg("not-an-id")), (e) => e.rpcStatus === 400, channel);
  }
  await assert.rejects(write([{ ...sampleChange(), lineage: "0".repeat(24) }]), (e) => e.rpcStatus === 400 && e.message === "That change can’t be kept: it is not in the expected form.");
});

run("a write with one bad change keeps none of it and says why in words", async ({ read, write }) => {
  await assert.rejects(write([sampleChange(), sampleChange({ text: "a".repeat(4001) })]),
    (e) => e.rpcStatus === 400 && e.message === "That change can’t be kept: the note is longer than 4,000 characters.");
  assert.equal((await read()).changes.length, 0);
});

run("one request takes 100 changes, 200 removals and 100 results, not one more", async ({ id, read, write, send, check }) => {
  const hundred = Array.from({ length: 100 }, () => sampleChange());
  assert.equal((await write(hundred, Array.from({ length: 200 }, () => changeId()))).changes.length, 100);
  await assert.rejects(write([...hundred, sampleChange()]), /the write has more than 100 entries/);
  await assert.rejects(write([], Array.from({ length: 201 }, () => changeId())), /the removal has more than 200 entries/);
  const refs = hundred.map((c) => ({ id: c.id, rev: 1 }));
  await send(refs);
  assert.equal((await read()).changes.filter((c) => c.state === "sent").length, 100);
  await assert.rejects(send([...refs, refs[0]]), /the sent list has more than 100 entries/);
  const results = hundred.map((c) => ({ id: c.id, how: "none" }));
  await check(results, id);
  await assert.rejects(check([...results, results[0]], id), /the results has more than 100 entries|more than 100/);
});

run("a page keeps 100 unsent changes: the 101st is refused in words, and sending makes room", async ({ read, write, send }) => {
  const hundred = Array.from({ length: 100 }, () => sampleChange());
  await write(hundred);
  const one = sampleChange();
  await assert.rejects(write([one]), (e) => e.rpcStatus === 409 && e.message === "This page already has 100 changes waiting. Send them or remove some.");
  // in a write that also changes something, the rest is kept and the one that did not fit is named
  const edited = { ...hundred[0], text: "again" };
  const mixed = await write([edited, one]);
  assert.deepEqual(mixed.refused, [{ id: one.id, why: "full" }]);
  assert.equal(of(mixed, edited).text, "again");
  assert.equal(mixed.changes.length, 100);
  // a removal in the same write makes room
  assert.deepEqual((await write([one], [hundred[1].id])).refused, []);
  await send([ref(await read(), one)]);
  assert.equal((await write([sampleChange()])).changes.length, 101);
});

run("two writers on different changes are both kept; on the same change the last one wins", async ({ read, write }) => {
  const a = sampleChange(), b = sampleChange();
  await write([a]);
  await write([b]);
  await write([{ ...a, text: "first device" }]);
  await write([{ ...a, text: "second device" }]);
  const doc = await read();
  assert.equal(doc.changes.length, 2);
  assert.equal(of(doc, a).text, "second device");
  assert.equal(of(doc, a).n, 1);
});

run("a free number is kept, and two new changes asking for the same one end with two numbers", async ({ write, read }) => {
  const a = sampleChange({ n: 5 }), b = sampleChange({ n: 5 });
  await write([a]);
  await write([b]);
  const doc = await read();
  assert.equal(of(doc, a).n, 5);
  assert.equal(of(doc, b).n, 6);
});

run("a number that was sent never comes back, even after its change is removed", async ({ read, write, send }) => {
  const a = sampleChange(), b = sampleChange();
  await write([a, b]);
  await send([ref(await read(), b)]);
  await write([], [a.id, b.id]);
  const c = sampleChange({ n: 2 }), d = sampleChange({ n: 1 });
  await write([c, d]);
  const doc = await read();
  assert.equal(of(doc, c).n, 3);
  assert.equal(of(doc, d).n, 4);
});

run("Send marks what was sent with the latest version; a change edited after Send started stays a draft", async ({ version, id, clock, read, write, send, events }) => {
  const a = sampleChange(), b = sampleChange();
  await write([a, b]);
  const before = await read();
  await write([{ ...b, text: "changed while sending" }]);
  const latest = version();
  const doc = await send([ref(before, a), ref(before, b)], id, "2 changes to Sandboxes");
  assert.equal(of(doc, a).state, "sent");
  assert.deepEqual(of(doc, a).sent, { on: latest, version: 2, at: clock.t });
  assert.equal(of(doc, b).state, "draft");
  assert.equal(of(doc, b).text, "changed while sending");
  assert.deepEqual(doc.sentLine, { text: "2 changes to Sandboxes", version: 2 });
  const hints = events.length;
  await send([ref(before, a)], id, "2 changes to Sandboxes");
  assert.equal(events.length, hints, "a repeated Send changes nothing");
});

run("a sent change can't be rewritten, but can be removed", async ({ read, write, send }) => {
  const a = sampleChange();
  await write([a]);
  await send([ref(await read(), a)]);
  const out = await write([{ ...a, text: "rewritten", state: "draft" }]);
  assert.deepEqual(out.refused, [{ id: a.id, why: "sent" }]);
  assert.equal(of(out, a).text, a.text);
  assert.equal(of(out, a).state, "sent");
  assert.equal((await write([], [a.id])).changes.length, 0);
});

run("checked: the box decides the outcome, for sent changes older than the version measured; the first answer for a version stands", async ({ version, id, clock, read, write, send, check }) => {
  const a = resize(), draft = resize();
  await write([a, draft]);
  await send([ref(await read(), a)]);
  // the version it was sent for is not newer than itself
  assert.equal(of(await check([sizes(a, 274)], id), a).outcome, null);
  const v2 = version();
  const first = await check([sizes(a, 290), sizes(draft, 274)], v2);
  assert.deepEqual(of(first, a).outcome, { on: v2, version: 2, at: clock.t, found: sizes(a, 290), result: "open", met: { size: false } });
  assert.equal(of(first, draft).outcome, null, "a draft is never checked");
  const second = await check([sizes(a, 274)], v2);
  assert.equal(of(second, a).outcome.result, "open");
  assert.equal(second.rev, first.rev);
  // still open: looked at again on the next version, and an older one never takes it back
  const v3 = version();
  assert.equal(of(await check([sizes(a, 274)], v3), a).outcome.result, "built");
  assert.equal(of(await check([sizes(a, 290)], v2), a).outcome.on, v3);
});

run("Delete with a reworded element (not found, its container unchanged) is 'gone', never 'built'", async ({ version, read, write, send, check }) => {
  const a = sampleChange({ edits: { gone: true } });
  await write([a]);
  await send([ref(await read(), a)]);
  const doc = await check([{ id: a.id, how: "none", fewer: false }], version());
  assert.equal(of(doc, a).outcome.result, "gone");
});

run("a page holds 500 rows: the oldest sent and settled ones go first, unsent ones never", async ({ fx, version, id, clock, read, write, send, check }) => {
  const batch = async (make, length = 99) => {
    const set = Array.from({ length }, make);
    clock.t += 1000;
    await write(set);
    const doc = await read();
    await send(set.map((c) => ref(doc, c)));
    return set;
  };
  const draft = sampleChange(); // the oldest row, words only, never sent
  await write([draft]);
  const open = await batch(() => resize()); // oldest sent, and never settled
  const words = await batch(() => sampleChange()); // words only: settled
  await batch(() => resize());
  await batch(() => resize());
  await batch(() => resize());
  await batch(() => resize(), 4);
  assert.equal((await read()).changes.length, 500);
  const fresh = sampleChange();
  const doc = await write([fresh]);
  assert.equal(doc.changes.length, 500);
  assert.equal(of(doc, draft)?.state, "draft", "an unsent one stays, however old");
  assert.equal(of(doc, words[0]), undefined, "the oldest settled row");
  assert.ok(of(doc, open[0]), "an older one still waiting for its answer stays");
  assert.equal(of(doc, fresh).n, 501);
});

run("a failure of the store is a fixed sentence, and the log never holds what was typed", async ({ fx, warnings, read, write }) => {
  await write([sampleChange({ text: "PRIVATE WORDS" })]);
  fx.handle.run("UPDATE page_change SET body='PRIVATE WORDS not json'");
  await assert.rejects(read(), (e) => e.rpcStatus === 503 && e.message === "Couldn’t save your changes. Trying again.");
  assert.match(warnings.join("\n"), /not readable/);
  assert.doesNotMatch(warnings.join("\n"), /PRIVATE/);
  const off = buildArtifactHandlers(fx.book);
  await assert.rejects(off["artifacts:page-changes"]({}), (e) => e.rpcStatus === 503);
});

run("prune removes a page's changes only with its last version", async ({ fx, version, id, clock, read, write, send }) => {
  const a = sampleChange(), other = sampleChange();
  await write([a]);
  await send([ref(await read(), a)], id, "sent");
  const elsewhere = version("page:other");
  await write([other], [], elsewhere);
  const count = () => [fx.handle.get("SELECT COUNT(*) AS n FROM page_change").n, fx.handle.get("SELECT COUNT(*) AS n FROM page_change_head").n];
  clock.t += RETENTION_MS / 2;
  const v2 = version();
  const keep = version("page:other");
  fx.book.seen(id);
  fx.book.seen(v2);
  clock.t = T0 + RETENTION_MS + 10_000; // v1 is past retention, v2 is not
  await fx.book.prune();
  assert.throws(() => fx.book.rowOf(id));
  assert.equal((await read(v2)).changes.length, 1);
  assert.deepEqual(count(), [2, 2]);
  clock.t += RETENTION_MS;
  await fx.book.prune(); // the other page's newest version is still Ready, so its changes stay
  assert.ok(fx.book.rowOf(keep));
  assert.deepEqual(count(), [1, 1]);
  assert.equal((await read(keep)).changes.length, 1);
});

test("a database from before these tables opens, keeps its data, and can store changes", async () => {
  const fx = openFixture();
  try {
    const id = fx.book.record(input({ kind: "page", versionKey: "page:old", payload: { pageId: "a".repeat(64) } })).row.id;
    fx.handle.run("DROP TABLE page_change");
    fx.handle.run("DROP TABLE page_change_head");
    const version = fx.handle.get("PRAGMA user_version").user_version;
    fx.store.close();
    const store = createRequestStore({ path: join(fx.dir, "state.sqlite") });
    const handle = store.trackerHandle();
    assert.equal(handle.get("SELECT id FROM artifact").id, id);
    assert.equal(handle.get("PRAGMA user_version").user_version, version);
    const changes = createPageChanges({ handle, book: { rowOf: () => ({ kind: "page" }) } });
    assert.equal(changes.write({ id, set: [sampleChange({ draw: sampleDraw() })], remove: [] }).changes.length, 1);
    store.close();
  } finally { fx.close(); }
});
