// The secret files of a task on its machine (secrets.mjs): a made-up server, a made-up home.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

test("clearing removes every file and can put them back; the folder itself stays", async (t) => {
  const { files, root } = await setup(t, two);
  await (await files.clear())(); // nothing there yet
  await files.bring(RUN);
  const restore = await files.clear();
  assert.deepEqual(await readdir(root), []);
  await restore();
  assert.equal(await readFile(join(root, "sessions/ses_1/.project/TOKEN"), "utf8"), "two");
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
