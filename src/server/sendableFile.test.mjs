import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hiddenRoot, stateHome } from "../shared/paths.mjs";
// a home one level down, so that the folder beside it belongs to this file alone
process.env.MANTA_STATE_HOME = join(await mkdtemp(join(stateHome(), "sendable-")), "u");
const { pushArtifact } = await import("./outbox.mjs");
const { saveMedia } = await import("./media.mjs");
const { registerPage, readPage } = await import("./servePage.mjs");
const { publishPlanBundle } = await import("./planRender.mjs");
const { readConfinedFile } = await import("./work/confinedFile.mjs");
const { registerWidget, readWidget } = await import("./widgets.mjs");

const home = stateHome();
const secret = join(hiddenRoot(), ".manta-secrets", "projects", "b", "STAND_IN");
const auth = join(home, ".manta", "auth.json");
const plain = join(home, "work", "report.html");
const link = join(home, "work", "innocent.html");
const root = join(home, "out");

async function setup(t) {
  for (const [file, text] of [[secret, "VALUE-b"], [auth, "VALUE-token"], [plain, "<p>ok</p>"]]) {
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, text);
  }
  await rm(link, { force: true });
  await symlink(secret, link);
  t.after(() => rm(hiddenRoot(), { recursive: true, force: true }));
}

const tools = {
  send_file: (path) => pushArtifact(path, "ses_1", { root }),
  media_save: (path) => saveMedia({ sourcePath: path, sessionID: "ses_1" }, { pushArtifact: (p, s, o) => pushArtifact(p, s, { ...o, root }) }),
  serve_page: (path) => registerPage({ subdomain: "stand-in", filePath: path }, { load: () => [], save: async () => {}, baseUrl: "https://x.example" }),
};

for (const [name, send] of Object.entries(tools)) {
  test(`${name} refuses a secret file, named directly or through a link, and takes an ordinary one`, async (t) => {
    await setup(t);
    for (const path of [secret, link, auth]) {
      const result = await send(path);
      assert.equal(result.ok, false, path);
      assert.match(result.error, /Manta's own secret files/);
    }
    assert.equal((await send(plain)).ok, true);
  });
}

test("the copy is always a new file, and a served page is read by its real place", async (t) => {
  await setup(t);
  await mkdir(join(root, "ses_2"), { recursive: true });
  await symlink(secret, join(root, "ses_2", "report.html"));
  assert.equal((await pushArtifact(plain, "ses_2", { root })).ok, true);
  assert.equal(await readFile(secret, "utf8"), "VALUE-b");
  await tools.serve_page(plain);
  const page = join(home, ".manta", "pages", "stand-in", "index.html");
  await rm(page);
  await symlink(secret, page);
  assert.equal((await readPage("stand-in", { load: () => [], save: async () => {} })).ok, false);
});

test("a plan file and a delivered page that lead to a secret file are not read", async (t) => {
  await setup(t);
  await assert.rejects(readConfinedFile(join(home, ".."), secret, { maxBytes: 100 }), /inside this conversation's folder/);
  assert.equal((await readConfinedFile(join(home, "work"), "report.html", { maxBytes: 100 })).toString(), "<p>ok</p>");
  const result = await publishPlanBundle({ sessionID: "ses_1", file: "innocent.html", sessionDir: join(home, "work") }, { baseUrl: "https://x.example" });
  assert.equal(result.ok, false);
  assert.match(result.error, /Manta's own secret files/);
});

test("a widget whose stored file leads to a secret file is not served; an ordinary one is", async (t) => {
  await setup(t);
  const made = await registerWidget({ html: "<p>ok</p>" }, { load: () => [], save: async () => {}, baseUrl: "https://x.example" });
  const known = { load: () => [{ id: made.id }], save: async () => {} };
  assert.equal((await readWidget(made.id, known)).html.toString(), "<p>ok</p>");
  const file = join(home, ".manta", "widgets", made.id, "index.html");
  await rm(file);
  await symlink(secret, file);
  assert.equal((await readWidget(made.id, known)).ok, false);
});
