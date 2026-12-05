// Isolated browser harness. This entry is never imported/bundled by the app.
//
// Two surfaces, both the app's real components:
//  - Fleet: the real FleetPage on a synthetic box (one project with a block, one running task, one decision). Requests reach it only as
//    the project's one outcome sentence; the request reads (`requests:*`) are answered by the check that drives this page.
//  - Chat: the real ChatPanel. Chat draws nothing for a tracked request (no card, quote, banner or control); the conversation's reply,
//    its questions and a request-linked job's running and result cards (with Open session) stay as for any other job.
import { useState } from "react";
import { createRoot } from "react-dom/client";
import "../../src/renderer/index.css";
import { useStore } from "../../src/renderer/store";
import { FleetPage } from "../../src/renderer/agents/FleetPage";
import { ChatPanel } from "../../src/renderer/ChatPanel";
import type { FleetTasks, NeedsYou, OpencodeMessage } from "../../src/shared/types";
const fleetHints = new Set<() => void>(), streams = new Set<(ev: { sub: string }) => void>();
const params = new URLSearchParams(location.search);
const realServer = params.has("real");
const SLUG = realServer ? "fixture-0123456789" : "fixture";
const subscribe = <T,>(set: Set<T>, f: T) => { set.add(f); return () => set.delete(f); };
const SID = "ses_chat";
const messages = [
  { info: { id: "msg_ask", sessionID: SID, role: "user", time: { created: 1 } }, parts: [{ id: "p_ask", messageID: "msg_ask", type: "text", text: "Make the private mockup" }] },
  { info: { id: "msg_reply", sessionID: SID, role: "assistant", time: { created: 2, completed: 3 } }, parts: [{ id: "p_reply", messageID: "msg_reply", type: "text", text: "Original unrelated conversation stays visible" }] },
  { info: { id: "msg_csv", sessionID: SID, role: "user", time: { created: 4 } }, parts: [{ id: "p_csv", messageID: "msg_csv", type: "text", text: "Separately give me a CSV" }] },
  { info: { id: "msg_bg", sessionID: SID, role: "assistant", time: { created: 5 }, background: true }, parts: [{ id: "msg_bg:bg", messageID: "msg_bg", type: "background-result", childSessionId: "ses_c2", jobId: "job_done", state: "completed", name: "Finished background run", text: "BACKGROUND_RESULT_MARK" }] },
] as unknown as OpencodeMessage[];
const job = (over: Record<string, unknown>) => ({
  id: "job_run", name: "Running background run", prompt: "", model: null, parentSessionID: SID, parentDirectory: "/x", childSessionID: "ses_c1", tmuxSession: "proj", windowIndex: 4,
  worktree: null, branch: null, baseSha: null, status: "running", activity: null, createdAt: 1, startedAt: 1, finishedAt: null, result: null, error: null, filesChanged: null,
  origin: "command", completionOwner: "manta", launchState: "running", requestTracking: { request: { projectSlug: SLUG, requestId: "req_mockup" } }, ...over,
});
const lists = new Set(["opencodeModels", "opencodeCommands", "opencodeAgents", "opencodeFindFiles", "opencodeReferences", "scheduleList", "webhookList", "secretsList"]);
window.api = new Proxy({
  agentsList: async () => [], agentsProjects: async () => [{ slug: SLUG, name: "Fixture table" }],
  onAgentFleet: (f: () => void) => subscribe(fleetHints, f),
  onStreamEvent: (f: (ev: { sub: string }) => void) => subscribe(streams, f),
  opencodeMessages: async () => messages,
  getServerVersion: async () => ({ version: "0.0.0", minClient: "0.0.0", opencodeVersion: "0.0.0", capabilities: ["chat-cards-1", "transcript-runs-1"] }),
  revealInFolder: (path: string) => window.__mantaPreload?.revealInFolder ? window.__mantaPreload.revealInFolder(path) : (window as unknown as { testReveal: (p: string) => Promise<void> }).testReveal(path),
}, { get(target, prop) { if (prop in target) return target[prop as keyof typeof target]; if (lists.has(String(prop))) return async () => []; return String(prop).startsWith("on") ? () => () => {} : async () => null; } }) as unknown as typeof window.api;
if (!window.__mantaPreload) window.__mantaPreload = { requestViewerGuard: true, onRequestViewerEscape: (window as unknown as { testNativeBridge: { onEscape: (cb: () => void) => () => void } }).testNativeBridge?.onEscape, downloadRequestFile: (input) => (window as unknown as { testDownload: (i: unknown) => Promise<string> }).testDownload(input) } as typeof window.__mantaPreload;
localStorage.setItem("manta_server", realServer ? location.origin : "https://box.example"); localStorage.setItem("manta_token", realServer ? "ab".repeat(16) : "isolated-fixture-token");
document.documentElement.dataset.theme = "light";
// The recorded wire rows are dated 2027-01; the page's clock is pinned just after them (the renderer's own seam, as the demo uses). A real box answers in real time.
if (!realServer) useStore.setState({ videoRenderNow: 1_800_000_300_000 });
useStore.setState({ jobs: { ses_c1: job({}), ses_c2: job({ id: "job_done", childSessionID: "ses_c2", status: "completed", launchState: "completed", finishedAt: 6, result: "BACKGROUND_RESULT_MARK" }) } } as never);
useStore.getState().setConnectionState({ state: "connected" });
(window as unknown as { requestTest: unknown }).requestTest = { hint: () => fleetHints.forEach((f) => f()), reconnect: () => { useStore.getState().beginRunConnection(); streams.forEach((f) => f({ sub: "resync" })); } };
const read = <T,>(data: T) => ({ data, loading: false, unsupported: false, error: null, refreshError: null, updatedAt: 1, reload: async () => {} });
const now = realServer ? Date.now() : 1_800_000_300_000;
const tasks = {
  asOf: now, ended: [], cap: 10, full: false, summaryRefresh: false,
  running: [{ jobId: "job_fleet", rootJobId: "job_fleet", kind: "task", title: "Building the table", agentSlug: "dev", project: SLUG, projectName: "Fixture table", startedAt: now - 600_000, branch: null, askedBy: { by: "you" }, status: "in-progress", pausedAt: null }],
  projects: [{ slug: SLUG, name: "Fixture table", lastEnded: null, activeWithin7d: true, summary: { state: "ready", text: "A table is being built.", title: "The table is taking shape", short: "A table is being built for the team.", details: [], writtenAt: now - 120_000, phrases: {} } }],
} as unknown as FleetTasks;
const needs = { questions: [], changes: [], changeProjects: {}, count: 1, reviews: [{ jobId: "r_fixture", agentSlug: "dev", project: SLUG, name: "Which column comes first?", finishedAt: now - 60_000, filesChanged: 0, branch: null, resultText: "", reason: "Needs a decision", endedBlocked: true }] } as unknown as NeedsYou;
function Harness() {
  const [chat, setChat] = useState(false);
  return <div className="bg-bg text-text" style={{ height: "100dvh", display: "flex", flexDirection: "column" }}>
    <nav className="request-actions"><button onClick={() => setChat(false)}>Fleet surface</button><button onClick={() => setChat(true)}>Chat surface</button><button onClick={() => document.documentElement.dataset.theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark"}>Theme</button></nav>
    <div style={{ flex: 1, minHeight: 0 }}>{chat ? <ChatPanel sessionId={SID} tmuxSession="proj" windowIndex={1} cwd="/x" isActive />
      : <FleetPage tasks={read(tasks)} needs={read(needs)} onOpenNeeds={() => { throw new Error("not part of this fixture"); }} />}</div>
  </div>;
}
createRoot(document.getElementById("root")!).render(<Harness />);
