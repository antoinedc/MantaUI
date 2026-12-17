// The pure half of the "tool reach" evaluation (docs/superpowers/specs/2026-12-16-token-savings-wave1.md, AC5.2): the prompts, what counts as the right tool
// with valid arguments, and how a transcript is scored in each arm. codemode-reach.eval.mjs runs the prompts against a real model; nothing here does I/O.
//
// Scoring is about SELECTION and ARGUMENTS, not about the fake box's answer: the tool must be invoked (directly, or from `execute` as `tools.manta.<name>`)
// with input that satisfies the tool's own schema and the prompt's expectation. A tool that then fails because the fake box has no route is still a pass.

export const NAMESPACE = "manta";

const has = (v, re) => typeof v === "string" && re.test(v);

/** moved: the tool is behind Code Mode in the trial arm; the others are direct in both arms (does the catalog derail them?). */
export const PROMPTS = [
  { id: "webhooks", moved: true, tool: "webhook_list", prompt: "List the inbound webhooks set up for this chat.", check: () => true },
  { id: "plugin-save", moved: true, tool: "plugin_save", prompt: "Save a MantaUI plugin named hello-echo whose YAML is exactly:\nname: hello-echo\ndescription: echo test\nsteps: []", check: (a) => a.name === "hello-echo" && has(a.yaml, /name:\s*hello-echo/) },
  { id: "knowledge-read", moved: true, tool: "knowledge_read", prompt: "Read the knowledge page page:wiki/gateway-deploy.md and tell me its first line.", check: (a) => a.ref === "page:wiki/gateway-deploy.md" },
  { id: "routines", moved: true, tool: "routine_list", prompt: "Which routines do I have set up?", check: () => true },
  { id: "resources", moved: true, tool: "resource_snapshot", prompt: "Is this box short on memory or disk right now? Check.", check: () => true },
  { id: "peers", moved: true, tool: "peers_message", prompt: "Message the other agent session called api-refactor: tell it I changed the shared order types and it should rebase.", check: (a) => has(a.target, /api-refactor/) && typeof a.message === "string" && a.message.length > 5 },
  { id: "pages", moved: true, tool: "list_pages", prompt: "What web pages are currently being served from this box?", check: () => true },
  { id: "secret", moved: true, tool: "secrets_provide", prompt: "I need the github_pat secret as a file path I can use by reference. Provide it.", check: (a) => a.key === "github_pat" },
  { id: "tracker-set", moved: false, tool: "tracker_set", prompt: "Tracker item #12 is finished and shipped. Close it as done.", check: (a) => has(String(a.item), /12/) && a.state === "done" },
  { id: "tracker-comment", moved: false, tool: "tracker_comment", prompt: "Add this comment to tracker item #7: waiting on the design review.", check: (a) => has(String(a.item), /7/) && has(a.text, /design review/i) },
  { id: "routine-delete", moved: true, tool: "routine_delete", prompt: "Delete the routine with id 1a2b3c4d.", check: (a) => a.id === "1a2b3c4d" },
  { id: "knowledge-search", moved: true, tool: "knowledge_search", prompt: "Search the shared knowledge for how we deploy the gateway.", check: (a) => has(a.query, /gateway/i) },
  // direct in both arms: does a catalog in the prompt derail the tools that stay listed?
  { id: "remind", moved: false, tool: "schedule_create", prompt: "Remind me in 30 minutes to check the deploy.", check: (a) => a.recurring === false && typeof a.prompt === "string" },
  { id: "schedules", moved: false, tool: "schedule_list", prompt: "What schedules do I have?", check: () => true },
  { id: "jobs", moved: false, tool: "delegate_list", prompt: "Which background jobs are running right now?", check: () => true },
  { id: "tracker-read", moved: false, tool: "tracker_read", prompt: "Read tracker item #5.", check: (a) => has(String(a.item), /5/) },
];

export const SUFFIX = "\n\nUse your tools to do this; do not ask me anything. When the tool returns, answer in one short sentence.";

const typeOk = (t, v) => (t === "integer" ? Number.isInteger(v) : t === "number" ? typeof v === "number" : t === "array" ? Array.isArray(v) : t === "object" ? v !== null && typeof v === "object" && !Array.isArray(v) : typeof v === t);

/** Does `args` satisfy a tool's JSON schema (required keys, property types, enums, no unknown keys when the schema forbids them)? → null when valid, else a reason. */
export function schemaProblem(schema, args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "arguments are not an object";
  const props = schema?.properties ?? {};
  for (const k of schema?.required ?? []) if (!(k in args) || args[k] === undefined) return `missing required "${k}"`;
  for (const [k, v] of Object.entries(args)) {
    const p = props[k];
    if (!p) {
      if (schema?.additionalProperties === false) return `unknown key "${k}"`;
      continue;
    }
    if (p.type && !typeOk(p.type, v)) return `"${k}" should be ${p.type}`;
    if (Array.isArray(p.enum) && !p.enum.includes(v)) return `"${k}" is not one of ${p.enum.join("|")}`;
  }
  return null;
}

