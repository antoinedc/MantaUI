import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectRecords, selectRecords, renderTable, run } from "./context-report.mjs";
import { buildReport } from "../src/server/contextReport.mjs";

const rep = (parts) => buildReport({ parts, now: 1 });

async function box() {
  const home = await mkdtemp(join(tmpdir(), "ctx-cli-"));
  const state = join(home, ".manta");
  await mkdir(join(state, "agents", ".trials", "tr_1"), { recursive: true });
  await writeFile(
    join(state, "delegate-jobs.json"),
    JSON.stringify({
      jobs: [
        { id: "j1", agentName: "Dev", agent: "agent-dev", createdAt: 300, status: "done", project: { slug: "manta", name: "MantaUI" }, parentDirectory: "/p/manta", contextReport: rep([{ kind: "agents-md", name: "/p/manta/AGENTS.md", bytes: 292_000 }, { kind: "request", bytes: 2_000 }]) },
        { id: "j2", agent: "agent-dev", createdAt: 200, status: "done", parentDirectory: "/p/other", contextReport: rep([{ kind: "agents-md", name: "/p/other/AGENTS.md", bytes: 8_000 }]) },
        { id: "j3", createdAt: 100, status: "done" }, // before reports existed
      ],
    }),
  );
  await writeFile(join(state, "routines.json"), JSON.stringify({ version: 1, routines: [{ id: "rt", name: "Check", agent: "dev", directory: "/p/manta" }, { id: "rt2", name: "Other", agent: "seo", directory: "/p/other" }], runs: [{ id: "run1", routineId: "rt", agentKey: "agent-dev", queuedAt: 250, status: "done", contextReport: rep([{ kind: "run-prompt", bytes: 900 }]) }] }));
  await writeFile(join(state, "agents", ".trials", "tr_1", "result.json"), JSON.stringify({ id: "tr_1", agentSlug: "dev", finishedAt: 400, cases: [{ name: "main", project: "manta-abc", contextReport: rep([{ kind: "agents-md", bytes: 5_000 }]) }] }));
  return { home, state, cleanup: () => rm(home, { recursive: true, force: true }) };
}

test("collectRecords: delegate jobs, routine runs and trial cases, each with an id, a kind, a label and its report; records without one are kept (counted apart)", async () => {
  const b = await box();
  try {
    const rows = await collectRecords({ stateDir: b.state });
    const by = Object.fromEntries(rows.map((r) => [r.id, r]));
    assert.deepEqual(Object.keys(by).sort(), ["j1", "j2", "j3", "run1", "tr_1/main"]);
    assert.equal(by.j1.kind, "task");
    assert.equal(by.run1.kind, "routine");
    assert.equal(by["tr_1/main"].kind, "trial");
    assert.equal(by.j1.label, "Dev · MantaUI");
    assert.equal(by.j3.contextReport, undefined);
  } finally {
    await b.cleanup();
  }
});

test("selectRecords: by kind, agent, project, since, ids and --last N (newest first)", async () => {
  const b = await box();
  try {
    const rows = await collectRecords({ stateDir: b.state });
    assert.deepEqual(selectRecords(rows, { kind: "task" }).map((r) => r.id), ["j1", "j2", "j3"]);
    assert.deepEqual(selectRecords(rows, { kind: "task", last: 2 }).map((r) => r.id), ["j1", "j2"]);
    assert.deepEqual(selectRecords(rows, { ids: ["j2", "run1"] }).map((r) => r.id).sort(), ["j2", "run1"]);
    assert.deepEqual(selectRecords(rows, { agent: "dev" }).map((r) => r.id).sort(), ["j1", "j2", "run1", "tr_1/main"]);
    assert.deepEqual(selectRecords(rows, { project: "manta" }).map((r) => r.id).sort(), ["j1", "run1", "tr_1/main"]);
    assert.deepEqual(selectRecords(rows, { since: 260 }).map((r) => r.id).sort(), ["j1", "tr_1/main"]);
  } finally {
    await b.cleanup();
  }
});

test("selectRecords: routine runs and trial cases filter by agent and project (matching and non-matching)", async () => {
  const b = await box();
  try {
    const rows = await collectRecords({ stateDir: b.state });
    assert.deepEqual(selectRecords(rows, { kind: "routine", agent: "dev" }).map((r) => r.id), ["run1"]);
    assert.deepEqual(selectRecords(rows, { kind: "routine", agent: "seo" }).map((r) => r.id), []);
    assert.deepEqual(selectRecords(rows, { kind: "routine", project: "manta" }).map((r) => r.id), ["run1"]);
    assert.deepEqual(selectRecords(rows, { kind: "routine", project: "other" }).map((r) => r.id), []);
    assert.deepEqual(selectRecords(rows, { kind: "trial", project: "manta" }).map((r) => r.id), ["tr_1/main"]);
    assert.deepEqual(selectRecords(rows, { kind: "trial", project: "shop" }).map((r) => r.id), []);
  } finally {
    await b.cleanup();
  }
});

test("run: prints a per-source table with totals and the mean/max, or JSON with --json; exit 0 even when nothing matches", async () => {
  const b = await box();
  try {
    const out = [];
    const code = await run(["--state", b.state, "--kind", "task"], { write: (s) => out.push(s) });
    assert.equal(code, 0);
    const text = out.join("");
    assert.match(text, /2 with a report, 1 without/);
    assert.match(text, /agents-md\s+300,?000/);
    assert.match(text, /request\s+2,?000/);
    assert.match(text, /mean 151,?000/);
    const json = [];
    await run(["--state", b.state, "--json", "--ids", "j1"], { write: (s) => json.push(s) });
    const parsed = JSON.parse(json.join(""));
    assert.equal(parsed.summary.withReport, 1);
    assert.equal(parsed.summary.bytes.total, 294_000);
    const none = [];
    assert.equal(await run(["--state", b.state, "--kind", "nope"], { write: (s) => none.push(s) }), 0);
    assert.match(none.join(""), /0 with a report/);
    assert.equal(typeof renderTable, "function");
  } finally {
    await b.cleanup();
  }
});
