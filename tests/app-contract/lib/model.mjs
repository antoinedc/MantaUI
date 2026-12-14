// model.mjs — the scripted "model" behind opencode in the sandbox (scripts/opencode-v2/mock-anthropic.mjs speaks the Anthropic API).
//
// What it says is a pure function of the conversation, so a case controls it through its prompts:
//   "Reply with exactly: X"                                  → text X                       (the mock's own grammar)
//   "Run exactly this shell command and nothing else: CMD ." → a bash tool call            (the REAL tool runs CMD in the sandbox)
//   "Use the question tool to ask …"                         → a `question` tool call       (stays pending until answered / rejected)
//   "CALL_TOOL <name> <json>"                                → that Manta tool, called with the JSON arguments, ONCE; then "tool done"
//                                                              (the tool reaches the box exactly as in production: plugin → /api/…)
// Anything else → "ok". The model never reaches a real provider: opencode's provider baseURL is the mock (harness.mjs).

import { decide as baseDecide } from "../../../scripts/opencode-v2/mock-anthropic.mjs";

const textsOf = (m) => (typeof m.content === "string" ? [m.content] : (m.content ?? []).filter((c) => c.type === "text").map((c) => c.text));
const hasToolResult = (m) => Array.isArray(m.content) && m.content.some((c) => c.type === "tool_result");

export function contractDecide(body) {
  const msgs = body.messages ?? [];
  const toolNames = (body.tools ?? []).map((t) => t.name);
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].role !== "user" || hasToolResult(msgs[i])) continue;
    for (const t of textsOf(msgs[i])) {
      const m = t.match(/CALL_TOOL (\S+) (\{[^\n]*\})/);
      if (!m) continue;
      const answered = msgs.slice(i + 1).some(hasToolResult);
      if (answered) return { kind: "text", text: "tool done" };
      const name = toolNames.find((n) => n === m[1]);
      if (!name) return { kind: "text", text: `tool ${m[1]} is not available` };
      let input;
      try {
        input = JSON.parse(m[2]);
      } catch {
        return { kind: "text", text: "bad CALL_TOOL json" };
      }
      return { kind: "tool", name, input };
    }
    break;
  }
  return baseDecide(body);
}

/** The prompt text that makes the scripted model call a Manta tool. */
export const callToolPrompt = (name, args) => `CALL_TOOL ${name} ${JSON.stringify(args)}`;