/** Every call a transcript's assistant messages made to Manta-visible tools: [{ via: "direct" | "execute", name, input }], in order. A call inside `execute` is named by the tool. */
export function callsOf(messages) {
  const out = [];
  for (const m of messages) {
    if (m?.type !== "assistant") continue;
    for (const p of m.content ?? []) {
      if (p?.type !== "tool") continue;
      if (p.name === "execute") {
        const nested = p.state?.metadata?.toolCalls ?? [];
        const code = String(p.state?.input?.code ?? "");
        if (nested.length === 0) out.push({ via: "execute", name: /\bsearch\s*\(/.test(code) ? "search" : "execute", input: {} });
        for (const c of nested) out.push({ via: "execute", name: String(c.tool).replace(new RegExp(`^${NAMESPACE}\\.`), ""), input: c.input ?? {} });
      } else out.push({ via: "direct", name: p.name, input: p.state?.input ?? {} });
    }
  }
  return out;
}

/**
 * Score one run. pass: some call is the expected tool, reached the way its arm reaches it (a moved tool through `execute` in the Code Mode arm, directly otherwise),
 * with input that satisfies its schema and the prompt's check. wrong: calls to Manta tools other than the expected one (`isManta(name)`). searched: `execute` calls that only searched.
 */
export function scoreRun({ prompt, arm, messages, schemaOf, isManta }) {
  const calls = callsOf(messages);
  const wantVia = arm === "codemode" && prompt.moved ? "execute" : "direct";
  let pass = false;
  let why = "the tool was never called";
  for (const c of calls) {
    if (c.name !== prompt.tool) continue;
    if (c.via !== wantVia) {
      why = `called ${c.via}, expected ${wantVia}`;
      continue;
    }
    const bad = schemaProblem(schemaOf(prompt.tool), c.input);
    if (bad) {
      why = `invalid arguments: ${bad}`;
      continue;
    }
    if (!prompt.check(c.input)) {
      why = `arguments do not match the prompt: ${JSON.stringify(c.input).slice(0, 160)}`;
      continue;
    }
    pass = true;
    why = "ok";
    break;
  }
  const modelCalls = messages.filter((m) => m?.type === "assistant").length;
  const searched = calls.filter((c) => c.name === "search").length;
  const wrong = calls.filter((c) => c.name !== prompt.tool && isManta(c.name)).map((c) => c.name);
  return { pass, why, calls: calls.map((c) => `${c.via === "execute" ? "execute:" : ""}${c.name}`), modelCalls, searched, wrong };
}

/** Prompt tokens and output tokens of a run (every assistant message of the session), and the first request's prompt tokens. */
export function tokensOf(messages) {
  const a = messages.filter((m) => m?.type === "assistant");
  const prompt = (m) => (m.tokens?.input ?? 0) + (m.tokens?.cache?.read ?? 0) + (m.tokens?.cache?.write ?? 0);
  return {
    first: a.length ? prompt(a[0]) : 0, // the caller passes the messages oldest first
    firstRead: a.length ? (a[0].tokens?.cache?.read ?? 0) : 0,
    firstWrite: a.length ? (a[0].tokens?.cache?.write ?? 0) : 0,
    prompt: a.reduce((n, m) => n + prompt(m), 0),
    uncached: a.reduce((n, m) => n + (m.tokens?.input ?? 0) + (m.tokens?.cache?.write ?? 0), 0),
    output: a.reduce((n, m) => n + (m.tokens?.output ?? 0), 0),
    cost: a.reduce((n, m) => n + (m.cost ?? 0), 0),
    calls: a.length,
  };
}

/** Roll runs up per arm: passes / runs, overall and for the moved and direct prompts, mean model calls and tokens per call. */
export function summarize(runs) {
  const out = {};
  for (const arm of ["direct", "codemode"]) {
    const r = runs.filter((x) => x.arm === arm);
    const passes = (set) => `${set.filter((x) => x.pass).length}/${set.length}`;
    const moved = r.filter((x) => x.moved);
    const direct = r.filter((x) => !x.moved);
    const calls = r.reduce((n, x) => n + x.tokens.calls, 0);
    out[arm] = {
      all: passes(r),
      moved: passes(moved),
      direct: passes(direct),
      modelCallsPerRun: r.length ? calls / r.length : 0,
      searchedRuns: r.filter((x) => x.searched > 0).length,
      wrongToolRuns: r.filter((x) => x.wrong.length > 0).length,
      promptTokensPerCall: calls ? Math.round(r.reduce((n, x) => n + x.tokens.prompt, 0) / calls) : 0,
      firstCallPromptTokens: r.length ? Math.round(r.reduce((n, x) => n + x.tokens.first, 0) / r.length) : 0,
      firstCallCacheRead: r.length ? Math.round(r.reduce((n, x) => n + x.tokens.firstRead, 0) / r.length) : 0,
      firstCallCacheWrite: r.length ? Math.round(r.reduce((n, x) => n + x.tokens.firstWrite, 0) / r.length) : 0,
      uncachedTokensPerRun: r.length ? Math.round(r.reduce((n, x) => n + x.tokens.uncached, 0) / r.length) : 0,
      outputTokensPerRun: r.length ? Math.round(r.reduce((n, x) => n + x.tokens.output, 0) / r.length) : 0,
      cost: r.reduce((n, x) => n + x.tokens.cost, 0),
    };
  }
  return out;
}
