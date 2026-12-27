// The demo's list of asks (`?demo&state=asks`): EXAMPLE_ASKS_LIST beside the project's conversation, with a short invented transcript per line. All of it is made up.
import { annotateView } from "../../server/transcriptView.mjs";
import type { AsksChangedHint, AsksList } from "../../shared/askTypes.js";
import { EXAMPLE_ASKS_LIST } from "../../shared/askTypes.js";
import type { DelegateJob, OpencodeMessage, QuestionRequest } from "../../shared/types.js";
import { demoActiveSessionId } from "./demoFixture.js";

const AT = 1798362000000;
const msg = (sessionID: string, id: string, role: "user" | "assistant", body: string, t: number) =>
  ({
    info: { id, sessionID, role, time: { created: t, ...(role === "assistant" ? { completed: t + 4000 } : {}) }, ...(role === "assistant" ? { modelID: "claude-sonnet-5-5", providerID: "anthropic" } : {}) },
    parts: [{ id: `${id}_t`, messageID: id, type: "text", text: body }],
  }) as unknown as OpencodeMessage;

type Line = (typeof EXAMPLE_ASKS_LIST.asks)[number];
const [BERTHS, CALENDAR, , , PRICES] = EXAMPLE_ASKS_LIST.asks;

// The steps inside the lines: [job, the line it belongs to, its plain words, state, what its own conversation says].
const RUNS = [
  ["0a1b2c3d", "ses_berths", "Checked by a second pair of eyes: one case isn’t clear", "done", "Blocking a free berth works. Nothing says what happens to one that is already booked."],
  ["1b2c3d4e", "ses_calendar", "Looked for the cause: the whole year was loaded at once", "done", "The phone asks for twelve months of bookings before it draws anything."],
  ["2c3d4e5f", "ses_calendar", "Trying it on older phones", "running", "The month now shows in under a second on the first phone. Two more to go."],
] as const;

const jobs = RUNS.map(
  ([id, parent, title, status], i) =>
    ({ id, name: title, title, prompt: title, model: null, parentSessionID: parent, parentDirectory: "/home/sam/harbor", childSessionID: `ses_run_${id}`, tmuxSession: null, windowIndex: null, worktree: null, branch: null, baseSha: null, status, activity: null, createdAt: AT - 400_000 + i, startedAt: AT - 400_000 + i, finishedAt: status === "done" ? AT - 300_000 : null, result: null }) as unknown as DelegateJob,
);

// the line done on the spot points at a message of the demo's main conversation
let asks: Line[] = EXAMPLE_ASKS_LIST.asks.map((a) => {
  const runs = RUNS.filter((r) => r[1] === a.open.sessionId).map(([id, , line, state]) => ({ id, line, state }));
  return { ...a, runs, open: a.open.messageId ? { ...a.open, sessionId: demoActiveSessionId } : a.open };
});
const listeners = new Set<(p: AsksChangedHint) => void>();
const sent = new Map<string, OpencodeMessage[]>();
const changed = () => listeners.forEach((cb) => cb({ project: "envie" }));

const STORIES: Record<string, [string, string]> = {
  ses_berths: ["Harbour masters should be able to block a berth for repairs without calling us", "A first version works: pick a berth, pick the days, add a reason."],
  ses_import: ["Import the 2025 bookings from the old spreadsheet, people want their history", "214 bookings have no email address, so I can’t tell whose they are. Nothing has been imported yet."],
  ses_reviews: ["Can we show reviews from past guests?", "I looked at how reviews are stored today."],
  ses_signup: ["Make sign-up shorter", "Sign-up now asks four questions."],
};

const withInfo = (m: OpencodeMessage, info: Partial<OpencodeMessage["info"]>): OpencodeMessage => ({ ...m, info: { ...m.info, ...info } });

function mainTranscript(sessionId: string): OpencodeMessage[] {
  return [
    msg(sessionId, "msg_prices", "user", "Send the new-price email to every berth owner", AT - 9_000_000),
    msg(sessionId, "msg_prices_r", "assistant", "I’ll do that now.", AT - 8_990_000),
    msg(sessionId, "msg_two", "user", "Harbour masters should be able to block a berth for repairs. And the calendar is slow on phones.", AT - 900_000),
    msg(sessionId, "msg_two_r", "assistant", "Both are under way.", AT - 890_000),
    msg(sessionId, "msg_more", "user", "The calendar is worst on older phones, try those", AT - 700_000),
    msg(sessionId, "msg_more_r", "assistant", "I’ve passed it on.", AT - 690_000),
    withInfo(msg(sessionId, "msg_note", "assistant", CALENDAR.title, AT - 200_000), { background: true, askNote: { ask: CALENDAR.id, title: CALENDAR.title, count: 1 } }),
  ];
}

