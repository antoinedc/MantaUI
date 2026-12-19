// Fixtures for the Home and sidebar tests: the wire shapes of the reads they draw, in the numbers of the round-9 mockup's Envie state. Test support only.

import type { NeedsYou, NeedsYouItemWait, TaskQuestion } from "../../shared/types";
import type { ArtifactRow, WorkCounts, WorkHome } from "../../shared/workTypes";

export const NOW = 1_800_000_000_000;
export const HOUR = 3_600_000;

export const facts = (over: Partial<WorkHome["box"]["facts"]> = {}): WorkHome["box"]["facts"] => ({ running: 0, queued: 0, finishedSinceLook: 0, needs: 0, ready: 0, failedOpen: 0, waits: [], nextUp: null, ...over });

export const STRIP = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 2, 4, 3, 1, 0, 0, 1, 0, 0, 1, 2, 1];

export function homeData(over: Partial<WorkHome> = {}): WorkHome {
  return {
    version: 1,
    box: { needs: 2, ready: 2, facts: facts({ running: 8, finishedSinceLook: 55, needs: 2, ready: 2 }) },
    projects: [
      { slug: "envie", name: "Envie", status: "needs-you", facts: facts({ running: 5, needs: 2, ready: 2 }), strip: STRIP },
      { slug: "leasebot", name: "Leasebot", status: "on-track", facts: facts({ running: 1, finishedSinceLook: 1 }), strip: STRIP.map(() => 1) },
      { slug: "cantina", name: "Cantina", status: "quiet", facts: facts({ nextUp: { itemId: "itm_88", number: 88, title: "The pilot database volume is 99% full" } }), strip: STRIP.map(() => 0) },
    ],
    ...over,
  };
}

export function countsData(over: Partial<WorkCounts> = {}): WorkCounts {
  return {
    version: 1,
    box: { needs: 2, ready: 2 },
    projects: {
      envie: { status: "needs-you", needs: 2, ready: 2, running: 5 },
      leasebot: { status: "on-track", needs: 0, ready: 0, running: 1 },
      cantina: { status: "quiet", needs: 0, ready: 0, running: 0 },
    },
    ...over,
  };
}

export const wait = (over: Partial<NeedsYouItemWait> = {}): NeedsYouItemWait => ({
  itemId: "itm_13", number: 13, project: "envie", title: "Reel takedown work", reason: "user-visible", text: "", since: NOW - 2 * 24 * HOUR,
  waitId: "itm_13", holdSeq: 41, question: "Reels from other accounts show on a place page. What should happen before outside testers join?",
  options: ["Add a “Report reel” button", "Hide other accounts' reels"], recommended: "Add a “Report reel” button", next: { kind: "resume", agentName: "Dev", how: "launch" }, refreshes: 0, ...over,
});

export const question = (over: Partial<TaskQuestion> = {}): TaskQuestion => ({
  id: "sq_1", rootJobId: "", jobId: "", parentSessionID: "ses_1", agentSlug: "tech-lead", agentName: "tech lead", project: "envie", taskName: "",
  questions: [{ question: "Turn on the measurement?", options: [{ label: "Turn it on (Recommended)", description: "Goes live with the next deploy." }, { label: "Not yet", description: "Stays built but off." }], multiple: false }],
  state: "open", askedAt: NOW - 2 * 24 * HOUR, answeredAt: null, answer: null, delivery: null, delivering: null, error: null, ...over,
});

export const needsData = (over: Partial<NeedsYou> = {}): NeedsYou => ({ itemWaits: [], questions: [], chatQuestions: [], changes: [], reviews: [], count: 0, ...over });

export const art = (over: Partial<ArtifactRow> = {}): ArtifactRow => ({
  id: "art_1", project: "envie", projectName: "Envie", kind: "text", source: "deliver", title: "TestFlight “What to test” notes", preview: "What changed: …", action: "copy",
  agent: "dev", agentName: "Dev", model: "anthropic/claude-sonnet-5-5", createdAt: Date.now() - 1000, ready: true, ...over,
});
