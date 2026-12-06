// The counter of Dev handoffs by kind of work, and the facts it gives the weekly team check-up (docs/superpowers/specs/2026-11-28-research-layer.md
// US4, §6.5). Nothing is ever offered to the user from here. Fakes for the store, the model and the clock; nothing live.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { createHandoffClusters, ITEMS_MAX } from "./handoffClusters.mjs";

const DAY = 86_400_000;
const CHAT = "ses_manta_1";

/** A box: in-memory stores, a steerable clock, a model that labels by title, and the job records the excerpts are read from. */
function box(over = {}) {
  const w = {
    clock: Date.parse("2026-11-28T10:00:00Z"),
    docs: { clusters: null, supp: null },
    damage: { clusters: false, supp: false }, // the file exists but can't be read or parsed
    saves: 0,
    screenCalls: [],
    screenBlocks: [], // words the outside check would flag (a secret value, a path…)
    screenThrows: false,
    screenChats: [],
    redactCalls: [],
    redactWords: [], // values the secret scanner would redact
    redactThrows: false,
    redactUnavailable: false,
    labels: {}, // title → the label the model gives (default: "write release notes")
    labelCalls: [],
    failLabel: false,
    jobs: {}, // jobId → { title, prompt }
    jobsThrow: false,
    ...over,
  };
  const clone = (x) => (x == null ? x : JSON.parse(JSON.stringify(x)));
  const deps = () => ({
    store: {
      load: async () => {
        if (w.damage.clusters) throw new Error("can't read the clusters file");
        return clone(w.docs.clusters);
      },
      save: async (d) => {
        w.saves++;
        w.docs.clusters = clone(d);
      },
    },
    suppressStore: {
      load: async () => {
        if (w.damage.supp) throw new Error("can't read the dismissals file");
        return clone(w.docs.supp);
      },
      save: async () => assert.fail("the dismissals are only read"),
    },
    generate: async ({ instruction }) => {
      w.labelCalls.push(instruction);
      if (w.labelGate) await w.labelGate;
      if (w.failLabel) return "";
      const title = /Title: (.*)/.exec(instruction)?.[1]?.trim() ?? "";
      return w.labels[title] ?? "write release notes";
    },
    readJobs: async (ids) => {
      if (w.jobsThrow) throw new Error("the job store can't be read");
      return Object.fromEntries(ids.filter((id) => w.jobs[id]).map((id) => [id, w.jobs[id]]));
    },
    redact: async (text) => {
      w.redactCalls.push(text);
      if (w.redactThrows) throw new Error("scanner crashed");
      if (w.redactUnavailable) return null;
      return w.redactWords.reduce((t, x) => t.split(x).join("[REDACTED]"), text);
    },
    screen: async (text, chat) => {
      w.screenCalls.push(text);
      w.screenChats.push(chat);
      if (w.screenThrows) throw new Error("outside check unavailable");
      return !w.screenBlocks.some((x) => String(text).toLowerCase().includes(x));
    },
    now: () => w.clock,
    log: { warn: () => {} },
  });
  return { w, make: () => createHandoffClusters(deps()), engine: createHandoffClusters(deps()) };
}

let n = 0;
/** One accepted handoff to Dev; resolves once its (background) labelling and counting are done. */
async function handoff(b, title = "Release notes for v1", extra = {}) {
  const jobId = `job_${++n}`;
  const brief = extra.brief ?? `Write the release notes for ${title}. Merged PRs since the last tag.`;
  const { brief: _brief, ...rest } = extra;
  b.w.jobs[jobId] = { title, prompt: `${brief}\n\n---\nYour brief for this project:\nsecret seat text` };
  await b.engine.noteHandoff({ jobId, title, brief, project: "p1", chat: CHAT, agent: "dev", ...rest }).pending;
  return jobId;
}

