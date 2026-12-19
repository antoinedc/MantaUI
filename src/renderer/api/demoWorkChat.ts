// The work-modes conversation's demo transcript (`?demo&state=work-chat&ui=wm`): the round-9 mockup's Envie conversation (docs/superpowers/specs/work-modes/r9/app.html,
// `#chat`), so the app and the mockup show the same content and the visual check can compare them. Served only in this state, so no other baseline moves.
// Tool calls are real opencode parts; the box's own annotation (`viewed` in demoApi) turns them into runs, so the "N steps" line is computed exactly as live.

import type { OpencodeMessage, OpencodePart } from "../../shared/types";
import { demoState } from "./demoFixture.js";

// Dec 18 2026, local: the mockup's "today". The clock stamps on the step rows are local time.
const at = (h: number, m: number): number => new Date(2026, 11, 18, h, m).getTime();

const user = (id: string, text: string, t: number): OpencodeMessage =>
  ({ info: { id, sessionID: demoState.activeSessionId, role: "user", time: { created: t } }, parts: [{ id: `${id}_t`, messageID: id, type: "text", text }] }) as unknown as OpencodeMessage;
const reply = (id: string, parts: OpencodePart[], t: number): OpencodeMessage =>
  ({
    info: { id, sessionID: demoState.activeSessionId, role: "assistant", modelID: "claude-sonnet-5-5", providerID: "anthropic", time: { created: t, completed: t + 4000 } },
    parts,
  }) as unknown as OpencodeMessage;
const text = (mid: string, body: string): OpencodePart => ({ id: `${mid}_x`, messageID: mid, type: "text", text: body }) as OpencodePart;
let n = 0;
const tool = (mid: string, name: string, input: Record<string, unknown>, t: number, output = "ok"): OpencodePart =>
  ({ id: `${mid}_c${++n}`, messageID: mid, type: "tool", tool: name, state: { status: "completed", input, output, time: { start: t, end: t + 800 } } }) as unknown as OpencodePart;

/** Built per call: ids restart, so two reads give the same transcript. */
export function workChatTranscript(): OpencodeMessage[] {
  n = 0;
  const t1 = at(9, 26);
  const t3 = at(9, 41);
  return [
    user("wc_u1", "summarize what was built overnight and decisions taken", t1),
    reply(
      "wc_a1",
      [
        tool("wc_a1", "read", { filePath: "/envie/tracker/overnight.md" }, t1),
        tool("wc_a1", "read", { filePath: "/envie/tracker/decisions.md" }, t1 + 1000),
        tool("wc_a1", "read", { filePath: "/envie/reader/CHANGELOG.md" }, t1 + 2000),
        tool("wc_a1", "read", { filePath: "/envie/app/CHANGELOG.md" }, t1 + 3000),
        tool("wc_a1", "bash", { command: "git log --since=21:40 --oneline", description: "Checked git since 21:40" }, t1 + 4000),
        tool("wc_a1", "bash", { command: "git log --since=21:40 --oneline", description: "Checked git in the app" }, t1 + 5000),
        text("wc_a1", "Four fixes shipped overnight: split words in PDFs #205, “waiting” instead of “failed” #148, and two Google-matching fixes #82 #84. Two live checks ran; results are on the tasks.\n\nYour “Google wins” decision is built and in review #212. Two decisions still need you: #13 and #74."),
        tool("wc_a1", "agent_start_task", { title: "Merge with main", project: "envie-0a1b2c3d4e" }, t1 + 240_000),
        tool("wc_a1", "agent_start_task", { title: "Reader timeouts", project: "envie-0a1b2c3d4e" }, t1 + 241_000),
        tool("wc_a1", "agent_start_task", { title: "Independent review", project: "envie-0a1b2c3d4e" }, t1 + 242_000),
      ],
      t1,
    ),
    reply("wc_a1b", [text("wc_a1b", "I started three tasks: the merge, the reader timeouts and the review.")], t1 + 250_000),
    user("wc_u2", "I thought I saw some kind of weekly duplicate check being built? what's that? i'm not sure i like it", at(9, 38)),
    reply(
      "wc_a2",
      [
        tool("wc_a2", "read", { filePath: "/envie/schedules/weekly-duplicate-merge.md" }, at(9, 39)),
        text("wc_a2", "It's a scheduled check: every Friday at 10:00 it counts how many duplicate places were merged and how many announced counts were shown, to catch regressions. It changes nothing in the app."),
      ],
      at(9, 39),
    ),
    user("wc_u3", "ok lets keep it running, is that a routine? can we also log those measurement in posthog", t3),
    reply(
      "wc_a3",
      [
        tool("wc_a3", "agent_start_task", { title: "Send the weekly numbers to PostHog", project: "envie-0a1b2c3d4e" }, t3),
        text("wc_a3", "Yes, it runs Fridays at 10:00. Sending the numbers to PostHog is new work, so I created #210; dev is on it. I'll tell you when the first numbers arrive."),
      ],
      t3,
    ),
    user("wc_u4", "also mac is now up", at(9, 51)),
    reply("wc_a4", [text("wc_a4", "Thanks. The iOS build ran on it at 09:54 and passed. The tester notes for this build are ready.")], at(9, 52)),
  ];
}
