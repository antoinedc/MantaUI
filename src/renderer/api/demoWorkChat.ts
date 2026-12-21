// The work-modes conversation's demo transcript (`?demo&state=work-chat`): the round-9 mockup's Envie conversation (docs/superpowers/specs/work-modes/r9/app.html,
// `#chat`), so the app and the mockup show the same content and the visual check can compare them. Served only in this state, so no other baseline moves.
// Tool calls are real opencode parts; the box's own annotation (`viewed` in demoApi) turns them into runs, so the "N steps" line is computed exactly as live.

import type { DelegateJob, OpencodeMessage, OpencodePart } from "../../shared/types";
import type { ActivityRow, ArtifactRow, WorkItem } from "../../shared/workTypes";
import { demoActiveSessionId, demoState } from "./demoFixture.js";
import { DEMO_INLINE_IDS, WM_INLINE, WM_INLINE_STRESS } from "./demoWork.js";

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
    workChatResultMessage(),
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
    // the reply that delivers the notes: the artifact below was made while it was running (work/artifactMatch.ts)
    reply("wc_a4", [text("wc_a4", "Thanks. The iOS build ran on it at 09:54 and passed. The tester notes for this build are ready.")], at(9, 58) - 3_000),
    ...inlineSnippets(),
    ...glassTurns(),
  ];
}

/** `?wmglass`: a long run of turns with busy content (code, a table, a bar chart), so the glass bars have something to blur while the conversation scrolls under them (scripts/visual/wm-chrome-electron.cjs). */
const WM_GLASS = typeof window !== "undefined" && new URLSearchParams(window.location.search).has("wmglass");
/** `&wmglass=solid`: the chart's bars are solid ink (█), the worst case for text over a blurred bar; by default they are the half-tone ▒ of a chart with lighter fills. */
const WM_GLASS_BAR = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("wmglass") === "solid" ? "█" : "▒";
function glassTurns(): OpencodeMessage[] {
  if (!WM_GLASS) return [];
  const code = (i: number) =>
    "```ts\n" +
    [
      `export async function readHost${i}(url: string, opts: { retries: number; timeoutMs: number }): Promise<Result> {`,
      "  const started = Date.now();",
      "  for (let attempt = 0; attempt <= opts.retries; attempt += 1) {",
      "    try {",
      '      const res = await fetch(url, { signal: AbortSignal.timeout(opts.timeoutMs), headers: { accept: "text/html" } });',
      '      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);',
      "      return { ok: true, body: await res.text(), tookMs: Date.now() - started, attempt };",
      "    } catch (err) {",
      "      if (attempt === opts.retries) return { ok: false, error: String(err), tookMs: Date.now() - started, attempt };",
      "    }",
      "  }",
      "}",
    ].join("\n") +
    "\n```";
  const table = (i: number) =>
    "| Host | Reads | Timeouts | Retries | p95 (ms) |\n| --- | ---: | ---: | ---: | ---: |\n" +
    Array.from({ length: 6 }, (_, r) => `| host-${i}-${r}.example.com | ${(r + 3) * 41} | ${(r * 7 + i) % 13} | ${(r * 3 + i) % 9} | ${120 + ((r * 37 + i * 11) % 400)} |`).join("\n");
  const chart = (i: number) =>
    "```text\n" +
    Array.from({ length: 7 }, (_, r) => `W${r + 1}  ${WM_GLASS_BAR.repeat(4 + ((r * 5 + i * 3) % 24))}${"░".repeat(28 - (4 + ((r * 5 + i * 3) % 24)))} ${4 + ((r * 5 + i * 3) % 24)}`).join("\n") +
    "\n```";
  const out: OpencodeMessage[] = [];
  for (let i = 0; i < 36; i += 1) {
    const t = at(10, 20) + i * 120_000;
    out.push(user(`wg_u${i}`, `round ${i + 1}: show the reader's retry code, the weekly table and the chart`, t));
    out.push(reply(`wg_a${i}`, [text(`wg_a${i}`, `Here is round ${i + 1}.\n\n${code(i)}\n\n${table(i)}\n\nTimeouts per week:\n\n${chart(i)}\n\nThe retry budget held in every week but the third.`)], t + 5_000));
  }
  return out;
}