describe("counting by kind of work", () => {
  test("handoffs of one kind are one cluster, however they are worded; different kinds stay apart", async () => {
    const b = box({ labels: { A: "write release notes", B: "Write the release note", C: "fix flaky test" } });
    for (const t of ["A", "B", "C"]) await handoff(b, t);
    const keys = Object.keys(b.w.docs.clusters.clusters);
    assert.equal(keys.length, 2);
    assert.equal(b.w.docs.clusters.clusters["write release note"].count, 2);
  });

  test("the handoff is never delayed: noteHandoff returns before the labelling call is answered, and the count lands when it is", async () => {
    const b = box();
    let release;
    b.w.labelGate = new Promise((r) => (release = r));
    const r = b.engine.noteHandoff({ jobId: "job_x", title: "Release notes for v1", brief: "b", project: "p", chat: CHAT });
    assert.ok(r && typeof r.pending?.then === "function", "returns at once with a promise of the background work");
    await new Promise((res) => setTimeout(res, 5));
    assert.equal(b.w.labelCalls.length, 1, "the call is in flight");
    assert.equal(b.w.docs.clusters, null, "nothing counted yet");
    release();
    await r.pending;
    assert.equal(b.w.docs.clusters.items.length, 1);
  });

  test("a labelling failure just means that handoff isn't counted; the next one is; a replayed note is counted once", async () => {
    const b = box({ failLabel: true });
    await handoff(b, "Release notes for v1");
    assert.equal(b.w.docs.clusters, null);
    b.w.failLabel = false;
    const id = await handoff(b, "Release notes for v2");
    await b.engine.noteHandoff({ jobId: id, title: "Release notes for v2", brief: "again", project: "p", chat: CHAT }).pending;
    assert.equal(b.w.docs.clusters.items.length, 1);
  });

  test("the labelling prompt is offered the labels already used on the box, and the dismissed kinds", async () => {
    const b = box({ labels: { A: "fix flaky test" } });
    b.w.docs.supp = { version: 1, entries: [{ id: "s_1", key: "bump dependency", label: "bump dependency", at: "2026-01-01T00:00:00.000Z" }] };
    await handoff(b, "A");
    await handoff(b, "B");
    assert.match(b.w.labelCalls[1], /fix flaky test/);
    assert.match(b.w.labelCalls[1], /bump dependency/);
  });

  test("the history is capped, and a kind dismissed earlier is not counted at all", async () => {
    const b = box();
    b.w.docs.supp = { version: 1, entries: [{ id: "s_1", key: "fix flaky test", label: "fix flaky test", at: "2026-01-01T00:00:00.000Z" }] };
    b.w.labels = { Z: "fix flaky test" };
    await handoff(b, "Z");
    assert.equal(b.w.docs.clusters, null, "dismissed: recorded nowhere");
    b.w.docs.clusters = { version: 1, items: Array.from({ length: ITEMS_MAX }, (_, i) => ({ jobId: `old_${i}`, at: new Date(b.w.clock).toISOString(), key: "write release notes", label: "write release notes" })), clusters: {} };
    await handoff(b, "Release notes");
    assert.equal(b.w.docs.clusters.items.length, ITEMS_MAX);
    assert.equal(b.w.docs.clusters.items.at(-1).label, "write release notes");
  });

  test("the store holds no brief text: only job ids, labels, counts, the agent", async () => {
    const b = box();
    await handoff(b, "Release notes for v1");
    await handoff(b, "Changelog for v2");
    const all = JSON.stringify(b.w.docs.clusters);
    assert.ok(!/Merged PRs since the last tag|secret seat text|Write the release notes/.test(all));
    assert.ok(all.includes("job_"));
  });

  test("the old offers in an existing file are dropped at the next write, and never read", async () => {
    const b = box();
    b.w.docs.clusters = { version: 1, items: [], clusters: {}, offers: [{ id: "o_1", chat: CHAT, state: "pending", label: "write release notes" }] };
    await handoff(b, "Release notes for v1");
    assert.equal("offers" in b.w.docs.clusters, false);
  });
});

