// demoPings.ts — the three pings of the round-9 mockup's `#notify` study, for the demo transport (UI build plan P9). `?pings=all` (or a list of kinds, `?pings=decision,failure`) has the "box" send them a moment after the app
// has mounted, as the router would, so the toast region can be seen and checked in a browser. Nothing is sent without the query.

import type { DesktopNotifyPayload } from "../../shared/types.js";

export const DEMO_PINGS: DesktopNotifyPayload[] = [
  { kind: "decision", title: "Envie needs you", body: "Reels from other accounts on a place page: add a Report button or hide them?", sessionId: null, tag: "decision-envie", project: "envie", projectName: "Envie", target: { kind: "decision", key: null } },
  { kind: "artifact", title: "Ready: TestFlight notes", body: "Envie · text to paste", sessionId: null, tag: "artifact-req1", project: "envie", projectName: "Envie", target: { kind: "artifact", id: "art_1" } },
  { kind: "failure", title: "Ronda: a check failed", body: "Follow-up PR fix live check didn’t finish. Nobody has picked it up.", sessionId: null, tag: "failure-job1", project: "ronda", projectName: "Ronda", target: { kind: "failure", itemId: null, number: null, runId: "job1" } },
  { kind: "artifact", title: "Ready: 6 files for Instagram templates", body: "Envie", sessionId: null, tag: "artifact-req2", project: "envie", projectName: "Envie", target: { kind: "artifact", id: "art_2" } },
];

/** The pings the page's address asks for: none, all four, or the kinds it lists (every artifact when "artifact" is listed). */
export function demoPingsAsked(search: string): DesktopNotifyPayload[] {
  const asked = new URLSearchParams(search).get("pings");
  if (!asked) return [];
  if (asked === "all") return DEMO_PINGS;
  const kinds = asked.split(",");
  return DEMO_PINGS.filter((p) => kinds.includes(p.kind));
}

export function demoOnDesktopNotify(cb: (p: DesktopNotifyPayload) => void): () => void {
  const pings = typeof window === "undefined" ? [] : demoPingsAsked(window.location.search);
  if (pings.length === 0) return () => {};
  // oldest first, so the newest ends on top
  const timer = setTimeout(() => [...pings].reverse().forEach(cb), 600);
  return () => clearTimeout(timer);
}