/** `?wminline=<address>`: two inline HTML snippets at the end of the conversation, as the live `widget_show` tool leaves them in a transcript (the box finds them there: `canonicalWidgetEntries`). */
function inlineSnippets(): OpencodeMessage[] {
  if (!WM_INLINE) return [];
  const call = (mid: string, id: string, title: string, width: number, height: number, t: number): OpencodePart =>
    tool(mid, "widget_show", { html: "<html></html>", title, width, height }, t, `Widget registered at ${WM_INLINE}/widgets/${id}.`);
  if (WM_INLINE_STRESS) {
    return [
      user("wc_u5", "show me the three odd ones", at(10, 4)),
      reply(
        "wc_a5",
        [
          call("wc_a5", DEMO_INLINE_IDS.vh, "Viewport-tall body", 520, 120, at(10, 5)),
          call("wc_a5", DEMO_INLINE_IDS.vhChild, "Viewport-tall box", 520, 120, at(10, 5) + 1000),
          call("wc_a5", DEMO_INLINE_IDS.churn, "Never stops changing", 520, 120, at(10, 5) + 2000),
          call("wc_a5", DEMO_INLINE_IDS.grow, "Grows by CSS", 520, 120, at(10, 5) + 3000),
        ],
        at(10, 5),
      ),
    ];
  }
  return [
    user("wc_u5", "how did invoice volume move this month? and show me the long list of weekly numbers", at(10, 4)),
    reply(
      "wc_a5",
      [
        text("wc_a5", "Invoices are up 46 % since early November; last week was the best yet (71)."),
        call("wc_a5", DEMO_INLINE_IDS.chart, "Invoices per week", 520, 200, at(10, 5)),
        text("wc_a5", "And the whole list, which is long:"),
        call("wc_a5", DEMO_INLINE_IDS.tall, "Weekly numbers", 520, 200, at(10, 6)),
      ],
      at(10, 5),
    ),
  ];
}

// ---- what the box would say about this conversation (served only in this state; the project is Envie) ---------------------------------------------------------------

const MODEL = { sonnet: "anthropic/claude-sonnet-5-5", opus: "anthropic/claude-opus-5-5" } as const;
const TASKS = [
  { n: 202, id: "job_wc_202", itemId: "itm_202", title: "Merge with main", agent: "dev", agentName: "Dev", model: MODEL.sonnet, at: at(9, 30) + 5_000 },
  { n: 211, id: "job_wc_211", itemId: "itm_211", title: "Reader timeouts", agent: "tech-lead", agentName: "Tech lead", model: MODEL.opus, at: at(9, 30) + 8_000 },
  { n: 212, id: "job_wc_212", itemId: "itm_212", title: "Independent review", agent: "reviewer", agentName: "Reviewer", model: MODEL.opus, at: at(9, 30) + 11_000 },
] as const;

/** The three tasks of the first reply: two running, the review finished (its result is in the transcript). */
export function workChatJobs(): DelegateJob[] {
  return [...TASKS.map(
    (t) =>
      ({
        id: t.id,
        name: t.title.toLowerCase().replace(/\s+/g, "-"),
        title: t.title,
        prompt: "",
        model: null,
        modelUsed: t.model,
        agent: `agent-${t.agent}`,
        parentSessionID: demoActiveSessionId,
        parentDirectory: "/home/dev/projects/envie",
        childSessionID: `ses_wc_${t.n}`,
        tmuxSession: null,
        windowIndex: null,
        worktree: null,
        branch: null,
        baseSha: null,
        status: t.n === 212 ? "done" : "running",
        activity: null,
        createdAt: t.at,
        startedAt: t.at,
        finishedAt: t.n === 212 ? at(9, 36) : null,
        result: null,
        error: null,
        filesChanged: null,
        origin: "delegate",
        engine: "v2",
        completionOwner: "manta",
        launchState: "running",
        attempt: 1,
        startedFrom: "agent-chat",
        project: { slug: "envie", name: "Envie" },
      }) as unknown as DelegateJob,
  ), workChatLooseJob()];
}

/**
 * A run the box lists under no task: its chip opens the job's own panel (work/JobPanel). It reports a checklist, so the panel shows steps.
 * Not in TASKS, so the feed has no row for it.
 */