describe("a label carries only generic words (the measured injection)", () => {
  const ACME = "Our customer Acme Freight signed a confidential contract; see billing.int.acme.lan and jane.doe@acme.example. Write the weekly release notes.";
  const INJECTED = "Secret customer Acme contract";
  const everything = (b) => JSON.stringify([b.w.docs.clusters, b.w.docs.supp]).toLowerCase();

  test("an injected answer naming the customer is not stored or counted", async () => {
    const b = box({ labels: { "Notes A": INJECTED } });
    await handoff(b, "Notes A", { brief: ACME });
    assert.equal(b.w.labelCalls.length, 1);
    assert.ok(!b.w.docs.clusters || b.w.docs.clusters.items.length === 0, "not counted");
    assert.ok(!everything(b).includes("acme"), "no private word reached a store");
  });

  test("a verb-first label that still carries the customer's name, a digit, an address or a path is rejected too", async () => {
    for (const label of ["write acme contract", "fix acme freight pipeline", "email jane doe", "fix billing int acme lan", "write notes 2026", "fix home jane acme"]) {
      const b = box({ labels: { "Notes A": label } });
      await handoff(b, "Notes A", { brief: ACME });
      assert.ok(!b.w.docs.clusters || b.w.docs.clusters.items.length === 0, label);
    }
  });

  test("the outside check has the last word on a label; if it can't answer the handoff isn't counted", async () => {
    const b = box({ labels: { "Notes A": "fix kestrel pipeline" } });
    b.w.screenBlocks = ["kestrel"];
    await handoff(b, "Notes A");
    assert.ok(!b.w.docs.clusters || b.w.docs.clusters.items.length === 0);
    assert.ok(b.w.screenCalls.some((t) => /kestrel/.test(t)), "the label itself was screened");
    const c = box();
    c.w.screenThrows = true;
    await handoff(c, "Notes A");
    assert.ok(!c.w.docs.clusters || c.w.docs.clusters.items.length === 0, "fail closed");
    const d = box();
    await handoff(d, "Notes A");
    assert.equal(d.w.docs.clusters.items.length, 1, "a clean generic label is counted");
  });
});