/** The line that shows a message written in the main conversation, what Manta passed on, and a finished and a running step. */
function calendarTranscript(sessionId: string): OpencodeMessage[] {
  const started = msg(sessionId, `${sessionId}_a`, "assistant", "It now fetches one month, shows it, and gets the next month in the background.", AT - 500_000);
  started.parts.unshift({
    id: `${sessionId}_call`, messageID: `${sessionId}_a`, type: "tool", tool: "agent_start_task", callID: "call_calendar",
    state: { status: "completed", input: { title: RUNS[1][2] }, output: `Started (job ${RUNS[1][0]})`, time: { start: AT - 500_000, end: AT - 499_000 } },
  } as unknown as OpencodeMessage["parts"][number]);
  return [
    withInfo(msg(sessionId, `${sessionId}_brief`, "user", "Find out why the calendar is slow on phones and make it quick. People book from the harbour, often on old phones.", AT - 620_000), { askManta: { ask: CALENDAR.id } }),
    withInfo(msg(sessionId, `${sessionId}_u`, "user", "The calendar is worst on older phones, try those", AT - 600_000), { askFrom: { sessionId: demoActiveSessionId, messageId: "msg_more" } }),
    started,
  ];
}

// as a box sends them: tool calls grouped into runs, so a reply folds them into its steps line
export function demoAsksTranscript(sessionId: string): OpencodeMessage[] {
  return annotateView(rawTranscript(sessionId) as never) as unknown as OpencodeMessage[];
}

function rawTranscript(sessionId: string): OpencodeMessage[] {
  const run = RUNS.find(([id]) => sessionId === `ses_run_${id}`);
  if (run) return [msg(sessionId, `${sessionId}_a`, "assistant", run[4], AT - 350_000)];
  const story = STORIES[sessionId];
  const base =
    sessionId === demoActiveSessionId
      ? mainTranscript(sessionId)
      : sessionId === CALENDAR.open.sessionId
        ? calendarTranscript(sessionId)
        : story
          ? [msg(sessionId, `${sessionId}_u`, "user", story[0], AT - 600_000), msg(sessionId, `${sessionId}_a`, "assistant", story[1], AT - 500_000)]
          : [];
  return [...base, ...(sent.get(sessionId) ?? [])];
}

const question: QuestionRequest = {
  id: "tq_1",
  sessionID: "ses_berths",
  questions: [{ header: "Booked berths", question: "What should happen when a berth is already booked on those days?", options: [{ label: "Warn and keep the booking", description: "The harbour master sorts it out." }, { label: "Cancel and refund", description: "The guest is told by email." }] }],
} as unknown as QuestionRequest;

export const demoAsksApi = {
  asksList: ({ project }: { project: string }): Promise<AsksList> => {
    if (project !== "envie") return Promise.resolve({ enabled: false });
    const filed = [
      { messageId: "msg_prices", ask: PRICES.id, how: "opened" as const },
      { messageId: "msg_two", ask: BERTHS.id, how: "opened" as const },
      { messageId: "msg_two", ask: CALENDAR.id, how: "opened" as const },
      { messageId: "msg_more", ask: CALENDAR.id, how: "added" as const },
    ];
    // inside what the demo's main conversation holds, right after the reply that started it
    const finishes = EXAMPLE_ASKS_LIST.finishes.map((f) => ({ ...f, sessionId: demoActiveSessionId, at: AT - 8_980_000 }));
    return Promise.resolve({ ...EXAMPLE_ASKS_LIST, asks, filed, finishes });
  },
  delegateList: () => Promise.resolve(jobs),
  asksSeen: ({ ask }: { ask: string }): Promise<{ ok: true }> => {
    asks = asks.map((a) => (a.id === ask && a.state === "done" ? { ...a, seen: true, state: "earlier" as const } : a));
    changed();
    return Promise.resolve({ ok: true });
  },
  onAsksChanged: (cb: (p: AsksChangedHint) => void) => {
    listeners.add(cb);
    return () => void listeners.delete(cb);
  },
  agentsOpenProjectChat: () => Promise.resolve({ sessionId: demoActiveSessionId, tmuxSession: "infra", windowIndex: 0 }),
  opencodeQuestions: (sessionId?: string) => Promise.resolve(sessionId === "ses_berths" ? [question] : []),
  opencodePermissions: () => Promise.resolve([]),
  opencodePrompt: (sessionId: string, text: string) => {
    sent.set(sessionId, [...(sent.get(sessionId) ?? []), msg(sessionId, `${sessionId}_s${sent.get(sessionId)?.length ?? 0}`, "user", text, AT)]);
    const dropped = text === "Drop this one";
    const state = dropped ? ("earlier" as const) : ("running" as const);
    asks = asks.map((a) => (a.open.sessionId === sessionId && !a.open.messageId ? { ...a, state, dropped, line: dropped ? "You dropped it" : "Going on after your message" } : a));
    changed();
    return Promise.resolve();
  },
};
