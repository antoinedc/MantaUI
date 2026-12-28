// `manta history "<SQL>"` and the shim line that gives existing boxes the command.
import { test } from "node:test";
import { strict as assert } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { archiveFixtureSessions, createFixtureDb } from "./fixtures/opencodeV2DbFixture.mjs";
import { main } from "./historyCli.mjs";
import { ensureHistoryCommand } from "./historyShim.mjs";

async function history(dbPath, ...argv) {
  return historyWith({}, dbPath, ...argv);
}

async function historyWith(options, dbPath, ...argv) {
  let out = "";
  let err = "";
  const code = await main(argv, { ...options, dbPath: () => dbPath, stdout: (s) => (out += s), stderr: (s) => (err += s) });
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

test("a query that unpacks too much archived text before a row stops and says to split it; the count starts again at every row", async () => {
  const text = "x".repeat(400);
  const fx = await createFixtureDb({
    sessions: [{ id: "ses_old" }],
    messages: [1, 2, 3].map((n) => ({ id: `msg_${n}`, sessionId: "ses_old", timeCreated: n, data: { role: "user", text } })),
  });
  try {
    const live = new DatabaseSync(fx.dbPath);
    live.exec("CREATE INDEX session_message_time_created_idx ON session_message (time_created)"); // as OpenCode's own; the archive copies it
    live.close();
    await archiveFixtureSessions(fx.dbPath, ["ses_old"]);
    const limit = { maxUnpackedBytes: 1000 };
    const all = await historyWith(limit, fx.dbPath, "select count(*) as n from session_message where data like '%x%'");
    assert.deepEqual([all.code, all.rows], [1, []]);
    assert.equal(all.err, "stopped: this query unpacked more than 1 GB of archived text before returning a row; split it by time_created\n");
    // 1,200 bytes and more in all, but never that much for one row
    const each = await historyWith(limit, fx.dbPath, "select id, data from session_message");
    assert.deepEqual([each.code, each.rows.length], [0, 3]);
    // the advised split works, however the condition is ordered: what it leaves out isn't unpacked
    for (const where of ["data like '%x%' and time_created < 2", "time_created < 2 and data like '%x%'"]) {
      const part = await historyWith(limit, fx.dbPath, `select count(*) as n from session_message where ${where}`);
      assert.deepEqual([part.code, part.rows], [0, [{ n: 1 }]], where);
    }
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
