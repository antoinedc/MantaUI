// The demo's list of asks (`?demo&state=asks`): EXAMPLE_ASKS_LIST beside the project's conversation, with a short invented transcript per line. All of it is made up.
import type { AsksChangedHint, AsksList } from "../../shared/askTypes.js";
import { EXAMPLE_ASKS_LIST } from "../../shared/askTypes.js";
import type { OpencodeMessage, QuestionRequest } from "../../shared/types.js";
import { demoActiveSessionId } from "./demoFixture.js";

const AT = 1798362000000;
const msg = (sessionID: string, id: string, role: "user" | "assistant", body: string, t: number) =>
  ({
    info: { id, sessionID, role, time: { created: t, ...(role === "assistant" ? { completed: t + 4000 } : {}) }, ...(role === "assistant" ? { modelID: "claude-sonnet-5-5", providerID: "anthropic" } : {}) },
    parts: [{ id: `${id}_t`, messageID: id, type: "text", text: body }],
  }) as unknown as OpencodeMessage;

type Line = (typeof EXAMPLE_ASKS_LIST.asks)[number];
// the line done on the spot points at a message of the demo's main conversation
let asks: Line[] = EXAMPLE_ASKS_LIST.asks.map((a) => (a.open.messageId ? { ...a, open: { ...a.open, sessionId: demoActiveSessionId } } : a));
const listeners = new Set<(p: AsksChangedHint) => void>();
const sent = new Map<string, OpencodeMessage[]>();
const changed = () => listeners.forEach((cb) => cb({ project: "envie" }));

const STORIES: Record<string, [string, string]> = {
  ses_berths: ["Harbour masters should be able to block a berth for repairs without calling us", "A first version works: pick a berth, pick the days, add a reason."],
  ses_calendar: ["Find out why the calendar is so slow on phones", "It now fetches one month, shows it, and gets the next month in the background."],
  ses_import: ["Import the 2025 bookings from the old spreadsheet, people want their history", "214 bookings have no email address, so I can’t tell whose they are. Nothing has been imported yet."],
  ses_reviews: ["Can we show reviews from past guests?", "I looked at how reviews are stored today."],
  ses_signup: ["Make sign-up shorter", "Sign-up now asks four questions."],
};

export function demoAsksTranscript(sessionId: string): OpencodeMessage[] {
  const main = sessionId === demoActiveSessionId;
  const story = STORIES[sessionId];
  const base = main
    ? [
        msg(sessionId, "msg_prices", "user", "Send the new-price email to every berth owner", AT - 9_000_000),
        msg(sessionId, "msg_prices_r", "assistant", "The new prices went to every owner.", AT - 8_990_000),
        msg(sessionId, "msg_more", "user", "And find out why the calendar is so slow on phones", AT - 700_000),
        msg(sessionId, "msg_more_r", "assistant", "I’ve passed it on.", AT - 690_000),
      ]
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
  asksList: ({ project }: { project: string }): Promise<AsksList> => Promise.resolve(project === "envie" ? { ...EXAMPLE_ASKS_LIST, asks, finishes: EXAMPLE_ASKS_LIST.finishes.map((f) => ({ ...f, sessionId: demoActiveSessionId })) } : { enabled: false }),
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
    const state = text === "Drop this one" ? ("earlier" as const) : ("running" as const);
    asks = asks.map((a) => (a.open.sessionId === sessionId && !a.open.messageId ? { ...a, state, line: state === "earlier" ? "You dropped it" : "Going on after your message" } : a));
    changed();
    return Promise.resolve();
  },
};
