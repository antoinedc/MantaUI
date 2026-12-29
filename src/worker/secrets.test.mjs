// The secret files of a task on its machine (secrets.mjs): a made-up server, a made-up home.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { SECRETS_DIRNAME } from "../shared/paths.mjs";
import { createSecretFiles } from "./secrets.mjs";

const RUN = { jobId: "j1", attempt: 1 };
const reply = (status, body) => ({ status, ok: status < 300, json: async () => (typeof body === "string" ? JSON.parse(body) : body) });

async function setup(t, answer) {
  const home = await mkdtemp(join(tmpdir(), "manta-sf-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const asked = [];
  const files = createSecretFiles({ api: async (path) => (asked.push(path), answer(path, asked.length)), home, retryForMs: 60, pauseMs: 5 });
  return { files, asked, root: join(home, SECRETS_DIRNAME) };
}
const two = () => reply(200, { secrets: [{ path: "EVERY", value: "one" }, { path: "sessions/ses_1/.project/TOKEN", value: "two" }] });

test("the files are written where the box would have them, readable by the task alone", async (t) => {
  const { files, asked, root } = await setup(t, two);
  assert.equal(await files.bring(RUN), 2);
  await files.bring(RUN, { name: "TOKEN" });
  assert.deepEqual(asked, ["/worker/v1/runs/j1/1/secrets", "/worker/v1/runs/j1/1/secrets?key=TOKEN"]);
  for (const [path, value] of [["EVERY", "one"], ["sessions/ses_1/.project/TOKEN", "two"]]) {
    assert.equal(await readFile(join(root, path), "utf8"), value);
    assert.equal((await stat(join(root, path))).mode & 0o777, 0o600);
  }
  assert.equal((await stat(root)).mode & 0o777, 0o700);
});

test("clearing removes every file; the folder itself stays", async (t) => {
  const { files, root } = await setup(t, two);
  await files.clear(); // nothing there yet
  await files.bring(RUN);
  await files.clear();
  assert.deepEqual(await readdir(root), []);
});

test("a server out of reach is tried again; a refusal is final; errors carry no name or value", async (t) => {
  const flaky = await setup(t, (_p, n) => (n < 3 ? reply(502, {}) : two()));
  assert.equal(await flaky.files.bring(RUN), 2);
  const refused = await setup(t, () => reply(403, { error: "no" }));
  await assert.rejects(refused.files.bring(RUN, { name: "TOKEN" }), /refused this task's secrets \(HTTP 403\)/);
  assert.equal(refused.asked.length, 1);
  const broken = await setup(t, () => reply(200, '{"secrets":[{"value":"MARKER-VALUE"'));
  await assert.rejects(broken.files.bring(RUN), (e) => /could not be fetched/.test(e.message) && !e.message.includes("MARKER"));
  assert.equal(await (await setup(t, () => reply(404, {}))).files.bring(RUN), 0);
});

test("a path outside the folder is refused, and a secret the server sends no file for is an error", async (t) => {
  for (const path of ["../x", "a/../../x", "/etc/x", ""]) {
    const { files } = await setup(t, () => reply(200, { secrets: [{ path, value: "v" }] }));
    await assert.rejects(files.bring(RUN), /can't write/, path);
  }
  const none = await setup(t, () => reply(200, { secrets: [] }));
  await assert.rejects(none.files.bring(RUN, { name: "TOKEN" }), /no file for it/);
});

/** A real server and fetch: it says nothing, or sends the answer's head and half its body, and finishes only much later. */
async function stalled(t, what, options = {}) {
  const server = createServer((_req, res) => {
    if (what === "body") res.writeHead(200).write('{"secrets":[');
    setTimeout(() => res.end(what === "body" ? "]}" : '{"secrets":[]}'), 3000).unref();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => (server.closeAllConnections(), server.close()));
  const home = await mkdtemp(join(tmpdir(), "manta-sf-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const api = (path, init) => fetch(`http://127.0.0.1:${server.address().port}${path}`, init);
  return createSecretFiles({ api, home, retryForMs: 300, pauseMs: 5, ...options });
}

for (const what of ["response", "body"]) {
  test(`a stalled ${what} is cut at the limit, and a stop cuts it sooner`, async (t) => {
    const late = await stalled(t, what);
    let from = Date.now();
    await assert.rejects(late.bring(RUN), /could not be fetched \(no answer in time\)/);
    assert.ok(Date.now() - from < 1500, `${Date.now() - from} ms`);
    const waiting = await stalled(t, what, { retryForMs: 60_000 });
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 100);
    from = Date.now();
    await assert.rejects(waiting.bring(RUN, { signal: stop.signal }), { name: "AbortError" });
    assert.ok(Date.now() - from < 1500, `${Date.now() - from} ms`);
  });
}
