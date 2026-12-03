// Isolated browser harness. This entry is never imported/bundled by the app.
import { useState } from "react";
import { createRoot } from "react-dom/client";
import "../../src/renderer/index.css";
import { useStore } from "../../src/renderer/store";
import { FleetPage } from "../../src/renderer/agents/FleetPage";
import { OPEN_TRACKING, RequestAnnotation, RequestChatStatus, RequestsChatBoundary } from "../../src/renderer/requests/RequestsChat";
import type { OpencodeMessage } from "../../src/shared/types";
const fleetHints = new Set<() => void>(), streams = new Set<(ev: { sub: string }) => void>();
const realServer = new URLSearchParams(location.search).has("real");
const subscribe = <T,>(set: Set<T>, f: T) => { set.add(f); return () => set.delete(f); };
window.api = new Proxy({
  agentsList: async () => [], agentsProjects: async () => [{ slug: realServer ? "fixture-0123456789" : "fixture", name: "Fixture table" }],
  onAgentFleet: (f: () => void) => subscribe(fleetHints, f),
  onStreamEvent: (f: (ev: { sub: string }) => void) => subscribe(streams, f),
  revealInFolder: (path: string) => window.__mantaPreload?.revealInFolder ? window.__mantaPreload.revealInFolder(path) : (window as unknown as { testReveal: (p: string) => Promise<void> }).testReveal(path),
}, { get(target, prop) { if (prop in target) return target[prop as keyof typeof target]; return String(prop).startsWith("on") ? () => () => {} : async () => null; } }) as unknown as typeof window.api;
if (!window.__mantaPreload) window.__mantaPreload = { requestViewerGuard: true, onRequestViewerEscape: (window as unknown as { testNativeBridge: { onEscape: (cb: () => void) => () => void } }).testNativeBridge?.onEscape, downloadRequestFile: (input) => (window as unknown as { testDownload: (i: unknown) => Promise<string> }).testDownload(input) } as typeof window.__mantaPreload;
localStorage.setItem("manta_server", realServer ? location.origin : "https://box.example"); localStorage.setItem("manta_token", realServer ? "ab".repeat(16) : "isolated-fixture-token");
document.documentElement.dataset.theme = "light";
useStore.getState().setConnectionState({ state: "connected" });
(window as unknown as { requestTest: unknown }).requestTest = { hint: () => fleetHints.forEach((f) => f()), reconnect: () => { useStore.getState().beginRunConnection(); streams.forEach((f) => f({ sub: "resync" })); } };
const read = <T,>(data: T) => ({ data, loading: false, unsupported: false, error: null, refreshError: null, updatedAt: 1, reload: async () => {} });
const messages = ["msg_ask", "msg_csv"].map((id) => ({ info: { id, role: "user" }, parts: [] } as unknown as OpencodeMessage));
function Harness() {
  const [chat, setChat] = useState(false);
  return <div className="bg-bg text-text" style={{ height: "100dvh", display: "flex", flexDirection: "column" }}>
    <nav className="request-actions"><button onClick={() => setChat(false)}>Fleet surface</button><button onClick={() => setChat(true)}>Chat surface</button><button onClick={() => document.documentElement.dataset.theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark"}>Theme</button></nav>
    <div style={{ flex: 1, minHeight: 0 }}>{chat ? <RequestsChatBoundary active eligible sessionId="ses_chat"><div className="request-list" style={{ padding: 20, height: "100%", overflow: "auto" }}>
      <button onClick={() => window.dispatchEvent(new CustomEvent(OPEN_TRACKING, { detail: { sessionId: "ses_chat" } }))}>Track requests</button>
      <RequestChatStatus sessionId="ses_chat" messages={messages} active />
      <p>Original unrelated conversation stays visible</p>
      {messages.map((m) => <div key={m.info.id}><p>You · {m.info.id}</p><RequestAnnotation message={m} sessionId="ses_chat" /></div>)}
    </div></RequestsChatBoundary> : <FleetPage tasks={read({ asOf: 1, running: [], ended: [], cap: 10, full: false })} needs={read({ questions: [], changes: [], reviews: [], count: 0 })} onOpenNeeds={() => { throw new Error("not part of this fixture"); }} />}</div>
  </div>;
}
createRoot(document.getElementById("root")!).render(<Harness />);