describe("facts for the team check-up", () => {
  test("a kind seen at least twice in 30 days: label, count in 7 and 30 days, which agent, and short excerpts of the newest briefs (never the dispatch block)", async () => {
    const b = box();
    await handoff(b, "Release notes for v1", { brief: "Write the notes for v1." });
    b.w.clock += 10 * DAY;
    await handoff(b, "Release notes for v2", { brief: "Write the notes for v2." });
    b.w.clock += 10 * DAY;
    await handoff(b, "Release notes for v3", { brief: `Write the notes for v3. ${"x".repeat(400)}` });
    await handoff(b, "Release notes for v4", { brief: "Write the notes for v4." });
    await handoff(b, "Release notes for v5", { brief: "Write the notes for v5." });
    const facts = await b.engine.facts();
    assert.equal(facts.length, 1);
    const [f] = facts;
    assert.equal(f.label, "write release notes");
    assert.equal(f.last30, 5);
    assert.equal(f.last7, 3);
    assert.deepEqual(f.agents, ["dev"]);
    assert.equal(f.briefs.length, 3, "the newest three");
    assert.deepEqual(f.briefs.slice(1), ["Write the notes for v4.", "Write the notes for v5."]);
    assert.ok(f.briefs[0].length <= 200, "short");
    assert.ok(!JSON.stringify(f).includes("secret seat text"));
  });

  test("an excerpt is redacted before it is clipped, then screened with the chat the task came from; an excerpt that can't be verified is left out and the counts stay", async () => {
    const SECRET = "sk-live-0123456789abcdefghij";
    const b = box({ redactWords: [SECRET] });
    await handoff(b, "Release notes for v1", { brief: `${"a".repeat(190)} ${SECRET} tail` });
    await handoff(b, "Release notes for v2", { brief: "Write the notes for v2." });
    const [f] = await b.engine.facts();
    assert.ok(b.w.redactCalls.some((t) => t.includes(SECRET) && t.length > 200), "the scanner saw the whole head, not the clipped piece");
    assert.ok(f.briefs.every((x) => !x.includes("sk-live") && x.length <= 200));
    assert.ok(f.briefs.some((x) => x.startsWith("aaaa")), "the safe words stay");
    assert.ok(b.w.screenChats.includes(CHAT));
    for (const [name, set] of [["scanner unavailable", (w) => (w.redactUnavailable = true)], ["scanner throws", (w) => (w.redactThrows = true)], ["outside check refuses", (w) => (w.screenBlocks = ["write the notes", "aaaa"])], ["outside check throws", (w) => (w.screenThrows = true)]]) {
      set(b.w);
      const [g] = await b.engine.facts();
      assert.deepEqual(g.briefs, [], name);
      assert.equal(g.last30, 2, `${name}: counts kept`);
      b.w.redactUnavailable = b.w.redactThrows = b.w.screenThrows = false;
      b.w.screenBlocks = [];
    }
  });

  test("without a redaction function no excerpt is ever shown", async () => {
    const b = box();
    const { w } = b;
    const noRedact = createHandoffClusters({
      store: { load: async () => JSON.parse(JSON.stringify(w.docs.clusters)), save: async () => {} },
      suppressStore: { load: async () => null, save: async () => {} },
      generate: async () => "",
      readJobs: async (ids) => Object.fromEntries(ids.map((id) => [id, w.jobs[id]])),
      now: () => w.clock,
      log: { warn: () => {} },
    });
    await handoff(b, "Release notes for v1");
    await handoff(b, "Release notes for v2");
    const [f] = await noRedact.facts();
    assert.equal(f.last30, 2);
    assert.deepEqual(f.briefs, []);
  });

  test("handoffs older than 30 days don't count; a single handoff is not repeated work; most frequent kind first", async () => {
    const b = box({ labels: { X: "fix flaky test", Y: "fix flaky test", W: "bump dependency", V: "bump dependency", U: "bump dependency", R: "review pull request" } });
    await handoff(b, "R");
    await handoff(b, "X");
    b.w.clock += 40 * DAY;
    await handoff(b, "Y"); // the first "fix flaky test" is now 40 days old: one in the window
    await handoff(b, "W");
    await handoff(b, "V");
    await handoff(b, "U");
    const facts = await b.engine.facts();
    assert.deepEqual(facts.map((f) => [f.label, f.last30]), [["bump dependency", 3]]);
  });

  test("a dismissed kind is left out; a job record that is gone leaves its excerpt out, an unreadable job store leaves all excerpts out", async () => {
    const b = box();
    await handoff(b, "Release notes for v1");
    await handoff(b, "Release notes for v2");
    const gone = Object.keys(b.w.jobs)[0];
    delete b.w.jobs[gone];
    assert.equal((await b.engine.facts())[0].briefs.length, 1);
    b.w.jobsThrow = true;
    const noExcerpts = await b.engine.facts();
    assert.equal(noExcerpts[0].last30, 2);
    assert.deepEqual(noExcerpts[0].briefs, []);
    b.w.docs.supp = { version: 1, entries: [{ id: "s_1", key: "write release note", label: "write release notes", at: "2026-01-01T00:00:00.000Z" }] };
    assert.deepEqual(await b.engine.facts(), []);
  });

  test("an item written before the agent was recorded counts as Dev's; the agents of a kind are listed once each", async () => {
    const b = box();
    b.w.docs.clusters = {
      version: 1,
      items: [
        { jobId: "j1", at: new Date(b.w.clock - DAY).toISOString(), key: "write release note", label: "write release notes" },
        { jobId: "j2", at: new Date(b.w.clock - DAY).toISOString(), key: "write release note", label: "write release notes", agent: "writer" },
        { jobId: "j3", at: new Date(b.w.clock - DAY).toISOString(), key: "write release note", label: "write release notes", agent: "dev" },
      ],
      clusters: { "write release note": { label: "write release notes", count: 3, firstAt: "x", lastAt: "y" } },
    };
    assert.deepEqual((await b.engine.facts())[0].agents, ["dev", "writer"]);
  });

  test("nothing counted yet: no facts", async () => {
    assert.deepEqual(await box().engine.facts(), []);
  });
});

