// model.mjs — the scripted "model" behind opencode in the sandbox (scripts/opencode-v2/mock-anthropic.mjs speaks the Anthropic API).
//
// What it says is a pure function of the LAST user message of the request (not of the whole history), so a case controls it through its
// prompts and a long conversation never bleeds earlier prompts into a reply:
//   "Reply with exactly: X"                                  → text X
//   "Run exactly this shell command and nothing else: CMD . Then reply with exactly: X"
//                                                            → a bash tool call (the REAL tool runs CMD in the sandbox), then text X
//   "Use the question tool to ask …"                         → a `question` tool call (pending until answered / rejected), then "question done"
//   "CALL_TOOL <name> <json>"                                → that tool, called with the JSON arguments ONCE, then "tool done"
//                                                              (a Manta tool reaches the box exactly as in production: plugin → /api/…;
//                                                              a name the session does not have answers "tool <name> is not available; have: …")
// Anything else → "ok". The model never reaches a real provider: opencode's provider baseURL is the mock (harness.mjs).

const textsOf = (m) => (typeof m.content === "string" ? [m.content] : (m.content ?? []).filter((c) => c.type === "text").map((c) => c.text));
const hasToolResult = (m) => Array.isArray(m.content) && m.content.some((c) => c.type === "tool_result");

export function contractDecide(body) {
  const msgs = body.messages ?? [];
  const toolNames = (body.tools ?? []).map((t) => t.name);
  let idx = -1;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].role === "user" && !hasToolResult(msgs[i]) && textsOf(msgs[i]).some((t) => t.trim())) {
      idx = i;
      break;
    }
  }
  if (idx < 0) return { kind: "text", text: "ok" };
  const text = textsOf(msgs[idx]).join("\n");
  const afterTool = msgs.slice(idx + 1).some(hasToolResult);

  const call = text.match(/CALL_TOOL (\S+) (\{[^\n]*\})/);
  if (call) {
    if (afterTool) return { kind: "text", text: "tool done" };
    const name = toolNames.find((n) => n === call[1]);
    if (!name) return { kind: "text", text: `tool ${call[1]} is not available; have: ${toolNames.filter((n) => !/^(mcp|manta_)/.test(n)).sort().join(",")}` };
    try {
      return { kind: "tool", name, input: JSON.parse(call[2]) };
    } catch {
      return { kind: "text", text: "bad CALL_TOOL json" };
    }
  }
  const shell = text.match(/Run exactly this shell command and nothing else:\s*([\s\S]*?)\s+\.\s+Then reply with exactly:\s*(.+)$/im);
  if (shell) {
    if (afterTool) return { kind: "text", text: shell[2].trim() };
    const name = toolNames.find((n) => /^(bash|shell)$/i.test(n));
    if (name) return { kind: "tool", name, input: { command: shell[1], description: "contract command" } };
  }
  if (/Use the question tool/.test(text)) {
    if (afterTool) return { kind: "text", text: "question done" };
    const name = toolNames.find((n) => /^question$/i.test(n));
    if (name) {
      return { kind: "tool", name, input: { questions: [{ question: "Which fruit do you prefer?", header: "Fruit", options: [{ label: "Apple", description: "red" }, { label: "Pear", description: "green" }] }] } };
    }
  }
  const reply = text.match(/Reply with exactly(?: these words)?:\s*(.+)$/im);
  if (reply) return { kind: "text", text: reply[1].trim() };
  return { kind: "text", text: "ok" };
}

/** The prompt text that makes the scripted model call a tool. */
export const callToolPrompt = (name, args) => `CALL_TOOL ${name} ${JSON.stringify(args)}`;
