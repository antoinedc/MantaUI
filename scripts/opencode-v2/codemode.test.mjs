// The Code Mode trial for the rare Manta tools, the plugin half (docs/superpowers/specs/2026-12-16-token-savings-wave1.md, initiative 5):
//   - tools/codemode.ts: the explicit list of the tools behind Code Mode (AC5.5: nothing something keys on by name is in it);
//   - lib/codemode.ts: the per-session arm (a pure function of the id), what each arm does to a request, the fail-open rules (AC5.4), the record;
//   - the plugin entry: the second registration exists only for the listed tools and only while the trial is on.
// The real binary's side (what it does with two registrations of one tool, the byte-identical "direct" arm, a call through `execute`) is
// codemode.e2e.mjs. Pure here: no network, no opencode binary.

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transpileTree } from "./ts-loader.mjs";
import { shellCapArmOf } from "../../src/server/shellCapTrial.mjs";
import { buildReadOnlyAgentRuleset, buildArchitectRuleset, buildWorktreeAgentRuleset, buildPermissionRuleset, WORKTREE_AGENT_GRANTS } from "../../src/server/delegate.mjs";
import { buildTrialRuleset } from "../../src/server/agentTrials.mjs";
import { buildRoutineRuleset } from "../../src/server/routines.mjs";
import { jobRules, ACTION_KINDS } from "../../src/server/autonomy.mjs";
import { mantaPlanAgentBlock } from "../../src/server/providers.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const MANTA_DIR = join(HERE, "..", "..", "docs", "opencode-plugins-v2", "manta");
const stub = (code) => code.replace(/from\s+["']@opencode\/plugin["']/, `from "${pathToFileURL(join(HERE, "v2-plugin-stub.mjs")).href}"`);

process.env.MANTA_SERVER_URL = "http://manta.test";
process.env.MANTA_BOX_TOKEN = "9a8b".repeat(8);

const tree = await transpileTree(MANTA_DIR, { rewrite: stub });
after(() => tree.cleanup());
const imp = (rel) => import(pathToFileURL(join(tree.dir, rel)).href);
const { armOf, trialEnabled, cutGroup, asCompleteCatalog, createCodeMode, TRIAL_ENV } = await imp("lib/codemode.mjs");
const { createToolScope } = await imp("lib/toolScope.mjs");
const { CODE_MODE_TOOLS, KEPT_DIRECT_BY_NAME, KEPT_DIRECT_BY_USE, KEPT_DIRECT_BY_NEIGHBOUR, CODE_MODE_NAMESPACE, isCodeModeTool } = await imp("tools/codemode.mjs");
const { allTools } = await imp("tools/index.mjs");
const pluginDef = (await imp("index.mjs")).default;

const ALL = allTools.map((t) => t.name);
const sorted = (a) => [...a].sort();

// ------------------------------------------------------------------------------------------------------ the list

// Written from the spec (rules 2 and 3) and from the code that keys on a name, NOT derived from the list under test.
// renderer: ToolCall / toolActivity / routineToolParts / transcriptView / the outbox; box: verifyInvocation (agents.mjs), the autonomy rules (autonomy.mjs).
const KEYED_BY_NAME = [
  "todo_write", "send_file", "serve_page", "deliver", "media_begin", "media_save", "media_show", "handoff", "notify",
  "routine_create", "routine_update", "routine_report", "agent_start_task", "research_library_save", "request_context", "request_report",
  "delegate", "delegate_list", "delegate_send", "delegate_stop", "delegate_extend",
  "agent_handoff", "agent_change", "agent_projects", "agent_propose", "agent_read", "agent_trial", "agent_trial_read", "agent_trial_wait", "skills_installed",
  "topic_start", "topic_suggest", "topic_done", "topic_title",
  "webhook_create", "widget_show",
];
const FAMILIES = [/^agent_/, /^request_/, /^delegate/, /^media_/, /^topic_/, /^routine_(create|update|report)$/];
// used on >= 1% of a lead chat's model calls over the 7 days to 16 Dec (scripts/audit/tokens/tool-usage.mjs; 12,672 calls)
const USED_ON_1_PERCENT = ["agent_handoff", "schedule_create", "schedule_cancel", "tracker_read", "tracker_label", "box_read", "routine_report", "schedule_list"];

describe("the list of tools behind Code Mode", () => {
  test("every name in it is a registered tool, none twice", () => {
    for (const n of CODE_MODE_TOOLS) assert.ok(ALL.includes(n), `${n} is not a registered tool`);
    assert.equal(new Set(CODE_MODE_TOOLS).size, CODE_MODE_TOOLS.length);
  });

  test("AC5.5: no tool something keys on by name is behind Code Mode", () => {
    for (const n of KEYED_BY_NAME) assert.ok(!CODE_MODE_TOOLS.includes(n), `${n} is recognised by name but is behind Code Mode`);
    for (const n of CODE_MODE_TOOLS) for (const re of FAMILIES) assert.ok(!re.test(n), `${n} is in a family that is recognised by name (${re})`);
    for (const n of KEPT_DIRECT_BY_NAME) assert.ok(!isCodeModeTool(n), n);
  });

  test("a tool used on >= 1% of calls is never behind Code Mode", () => {
    for (const n of USED_ON_1_PERCENT) assert.ok(!CODE_MODE_TOOLS.includes(n), `${n} is used on >= 1% of calls`);
  });

  test("the box's own scoped groups, the tools a lead keeps and every tool the app names stay direct", () => {
    for (const n of ["agent_propose", "agent_trial", "agent_handoff", "agent_change", "agent_start_task", "topic_start", "todo_write", "send_file"]) assert.ok(!isCodeModeTool(n), n);
  });

  test("every registered tool is classified exactly once: behind Code Mode, kept by name, kept by use, or kept for its neighbour (a new tool must be placed on purpose)", () => {
    const places = new Map();
    for (const [label, list] of [["code mode", CODE_MODE_TOOLS], ["by name", KEPT_DIRECT_BY_NAME], ["by use", KEPT_DIRECT_BY_USE], ["by neighbour", KEPT_DIRECT_BY_NEIGHBOUR]]) {
      for (const n of list) {
        assert.equal(places.get(n), undefined, `${n} is in both '${places.get(n)}' and '${label}'`);
        places.set(n, label);
      }
    }
    assert.deepEqual(sorted(ALL.filter((n) => !places.has(n))), [], "a registered tool that is in none of the three lists");
    assert.deepEqual(sorted([...places.keys()].filter((n) => !ALL.includes(n))), [], "a listed name that is not a registered tool");
  });

  test("a tool a direct neighbour passes for stays direct: tracker_comment (tracker_label takes a note)", () => {
    assert.deepEqual([...KEPT_DIRECT_BY_NEIGHBOUR], ["tracker_comment"]);
    assert.ok(!isCodeModeTool("tracker_comment") && ALL.includes("tracker_comment"));
  });

  test("the long tail the spec names is behind Code Mode (the tools of AC5.2's eval)", () => {
    for (const n of ["webhook_list", "plugin_save", "knowledge_read", "routine_list", "resource_snapshot", "peers_message", "list_pages", "secrets_provide"]) assert.ok(isCodeModeTool(n), n);
  });

  test("the tools shown direct that are not behind Code Mode are exactly what is left", () => {
    assert.equal(CODE_MODE_TOOLS.length + KEPT_DIRECT_BY_NAME.length + KEPT_DIRECT_BY_USE.length + KEPT_DIRECT_BY_NEIGHBOUR.length, ALL.length);
  });
});

describe("AC5.1: what a lead chat's Manta tool definitions weigh", () => {
  const SCOPED_OUT = ["agent_propose", "agent_trial", "agent_trial_wait", "agent_trial_read", "agent_read", "skills_installed", "agent_start_task"]; // not in a lead chat (lib/toolScope.ts)
  const tokens = (names) => Math.round(names.reduce((n, name) => n + Buffer.byteLength(JSON.stringify({ name, description: allTools.find((t) => t.name === name).description, input_schema: allTools.find((t) => t.name === name).input })), 0) / 4);
  const lead = ALL.filter((n) => !SCOPED_OUT.includes(n));

  test("the Code Mode arm carries at least 5,000 tokens fewer tool definitions than the direct arm, and every tool kept by name or by use is still in it", () => {
    const before = tokens(lead);
    const after = tokens(lead.filter((n) => !CODE_MODE_TOOLS.includes(n)));
    assert.ok(before - after >= 5000, `saves ${before - after} tokens (${before} -> ${after})`);
    for (const n of [...KEPT_DIRECT_BY_NAME, ...KEPT_DIRECT_BY_USE].filter((x) => !SCOPED_OUT.includes(x))) assert.ok(lead.includes(n) && !CODE_MODE_TOOLS.includes(n), n);
  });
});

// What the box verifies by tool name and call id is DERIVED, not listed: a route can only check the call id the tool sends it (`verifyInvocation` in
// agents.mjs: the live running tool part with this `callID`; through Code Mode the only part is `execute`, so the box refuses). Every tool is run with a
// call id it can recognise against a recording `fetch`, and the tools whose request carries that id are the verified ones.
describe("tools the box verifies by call id are never behind Code Mode (derived from what each tool sends)", () => {
  const CALL = "call_SENTINEL_9f3a";
  const sample = (schema) => {
    const out = {};
    for (const [k, p] of Object.entries(schema?.properties ?? {})) {
      if (!(schema.required ?? []).includes(k)) continue;
      out[k] = Array.isArray(p.enum) ? p.enum[0] : p.type === "boolean" ? false : p.type === "integer" || p.type === "number" ? 1 : p.type === "array" ? Array.from({ length: p.minItems ?? 0 }, () => "x") : p.type === "object" ? {} : "x";
    }
    return out;
  };
  /** name → the requests (url + body text) the tool made when run with CALL as its call id */
  async function requestsOfEveryTool() {
    const realFetch = globalThis.fetch;
    const seen = [];
    globalThis.fetch = async (url, init = {}) => {
      seen.push(`${url} ${init.body ?? ""}`);
      return new Response("{}", { status: 200 });
    };
    const out = new Map();
    try {
      for (const t of allTools) {
        seen.length = 0;
        try {
          await t.execute(sample(t.input), { sessionID: "ses_s", messageID: "msg_m", callID: CALL, directory: "/d" });
        } catch {
          /* a tool may refuse the placeholder input after it has asked the box: only what it sent matters */
        }
        out.set(t.name, [...seen]);
      }
    } finally {
      globalThis.fetch = realFetch;
    }
    return out;
  }

  test("a tool whose request carries its call id is not behind Code Mode; the derivation finds the tools the box is known to verify", async () => {
    const sent = await requestsOfEveryTool();
    const verified = [...sent].filter(([, reqs]) => reqs.some((r) => r.includes(CALL))).map(([n]) => n);
    for (const n of ["agent_handoff", "agent_change", "topic_suggest", "tracker_label", "tracker_set", "tracker_file", "tracker_suggest", "tracker_duty", "research_fetch", "research_read", "research_search", "research_library_find", "research_library_save", "delegate", "serve_page", "send_file", "deliver"]) {
      assert.ok(verified.includes(n), `the derivation should find ${n} (it sends its call id): the check itself is broken`);
    }
    for (const n of verified) assert.ok(!CODE_MODE_TOOLS.includes(n), `${n} sends its call id (the box verifies the call by name and id) but is behind Code Mode`);
  });

  test("every tool behind Code Mode asks the box at least once (so the derivation says something about it) and sends no call id", async () => {
    const sent = await requestsOfEveryTool();
    for (const n of CODE_MODE_TOOLS) {
      const reqs = sent.get(n);
      assert.ok(reqs.length > 0, `${n} made no request: the derivation cannot vouch for it`);
      assert.ok(!reqs.some((r) => r.includes(CALL)), n);
    }
  });
});

// A permission rule on a tool does not apply to a call made from inside `execute`; so no ruleset that leaves `execute` allowed may rely on a rule that
// names a moved tool. Rules are the box's own generated sets (last match wins, as OpenCode resolves them) and the config blocks Manta writes.
describe("no rule set that allows `execute` names a tool behind Code Mode", () => {
  const globRe = (g) => new RegExp(`^${String(g).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*+/g, ".*")}$`);
  const effect = (rules, permission, resource = "*") => rules.reduce((e, r) => (globRe(r.permission).test(permission) && globRe(r.pattern).test(resource) ? r.action : e), "allow"); // default allow, last match wins
  const namesMoved = (rules) => rules.filter((r) => r.permission !== "*" && CODE_MODE_TOOLS.some((n) => globRe(r.permission).test(n)));
  const never = Object.fromEntries(ACTION_KINDS.map((k) => [k, "never"]));
  const home = "/h";
  const asRules = (permissionBlock) => Object.entries(permissionBlock).flatMap(([permission, v]) => (typeof v === "string" ? [{ permission, pattern: "*", action: v }] : Object.entries(v).map(([pattern, action]) => ({ permission, pattern, action }))));

  /** Every ruleset the box builds for a session, and the config blocks it writes, in Manta's spelling. `denyByDefault`: it opens with the catch-all deny. */
  const SETS = {
    "a routine run (read)": { rules: buildRoutineRuleset("read") },
    "a routine run (edit)": { rules: buildRoutineRuleset("edit") },
    "a read-only agent task": { rules: buildReadOnlyAgentRuleset({ agentDir: "/h/.manta/agents/x", home }), denyByDefault: true },
    "the Architect's task": { rules: buildArchitectRuleset({ policy: never, agentDir: "/h/.manta/agents/architect", home, sessionID: "ses_a" }), denyByDefault: true },
    "a worktree agent task": { rules: buildWorktreeAgentRuleset({ home }), denyByDefault: true },
    "a granted job (edit and shell)": { rules: buildPermissionRuleset(WORKTREE_AGENT_GRANTS.map((g) => ({ ...g })), { home }), denyByDefault: true },
    "a trial case (worktree)": { rules: buildTrialRuleset({ isolation: "worktree", dir: "/h/.manta/trials/t", home, policy: never, sessionID: "ses_t" }), denyByDefault: true },
    "a trial case (own folder)": { rules: buildTrialRuleset({ isolation: "none", dir: "/h/.manta/trials/t", home, policy: never, sessionID: "ses_t" }), denyByDefault: true },
    "the autonomy denies appended to a job (every kind 'never')": { rules: jobRules(never, { home, agentDir: null, sessionID: "ses_j" }) },
    "a session created with every tool denied": { rules: [{ permission: "*", pattern: "*", action: "deny" }], denyByDefault: true },
    "the plan agent's config block": { rules: asRules(mantaPlanAgentBlock("/p.md").permission) },
  };

  test("the check sees a rule on a moved tool next to an allowed `execute` (it is not vacuous)", () => {
    const bad = [{ permission: "*", pattern: "**", action: "allow" }, { permission: "routine_run", pattern: "*", action: "deny" }];
    assert.equal(effect(bad, "execute"), "allow");
    assert.deepEqual(namesMoved(bad).map((r) => r.permission), ["routine_run"]);
    assert.deepEqual(namesMoved([{ permission: "routine_*", pattern: "*", action: "deny" }]).length, 1, "a glob that covers a moved tool counts");
    assert.equal(namesMoved([{ permission: "delegate", pattern: "*", action: "deny" }]).length, 0, "a direct tool does not");
  });

  for (const [name, { rules, denyByDefault }] of Object.entries(SETS)) {
    test(name, () => {
      if (denyByDefault) assert.equal(effect(rules, "execute"), "deny", "a deny-by-default ruleset denies `execute`: the session has no Code Mode, so its tools stay direct");
      if (effect(rules, "execute") === "allow") assert.deepEqual(namesMoved(rules).map((r) => `${r.permission} ${r.action}`), [], "`execute` is allowed and a rule names a moved tool: that rule would not apply through Code Mode");
    });
  }
});

// ------------------------------------------------------------------------------------------------------ the arm

describe("the arm of a session", () => {
  const parity = (id) => (createHash("sha256").update(id).digest().readUInt32BE(0) % 2 === 0 ? "codemode" : "direct");

  test("a pure function of the session id: even hash is Code Mode", () => {
    for (const id of ["ses_a", "ses_b", "ses_d7ef22445ffe5pDQPaOZyvYFVf", "ses_0"]) assert.equal(armOf(id), parity(id));
    assert.equal(armOf("ses_a"), armOf("ses_a"), "the same id always gives the same arm");
  });

  test("the split is even: 2,000 ids of the real shape land 45-55% in each arm", () => {
    let codemode = 0;
    for (let i = 0; i < 2000; i++) if (armOf(`ses_${createHash("sha1").update(String(i)).digest("hex").slice(0, 12)}${"AbCdEf".repeat(3)}`) === "codemode") codemode++;
    assert.ok(codemode > 900 && codemode < 1100, `codemode arm got ${codemode} of 2000`);
  });

  test("independent of the shell-output cap trial's split (the other 7-day trial runs on the same sessions): each of the four cells holds 20-30% of ids", () => {
    const cells = { "codemode|on": 0, "codemode|off": 0, "direct|on": 0, "direct|off": 0 };
    const N = 4000;
    for (let i = 0; i < N; i++) {
      const id = `ses_${createHash("sha1").update(`x${i}`).digest("hex").slice(0, 12)}${"AbCdEf".repeat(3)}`;
      cells[`${armOf(id)}|${shellCapArmOf(id)}`]++;
    }
    for (const [cell, n] of Object.entries(cells)) assert.ok(n > 0.2 * N && n < 0.3 * N, `${cell}: ${n} of ${N}`);
  });

  test("the trial is on unless switched off", () => {
    assert.equal(trialEnabled({}), true);
    assert.equal(trialEnabled({ [TRIAL_ENV]: "1" }), true);
    for (const v of ["0", "off", "OFF", "false", " no "]) assert.equal(trialEnabled({ [TRIAL_ENV]: v }), false, v);
  });
});

// ------------------------------------------------------------------------------------------------------ the catalog text

// What OpenCode 2.0.30 printed (copied from the pinned binary's request, codemode.e2e.mjs): a partial catalog and the complete one.
const OPENCODE_GROUP = "- opencode (2 tools) // Tools for managing OpenCode itself.\n  - tools.opencode.worktree_list(): Promise<{ worktrees: Array<{ directory: string }> }> // List a repository's worktrees.\n  - tools.opencode.worktree_create({\n  name: string,\n}): Promise<{ directory: string }> // Create a named worktree.";
const MANTA_GROUP = `- ${CODE_MODE_NAMESPACE} (43 tools, 17 shown)\n  - tools.manta.forge_rules_docs(): Promise<string | null> // Return the full forge-rules authoring guide...\n  - tools.manta.knowledge_read({\n  /** The ref of a hit from knowledge_search. */\n  ref: string,\n}): Promise<string | null> // Read one knowledge page...`;
const COMPLETE_BLOCK = `# Code Mode\n\nUse the \`execute\` tool to call the tools listed below. They cannot be called directly. They only work inside code you pass to \`execute\`.\n\nThe catalog is complete. Do not guess tool names.\n\n## Available tools\n\n${OPENCODE_GROUP}\n\nSkills provide specialized instructions.`;
const PARTIAL_BLOCK = `# Code Mode\n\nUse the \`execute\` tool to call the tools listed below. They cannot be called directly, and neither can \`search\`. Both only work inside code you pass to \`execute\`.\n\nThe catalog is partial. Inside \`execute\`, use \`search(...)\` to find a tool, then call it by the \`path\` in the result. \`search\` is synchronous. Call it without \`await\`; it does not return a Promise. Do not guess tool names.\n\n- search({\n  query?: string,\n  /** @integer @minimum 0 */\n  offset?: number,\n}): {\n  items: Array<{\n      path: string,\n    }>,\n}\n\n## Available tools\n\n${MANTA_GROUP}\n${OPENCODE_GROUP}\n\nSkills provide specialized instructions.`;

describe("cutting our group out of the catalog", () => {
  test("a group followed by another is removed with its own line break; the rest is untouched", () => {
    const cut = cutGroup(PARTIAL_BLOCK);
    assert.ok(cut.includes(OPENCODE_GROUP) && !cut.includes("tools.manta."));
    assert.ok(cut.includes("## Available tools\n\n- opencode (2 tools)"), "no blank line is left where the group was");
  });

  test("the last group of the list is removed with the line break before it", () => {
    const text = `## Available tools\n\n${OPENCODE_GROUP}\n${MANTA_GROUP}\n\nSkills provide specialized instructions.`;
    assert.equal(cutGroup(text), `## Available tools\n\n${OPENCODE_GROUP}\n\nSkills provide specialized instructions.`);
  });

  test("a catalog without our group gives null", () => {
    assert.equal(cutGroup(COMPLETE_BLOCK), null);
  });

  test("a partial block with our group cut is the complete block, byte for byte (what a request without the trial carries)", () => {
    assert.equal(asCompleteCatalog(cutGroup(PARTIAL_BLOCK)), COMPLETE_BLOCK);
  });

  test("a complete block is returned as it is", () => {
    assert.equal(asCompleteCatalog(COMPLETE_BLOCK), COMPLETE_BLOCK);
  });

  test("a block whose OTHER groups are still cut short stays partial (it was partial before us: calling it complete would be false)", () => {
    const long = `# Code Mode\n\nThey cannot be called directly, and neither can \`search\`. Both only work.\n\nThe catalog is partial. Use \`search(...)\`. Do not guess tool names.\n\n- search({\n}): {}\n\n## Available tools\n\n- axiom (60 tools, 12 shown)\n  - tools.axiom.a(): x\n\nend`;
    assert.equal(asCompleteCatalog(long), long);
  });
});

// ------------------------------------------------------------------------------------------------------ what each arm does to a request

const OPENCODE_OWN = ["read", "edit", "shell", "grep", "glob", "execute"];
const tools = (names = [...ALL, ...OPENCODE_OWN]) => Object.fromEntries(names.map((n) => [n, { description: n, input: {} }]));
/** An id of the wanted arm. */
const idOf = (arm, tag = "") => {
  for (let i = 0; ; i++) {
    const id = `ses_${tag}${i}`;
    if (armOf(id) === arm) return id;
  }
};
const request = (sid, over = {}) => ({ sessionID: sid, system: [{ type: "text", text: "base" }, { type: "text", text: PARTIAL_BLOCK }, { type: "text", text: "tail" }], messages: [], tools: tools(), ...over });
const trial = (over = {}) => {
  const records = [];
  const cm = createCodeMode({ enabled: true, record: (r) => records.push(r), now: () => 42, ...over });
  return { cm, records };
};
const blockOf = (e) => e.system.map((b) => b.text).find((t) => t.includes("# Code Mode"));

describe('arm "codemode"', () => {
  test("the moved tools leave the tool list; every other tool and the catalog stay", () => {
    const sid = idOf("codemode");
    const e = request(sid);
    const { cm } = trial();
    cm.onContext(e, { answered: true });
    for (const n of CODE_MODE_TOOLS) assert.ok(!(n in e.tools), `${n} is still listed directly`);
    for (const n of ALL.filter((x) => !CODE_MODE_TOOLS.includes(x))) assert.ok(n in e.tools, `${n} was removed`);
    for (const n of OPENCODE_OWN) assert.ok(n in e.tools, n);
    assert.equal(blockOf(e), PARTIAL_BLOCK, "the catalog is left as OpenCode built it");
  });

  test("AC5.4: a box that could not answer keeps every tool direct, and the request is today's", () => {
    const sid = idOf("codemode");
    const e = request(sid);
    const { cm, records } = trial();
    cm.onContext(e, { answered: false });
    assert.deepEqual(sorted(Object.keys(e.tools)), sorted([...ALL, ...OPENCODE_OWN]));
    assert.equal(blockOf(e), COMPLETE_BLOCK, "our group is cut out of the catalog: the prefix is what it was");
    assert.equal(records[0].intended, "codemode");
    assert.equal(records[0].applied, "direct", "recorded as what the session got, not what its id says");
  });

  test("a request without `execute` (a task whose rules deny Code Mode) is not touched at all", () => {
    const sid = idOf("codemode");
    const e = request(sid, { tools: tools([...ALL, "read"]), system: [{ type: "text", text: "base" }] });
    const before = JSON.stringify(e);
    const { cm, records } = trial();
    cm.onContext(e, { answered: true });
    assert.equal(JSON.stringify(e), before);
    assert.equal(records[0].execute, false);
  });

  test("no tool is removed when the catalog does not hold our group (a removed direct copy would have no way to be reached)", () => {
    const sid = idOf("codemode");
    for (const system of [[{ type: "text", text: COMPLETE_BLOCK }], [], undefined, [{ type: "text", text: "no catalog here" }]]) {
      const e = request(sid, { system });
      const { cm, records } = trial();
      cm.onContext(e, { answered: true });
      assert.deepEqual(sorted(Object.keys(e.tools)), sorted([...ALL, ...OPENCODE_OWN]));
      assert.equal(records[0].applied, "direct");
      assert.equal(records[0].catalog, "absent");
    }
  });
});

describe('arm "direct"', () => {
  test("every tool stays and our group is cut out of the catalog; a block that is a plain string is handled too", () => {
    const sid = idOf("direct");
    for (const asString of [false, true]) {
      const e = request(sid, asString ? { system: ["base", PARTIAL_BLOCK] } : {});
      const { cm } = trial();
      cm.onContext(e, { answered: true });
      assert.deepEqual(sorted(Object.keys(e.tools)), sorted([...ALL, ...OPENCODE_OWN]));
      const text = asString ? e.system[1] : blockOf(e);
      assert.equal(text, COMPLETE_BLOCK);
    }
  });

  test("the other system blocks and their objects are untouched", () => {
    const e = request(idOf("direct"));
    const first = e.system[0];
    const { cm } = trial();
    cm.onContext(e, { answered: true });
    assert.equal(e.system[0], first);
    assert.equal(e.system[2].text, "tail");
  });
});

describe("the trial switched off, and bad input", () => {
  test("switched off: nothing is touched and nothing is recorded", () => {
    const e = request(idOf("codemode"));
    const before = JSON.stringify(e);
    const { cm, records } = trial({ enabled: false });
    cm.onContext(e, { answered: true });
    assert.equal(JSON.stringify(e), before);
    assert.deepEqual(records, []);
  });

  test("a request that is not the 2.0.30 shape is left alone and never throws", () => {
    const { cm, records } = trial();
    for (const e of [undefined, null, {}, { sessionID: "" }, { sessionID: "ses_x" }, { sessionID: "ses_x", tools: [] }, { sessionID: "ses_x", tools: "x" }, { sessionID: 3, tools: {} }]) {
      assert.doesNotThrow(() => cm.onContext(e, { answered: true }));
    }
    assert.deepEqual(records, []);
  });

  test("a failing record writer never breaks the request", () => {
    const e = request(idOf("codemode"));
    const { cm } = trial({ record: () => { throw new Error("disk full"); }, log: () => {} });
    assert.doesNotThrow(() => cm.onContext(e, { answered: true }));
  });
});

describe("the record", () => {
  test("one content-free line per session; a second request with the same facts writes nothing; a change of facts writes again", () => {
    const sid = idOf("codemode");
    const { cm, records } = trial();
    cm.onContext(request(sid), { answered: true });
    cm.onContext(request(sid), { answered: true });
    assert.equal(records.length, 1);
    assert.deepEqual(records[0], { t: 42, sid, intended: "codemode", applied: "codemode", execute: true, catalog: "kept", v: 1 });
    cm.onContext(request(sid), { answered: false });
    assert.equal(records.length, 2, "the box stopped answering: the session now gets the direct arm, and that is recorded");
    assert.equal(records[1].applied, "direct");
  });

  test("both arms are recorded with the arm their id gives", () => {
    const { cm, records } = trial();
    cm.onContext(request(idOf("direct", "x")), { answered: true });
    cm.onContext(request(idOf("codemode", "y")), { answered: true });
    assert.deepEqual(records.map((r) => [r.intended, r.applied]), [["direct", "direct"], ["codemode", "codemode"]]);
  });
});

// ------------------------------------------------------------------------------------------------------ the tool scoping answers whether the box answered

describe("lib/toolScope.ts says whether the box answered", () => {
  const scoper = (fetchFn) => createToolScope({ fetch: fetchFn, base: () => "http://manta.test", headers: () => ({}) });
  const ok = async () => new Response(JSON.stringify({ keep: ["lead"] }), { status: 200 });
  const down = async () => new Response("{}", { status: 503 });

  test("true when the answer was applied (fresh or cached), false when there is none", async () => {
    const good = scoper(ok);
    assert.equal(await good.onContext(request("ses_a")), true);
    assert.equal(await good.onContext(request("ses_a")), true, "cached");
    assert.equal(await scoper(down).onContext(request("ses_b")), false);
  });

  test("tracker #151: a session that has had an answer stays answered when a later question fails, so a Code Mode session never flips back to direct tools", async () => {
    let calls = 0;
    const flaky = async () => (++calls === 1 ? new Response(JSON.stringify({ keep: ["lead"], cache: false }), { status: 200 }) : new Response("{}", { status: 503 }));
    const s = scoper(flaky);
    const { cm, records } = trial();
    const sid = idOf("codemode");
    const reply = (n) => Array.from({ length: n }, (_, i) => ({ role: "user", content: [{ type: "text", text: `message ${i + 1}` }] }));
    const first = request(sid, { messages: reply(1) });
    cm.onContext(first, { answered: await s.onContext(first) });
    const second = request(sid, { messages: reply(2) }); // the next reply asks again, and the box can't answer
    cm.onContext(second, { answered: await s.onContext(second) });
    assert.equal(calls, 2);
    assert.deepEqual(sorted(Object.keys(second.tools)), sorted(Object.keys(first.tools)), "the same tool list, request after request");
    for (const n of CODE_MODE_TOOLS) assert.ok(!(n in second.tools), `${n} flipped back to a direct tool`);
    assert.deepEqual(records.map((r) => r.applied), ["codemode"], "recorded once: the arm never changed");
  });

  test("false for a request with no scoped tool to ask about, and for a shape it does not know", async () => {
    const s = scoper(ok);
    assert.equal(await s.onContext(request("ses_c", { tools: tools(["read", "execute"]) })), false);
    assert.equal(await s.onContext({ sessionID: "ses_d", tools: [] }), false);
  });
});

// ------------------------------------------------------------------------------------------------------ the plugin entry

describe("plugin entry: the second registration", () => {
  async function registered(env) {
    const added = [];
    const hooks = {};
    const saved = process.env[TRIAL_ENV];
    if (env === undefined) delete process.env[TRIAL_ENV];
    else process.env[TRIAL_ENV] = env;
    try {
      await pluginDef.setup({
        location: { directory: "/work/proj" },
        tool: { transform: async (cb) => cb({ add: (d) => added.push(d), update() {} }), hook: async () => {} },
        session: { hook: async (kind, fn) => void (hooks[kind] = fn) },
        event: { subscribe: () => (async function* () {})() },
      });
    } finally {
      if (saved === undefined) delete process.env[TRIAL_ENV];
      else process.env[TRIAL_ENV] = saved;
    }
    return { added, hooks };
  }

  test("with the trial on, each listed tool is registered twice (direct, and Code Mode under the manta namespace); every other tool once", async () => {
    const { added } = await registered(undefined);
    for (const n of ALL) {
      const copies = added.filter((d) => d.name === n);
      if (CODE_MODE_TOOLS.includes(n)) {
        assert.equal(copies.length, 2, n);
        assert.deepEqual(copies.map((d) => d.options).sort((a, b) => Number(a.codemode) - Number(b.codemode)), [{ codemode: false }, { codemode: true, namespace: CODE_MODE_NAMESPACE }], n);
      } else {
        assert.equal(copies.length, 1, n);
        assert.deepEqual(copies[0].options, { codemode: false }, n);
      }
    }
  });

  test("with the trial switched off, every tool is registered once, direct: today's registry", async () => {
    const { added } = await registered("0");
    assert.equal(added.length, ALL.length);
    assert.ok(added.every((d) => d.options.codemode === false && d.options.namespace === undefined));
  });

  test("both copies of a tool run the same code with the calling session's context", async () => {
    const { added } = await registered(undefined);
    const copies = added.filter((d) => d.name === "webhook_list");
    const calls = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ hooks: [] }), { status: 200 });
    };
    try {
      for (const c of copies) await c.execute({}, { sessionID: "ses_run", messageID: "msg_1" });
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.equal(calls.length, 2);
    assert.ok(calls.every((u) => u.includes("sessionID=ses_run")), calls.join(" "));
  });

  test("the context hook applies the arm after the tool scoping (a lead chat: the box answered)", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({ keep: ["lead"] }), { status: 200 });
    try {
      const { hooks } = await registered(undefined);
      const e = request(idOf("codemode"));
      await hooks.context(e);
      assert.ok(!("webhook_list" in e.tools), "moved");
      assert.ok("agent_handoff" in e.tools, "the lead's tools stay");
      assert.ok(!("agent_propose" in e.tools), "the scoping still removed the Architect's tools");
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