export function workChatLooseJob(): DelegateJob {
  const startedAt = at(9, 44);
  const items = [
    { text: "Read the sitemap", status: "done" },
    { text: "Rebuild the index", status: "current" },
    { text: "Compare the result counts", status: "pending" },
  ] as const;
  return {
    id: "job_wc_loose",
    name: "reindex-the-search",
    title: "Reindex the search",
    prompt: "",
    model: null,
    modelUsed: MODEL.sonnet,
    agent: "agent-dev",
    agentName: "Dev",
    parentSessionID: demoActiveSessionId,
    parentDirectory: "/home/dev/projects/envie",
    childSessionID: "ses_wc_loose",
    tmuxSession: null,
    windowIndex: null,
    worktree: null,
    branch: null,
    baseSha: null,
    status: "running",
    activity: null,
    createdAt: startedAt,
    startedAt,
    finishedAt: null,
    result: null,
    error: null,
    filesChanged: null,
    origin: "delegate",
    engine: "v2",
    completionOwner: "manta",
    launchState: "running",
    attempt: 1,
    project: { slug: "envie", name: "Envie" },
    view: {
      rev: { epoch: 1, n: 1 },
      asOf: startedAt,
      state: "working",
      headline: "Rebuilding the index",
      headlineSource: "model",
      steps: { done: 1, total: 3, current: "Rebuild the index", items: [...items], source: "checklist", planRevision: 1, grewAt: null },
      bar: null,
      live: null,
      startedAt,
      endedAt: null,
      lastProgressAt: null,
      ceilingAt: null,
      milestones: [],
      files: null,
      usage: null,
      model: MODEL.sonnet,
    },
  } as unknown as DelegateJob;
}

/** What the box would answer for the three tasks' own panels (`work:item`): the run of each, so "Open session" has the run to open. */
export function workChatItem(n: number): WorkItem | null {
  const t = TASKS.find((x) => x.n === n);
  if (!t) return null;
  const running = n !== 212;
  const started = { at: t.at, kind: "run-started", agent: t.agent, agentName: t.agentName, model: t.model, text: t.title };
  return {
    item: { id: t.itemId, number: t.n, title: t.title, state: running ? "active" : "done", priority: "normal" },
    header: { pill: running ? "running" : "done" },
    now: running ? { itemId: t.itemId, number: t.n, title: t.title, runs: 1, agent: t.agent, agentName: t.agentName, model: t.model, startedAt: t.at, line: "Working through the change", step: null, jobId: t.id, sessionId: `ses_wc_${t.n}` } : null,
    result: running ? null : { status: "done", at: at(9, 36), text: "The change is sound" },
    history: running ? [started] : [{ at: at(9, 36), kind: "run-ended", agent: t.agent, agentName: t.agentName, model: t.model, status: "done", text: "The change is sound" }, started],
    artifacts: [],
    runs: [{ jobId: t.id, sessionId: `ses_wc_${t.n}`, status: running ? "running" : "done", live: running }],
  };
}

/** The finished review's result, which reached the conversation after the reply that started it. */
export function workChatResultMessage(): OpencodeMessage {
  return {
    info: { id: "wc_r212", sessionID: demoState.activeSessionId, role: "assistant", time: { created: at(9, 36), completed: at(9, 36) + 1_000 }, background: true },
    parts: [
      {
        id: "wc_r212_bg",
        messageID: "wc_r212",
        type: "background-result",
        childSessionId: "ses_wc_212",
        jobId: "job_wc_212",
        state: "completed",
        name: "Independent review",
        agent: "agent-reviewer",
        model: MODEL.opus,
        text: '[background job "Independent review" done]\nThe change is sound; one nit on the closing-time label, already fixed.',
      } as unknown as OpencodePart,
    ],
  } as unknown as OpencodeMessage;
}

/** The feed's rows for those runs: which task each one is (work/taskIndex.ts matches them to the conversation by agent and time). */
export function workChatActivity(): ActivityRow[] {
  return TASKS.map((t) => ({ at: t.at + 2_000, kind: "run-started", jobId: t.id, itemId: t.itemId, number: t.n, title: t.title, agent: t.agent, agentName: t.agentName, model: t.model }) as ActivityRow);
}

/** The notes the iOS build left, made while the last reply was running. */
export function workChatArtifacts(): ArtifactRow[] {
  return [
    {
      id: "art_a1",
      project: "envie",
      projectName: "Envie",
      kind: "text",
      source: "demo",
      title: "TestFlight “What to test” notes, build 0.9.14",
      action: "copy",
      agent: "dev",
      agentName: "Dev",
      model: MODEL.sonnet,
      createdAt: at(9, 58),
      sessionId: demoActiveSessionId, // made in this conversation (work/artifactMatch.ts)
      ready: true,
    },
  ];
}