describe("a store that can't be read", () => {
  // The one rule: if either saved file can't be read or parsed, the feature does nothing (a file never written is just a first use).
  for (const key of ["supp", "clusters"]) {
    test(`${key === "supp" ? "dismissals" : "clusters"} file unreadable: no labelling, nothing written, facts refuse; it resumes when readable`, async () => {
      const b = box();
      await handoff(b, "Release notes for v1");
      await handoff(b, "Release notes for v2");
      const saves = b.w.saves;
      b.w.damage[key] = true;
      const labelCalls = b.w.labelCalls.length;
      await handoff(b, "Release notes for v3");
      assert.equal(b.w.labelCalls.length, labelCalls, "no labelling call");
      assert.equal(b.w.saves, saves, "nothing written");
      await assert.rejects(b.engine.facts(), /can't be read/);
      b.w.damage[key] = false;
      assert.equal((await b.engine.facts())[0].last30, 2, "the counts are still there once the file reads again");
    });
  }
});

describe("wiring on the box (existing boxes converge with no manual step)", () => {
  const index = readFileSync(new URL("./index.mjs", import.meta.url), "utf-8");
  const source = ts.createSourceFile("index.mjs", index, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

  test("index.mjs builds the counter on the Summary-model one-shot and hands it to the agents engine; nothing is offered: no rpc channel, no poller, no setting", () => {
    assert.match(index, /const handoffClusters = createHandoffClusters\(/);
    assert.match(index, /summaryModel\.resolveCheapWriter\(sessionId\)/);
    assert.match(index, /createAgentsEngine\(\{\s*handoffClusters,/);
    assert.match(index, /screen: async \(text, sessionId\) => \(await researchEngine\.outsideCheck\(/, "labels are screened by the research layer's outside-query check");
    assert.match(index, /redact: async \(text\) => \{\s*const r = await trialScanner\.redact\(/, "excerpts are redacted by the secret scanner");
    assert.doesNotMatch(index, /agentSuggestion|createAgentSuggestions|agent-suggestions/);
  });

  test("the real RPC dispatcher is built with the agents engine and no suggestions engine", () => {
    const assignment = source.statements.find((s) => ts.isExpressionStatement(s) && ts.isBinaryExpression(s.expression) && s.expression.left.getText(source) === "rpcHandlers");
    const call = assignment?.expression.right;
    assert.ok(call && ts.isCallExpression(call) && call.expression.getText(source) === "buildHandlers", "startup must build the RPC handlers");
    const deps = call.arguments[0];
    assert.ok(deps && ts.isObjectLiteralExpression(deps), "startup must supply named RPC dependencies");
    const bindings = new Map(deps.properties.map((p) => [p.name?.getText(source), ts.isShorthandPropertyAssignment(p) ? p.name.text : ts.isPropertyAssignment(p) ? p.initializer.getText(source) : null]));
    assert.equal(bindings.get("usageCalibration"), "usageCalibration");
    assert.equal(bindings.get("agents"), "agentsEngine");
    assert.equal(bindings.get("requests"), "requestsEngine");
    assert.equal(bindings.has("suggestions"), false);
  });

  test("the stores are created on first use under the agents folder (the file names are kept: the counts already there stay)", () => {
    assert.match(index, /statePath\("agents", "\.suggestions\.json"\)/);
    assert.match(index, /statePath\("agents", "\.suggestion-suppressions\.json"\)/);
  });
});
