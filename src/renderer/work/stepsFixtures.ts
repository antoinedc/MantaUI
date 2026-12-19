// Transcript fixtures for the work-modes conversation tests (the "N steps" line). Messages as opencode sends them, before the box annotates them (`viewed`).

import type { OpencodeMessage, OpencodePart } from "../../shared/types";

export const T = 1_700_000_000_000;
export const user = (id: string, text: string): OpencodeMessage =>
  ({ info: { id, sessionID: "s", role: "user", time: { created: T } }, parts: [{ id: `${id}-t`, messageID: id, type: "text", text }] }) as unknown as OpencodeMessage;
export const asst = (id: string, parts: OpencodePart[]): OpencodeMessage =>
  ({ info: { id, sessionID: "s", role: "assistant", time: { created: T + 1000 } }, parts }) as unknown as OpencodeMessage;
export const text = (mid: string, t: string): OpencodePart => ({ id: `${mid}-x`, messageID: mid, type: "text", text: t }) as OpencodePart;
let n = 0;
export const tool = (mid: string, name: string, input: Record<string, unknown>, status = "completed", output = "OUT"): OpencodePart =>
  ({ id: `p${++n}`, messageID: mid, type: "tool", tool: name, state: { status, input, output, time: { start: T + n * 1000 } } }) as unknown as OpencodePart;

// A turn: three reads and a command, some prose, two tasks started, then the closing reply.
export const turn = (): OpencodeMessage[] => [
  user("u1", "what shipped overnight?"),
  asst("a1", [
    tool("a1", "read", { filePath: "/p/a.ts" }),
    tool("a1", "read", { filePath: "/p/b.ts" }),
    tool("a1", "read", { filePath: "/p/c.ts" }),
    tool("a1", "bash", { command: "ls" }),
    text("a1", "Found it. Starting two tasks."),
    tool("a1", "agent_start_task", { title: "Fix quotes", project: "envie-0a1b2c3d4e" }),
    tool("a1", "agent_start_task", { title: "Review", project: "envie-0a1b2c3d4e" }),
  ]),
  asst("a2", [text("a2", "Done.")]),
];

