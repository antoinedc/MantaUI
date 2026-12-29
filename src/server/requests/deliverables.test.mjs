import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, stat, readFile, symlink } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { createDeliverables } from "./deliverables.mjs";
import { DatabaseSync } from "node:sqlite";

const request = { projectSlug: "sample", requestId: "req_one" };
const producer = { sessionId: "ses_one", messageId: "msg_one", callId: "call_one", attemptId: null, executionId: null };
async function world(t) {
  const root = await mkdtemp(join(tmpdir(), "deliverables-"));
  let time = 1000;
  const storeRoot = join(root, "store");
  const store = createDeliverables({ root: storeRoot, now: () => time });
  t.after(async () => { store.close?.(); await rm(root, { recursive: true, force: true }); });
  const path = join(root, "table.html");
  await writeFile(path, "<button>First</button>");
  return { store, path, storeRoot, advance: (ms) => { time += ms; } };
}
test("fractional filesystem expiry is conservatively stored as integer milliseconds for core receipts", async (t) => {
  const { store, path } = await world(t);
  const r = await store.capture({ tool: "send_file", input: { path, ttlHours: 24 }, filePath: path, producer });
  const completed = await store.complete(r.id, { expiresAt: 12345.75 });
  assert.equal(completed.expiresAt, 12345);
  const fractional = await store.capture({ tool: "send_file", input: { path, ttlHours: 0.0000004 }, filePath: path, producer: { ...producer, callId: "fractional" } });
  assert.equal(fractional.expiresAt, 1001);
});
test("same-name captures keep both exact versions and a call retry never recaptures changed source", async (t) => {
  const { store, path } = await world(t);
  const input = { path, ttlHours: 24 };
  const first = await store.capture({ tool: "send_file", input, filePath: path, producer, request, requestRevision: 1 });
  await store.complete(first.id, { expiresAt: 86_401_000 });
  await writeFile(path, "<button>Second</button>");
  const second = await store.capture({ tool: "send_file", input, filePath: path, producer: { ...producer, callId: "call_two" }, request, requestRevision: 2 });
  await store.complete(second.id, { expiresAt: 86_401_000 });
  assert.notEqual(first.id, second.id);
  assert.equal((await store.read(first.id)).bytes.toString(), "<button>First</button>");
  assert.equal((await store.read(second.id)).bytes.toString(), "<button>Second</button>");
  assert.equal((await store.capture({ tool: "send_file", input, filePath: path, producer, request, requestRevision: 1 })).id, first.id);
  await assert.rejects(store.capture({ tool: "send_file", input: { ...input, ttlHours: 48 }, filePath: path, producer, request, requestRevision: 1 }), { code: "invalid_input" });
  await assert.rejects(store.capture({ tool: "send_file", input, filePath: path, producer, request: { ...request, requestId: "req_sibling" }, requestRevision: 1 }), { code: "scope_mismatch" });
});
test("expiry is enforced before cleanup; stopped publications retain metadata but never bytes access", async (t) => {
  const { store, path, advance, storeRoot } = await world(t);
  const r = await store.capture({ tool: "serve_page", input: { filePath: path, subdomain: "preview", ttlHours: 1 }, filePath: path, producer, request, requestRevision: 1 });
  await store.complete(r.id, { expiresAt: 2000, publicationId: "pub_one" });
  assert.equal((await stat(storeRoot)).mode & 0o777, 0o700);
  assert.equal((await stat(join(storeRoot, "receipts.sqlite"))).mode & 0o777, 0o600);
  advance(1000);
  await assert.rejects(store.read(r.id), { code: "expired" });
  assert.equal((await readFile(store.snapshotPath(r.id))).toString(), "<button>First</button>");
  await store.sweep();
  await assert.rejects(readFile(store.snapshotPath(r.id)), { code: "ENOENT" });
  assert.equal(store.get(r.id).sha256, r.sha256);
  const next = await store.capture({ tool: "serve_page", input: { subdomain: "preview", ttlHours: 0 }, filePath: path, producer: { ...producer, callId: "call_two" }, request, requestRevision: 1 });
  await store.complete(next.id, { publicationId: "pub_one" });
  const foreign = await store.capture({ tool: "serve_page", input: { subdomain: "another-page", ttlHours: 0 }, filePath: path, producer: { ...producer, callId: "call_three" }, request: { ...request, requestId: "req_other" }, requestRevision: 1 });
  await store.complete(foreign.id, { publicationId: "pub_one" });
  store.stopPublication("pub_one", "preview");
  await assert.rejects(store.read(next.id), { code: "stopped" });
  assert.equal((await store.read(foreign.id)).bytes.toString(), "<button>First</button>");
});
test("pending registration survives restart; immutable bytes detect modification, missing files and reassignment", async (t) => {
  const { store, path } = await world(t);
  const r = await store.capture({ tool: "send_file", input: { path }, filePath: path, producer });
  store.close();
  await assert.rejects(store.read(r.id), { code: "pending" });
  store.assign(r.id, request, 1);
  assert.throws(() => store.assign(r.id, { ...request, requestId: "req_sibling" }, 1), { code: "scope_mismatch" });
  await store.complete(r.id, {});
  await writeFile(store.snapshotPath(r.id), "tampered");
  await assert.rejects(store.read(r.id), { code: "changed" });
  await rm(store.snapshotPath(r.id));
  await assert.rejects(store.read(r.id), { code: "missing" });
});
test("crash after snapshot rename recovers the same pending receipt without reopening a changed or deleted source", async (t) => {
  const { store, path, storeRoot } = await world(t);
  const args = { tool: "send_file", input: { path }, filePath: path, producer };
  const r = await store.capture(args);
  store.close();
  // Isolated fault injection: rename committed but the captured-state write
  // did not. This is not a production-store edit or a second implementation.
  const db = new DatabaseSync(join(storeRoot, "receipts.sqlite"));
  db.prepare("UPDATE receipt SET data=? WHERE id=?").run(JSON.stringify({ ...r, state: "pending" }), r.id);
  db.close();
  await rm(path);
  const recovered = await store.capture(args);
  assert.equal(recovered.id, r.id);
  await store.complete(r.id, {});
  assert.equal((await store.read(r.id)).bytes.toString(), "<button>First</button>");
});
test("permission refusal is explicit for both capture and content; no alternate source is used", async (t) => {
  const { path, storeRoot, store } = await world(t);
  const r = await store.capture({ tool: "send_file", input: { path }, filePath: path, producer });
  await store.complete(r.id, {});
  const denied = createDeliverables({ root: storeRoot, now: () => 1000, files: { openPath: async () => ({ ok: false, reason: "permission" }) } });
  t.after(() => denied.close());
  await assert.rejects(denied.capture({ tool: "send_file", input: { path }, filePath: path, producer: { ...producer, callId: "call_denied" } }), (e) => e.code === "permission" && e.status === 403);
  await assert.rejects(denied.read(r.id), (e) => e.code === "permission" && e.status === 403);
});

test("a link to a file in the hidden folder is not captured", async (t) => {
  const { store, path } = await world(t);
  const top = await mkdtemp(join(tmpdir(), "deliverables-hidden-"));
  const before = process.env.MANTA_STATE_HOME;
  t.after(async () => {
    process.env.MANTA_STATE_HOME = before;
    await rm(top, { recursive: true, force: true });
  });
  process.env.MANTA_STATE_HOME = join(top, "home");
  const hidden = join(top, `.manta-${userInfo().username}`);
  await mkdir(join(hidden, "bin"), { recursive: true });
  await writeFile(join(hidden, "bin", "manta-lock"), "launcher");
  await writeFile(join(hidden, "kept.txt"), "invented-secret-value");
  const linked = `${path}.link`;
  await symlink(join(hidden, "kept.txt"), linked);
  await assert.rejects(store.capture({ tool: "send_file", input: { path: linked }, filePath: linked, producer }), { code: "invalid_input", message: /secret files/ });
});
