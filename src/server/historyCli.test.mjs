// `manta history "<SQL>"` and the shim line that gives existing boxes the command.
import { test } from "node:test";
import { strict as assert } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveFixtureSessions, createFixtureDb } from "./fixtures/opencodeV2DbFixture.mjs";
import { main } from "./historyCli.mjs";
import { ensureHistoryCommand } from "./historyShim.mjs";

async function history(dbPath, ...argv) {
  let out = "";
  let err = "";
  const code = await main(argv, { dbPath: () => dbPath, stdout: (s) => (out += s), stderr: (s) => (err += s) });
  return { code, rows: out.split("\n").filter(Boolean).map(JSON.parse), err };
}

test("one row per line, archived conversations included, under today's names; nothing can be written", async () => {
  const fx = await createFixtureDb({
    sessions: [{ id: "ses_old", title: "old" }, { id: "ses_new", title: "new" }],
    messages: [{ id: "msg_1", sessionId: "ses_old", data: { role: "user", text: "kept" } }],
  });
  try {
    await archiveFixtureSessions(fx.dbPath, ["ses_old"]);
    const got = await history(fx.dbPath, "select s.title, json_extract(m.data, '$.text') as text from session_v2 s left join session_message m on m.session_id = s.id order by s.id");
    assert.equal(got.code, 0);
    assert.deepEqual(got.rows, [{ title: "new", text: null }, { title: "old", text: "kept" }]);
    for (const sql of ["delete from session_message", "delete from main.session_message", "delete from arch.session_message"]) assert.equal((await history(fx.dbPath, sql)).code, 1, sql);
    assert.match((await history(fx.dbPath, "selec 1")).err, /syntax error/);
    const two = await history(fx.dbPath, "select 1; select 2");
    assert.deepEqual([two.code, two.rows], [1, []]);
    assert.equal((await history(fx.dbPath)).code, 2);
  } finally {
    fx.close();
  }
});

/** The shim install.sh writes, with the heredoc it uses; `drop` removes a line to get the one of an older install. */
function shim(dir, { drop } = {}) {
  const install = readFileSync(new URL("../../scripts/install.sh", import.meta.url), "utf8");
  const heredoc = /\n( *cat > "\$MANTA_SHIM" <<SHIM\n[\s\S]*?\nSHIM)\n/.exec(install)[1];
  const path = join(dir, "manta");
  execFileSync("bash", ["-c", heredoc], { env: { MANTA_SHIM: path, MANTA_HOME: "/opt/m", NODE: "echo", MANTA_CHANNEL: "stable", PATH: process.env.PATH } });
  if (drop) writeFileSync(path, readFileSync(path, "utf8").split("\n").filter((l) => !l.includes(drop)).join("\n"));
  chmodSync(path, 0o755);
  return path;
}

test("an older install's `manta` gains `history` at server start; a new one already has it; another file is left alone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "history-shim-"));
  try {
    const run = (path) => execFileSync(path, ["history", "select 1"], { encoding: "utf8" });
    const path = shim(dir, { drop: "history)" });
    assert.throws(() => run(path), /unknown command/);
    assert.equal(await ensureHistoryCommand(path), "added");
    assert.equal(run(path), "/opt/m/src/server/historyCli.mjs select 1\n");
    assert.equal(statSync(path).mode & 0o100, 0o100);
    assert.equal(await ensureHistoryCommand(path), "unchanged");
    assert.equal(run(shim(dir)), "/opt/m/src/server/historyCli.mjs select 1\n");
    writeFileSync(path, "#!/bin/sh\n# my own manta\n");
    assert.equal(await ensureHistoryCommand(path), "unchanged");
    assert.equal(await ensureHistoryCommand(join(dir, "none")), "unchanged");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
