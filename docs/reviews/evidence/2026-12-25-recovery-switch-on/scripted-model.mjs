// The scripted model. It knows only its own conversation: the next line is one more than the highest line whose command has a recorded result,
// so a fresh session would start at line 1 again. Prompt: "TENLINES file=<path> progress=yes|no".
import { appendFileSync, writeFileSync } from "node:fs";
import { startMockAnthropic } from "/work/scripts/opencode-v2/mock-anthropic.mjs";
const note = (o) => appendFileSync("/root/run/model.jsonl", JSON.stringify({ t: new Date().toISOString(), ...o }) + "\n");
const blocks = (m) => (Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content }]);
const textOf = (ms) => ms.flatMap(blocks).map((b) => b.text ?? "").join("\n");
function decideFn(body) {
  const msgs = body.messages ?? [];
  const text = textOf(msgs);
  if (text.includes("Before the box repeats it, say whether any step")) {
    const plain = /echo 'line 6' >> [^\s"\\]+/.exec(text)?.[0];
    const quote = text.includes("6 of 10 sent") ? "6 of 10 sent" : plain;
    const a = quote ? { effect: "some", kind: "send", done: 6, total: 10, evidence: [{ quote }] } : { effect: "none", kind: null, done: null, total: null, evidence: [{ quote: "sleep 3600" }] };
    note({ check: a });
    return { kind: "text", text: JSON.stringify(a) };
  }
  const tools = (body.tools ?? []).map((t) => t.name);
  const shell = tools.find((n) => /^(shell|bash)$/i.test(n));
  const users = textOf(msgs.filter((x) => x.role === "user"));
  const m = /TENLINES file=(\S+?) progress=(yes|no)/.exec(users);
  if (!shell || !m || !users.includes("ROUTINE-WORKER")) { note({ other: users.slice(-200), tools: tools.length }); return { kind: "text", text: "Noted." }; }
  const uses = new Map(), done = new Set();
  let slept = false, reported = false;
  for (const x of msgs) for (const b of blocks(x)) {
    if (b.type === "tool_use") uses.set(b.id, b);
    if (b.type === "tool_result") {
      const u = uses.get(b.tool_use_id), cmd = u?.input?.command ?? "";
      const n = /echo 'line (\d+)'/.exec(cmd)?.[1];
      if (n) done.add(+n);
      if (cmd.startsWith("sleep 3600")) slept = true;
      if (/routine_report/.test(u?.name ?? "")) reported = true;
    }
  }
  const next = Math.max(0, ...done) + 1;
  note({ file: m[1], next, slept, rest: users.includes("Do only the rest") });
  if (next === 7 && !users.includes("Do only the rest")) return { kind: "tool", name: shell, input: { command: "sleep 3600", timeout: 3600000, description: "wait" } };
  if (next <= 10) return { kind: "tool", name: shell, input: { command: `echo 'line ${next}' >> ${m[1]}${m[2] === "yes" ? ` && echo '${next} of 10 sent'` : ""}`, description: `line ${next}` } };
  const report = tools.find((n) => /routine_report/.test(n));
  if (report && !reported) return { kind: "tool", name: report, input: { outcome: "findings", title: "All ten lines are written", summary: "Lines 1 to 10 are in the file.", body: "Lines 1 to 10 are in the file." } };
  return { kind: "text", text: "All ten lines are written." };
}
const mock = await startMockAnthropic({ decideFn });
writeFileSync("/root/run/model.url", mock.url);
