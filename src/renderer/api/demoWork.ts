// demoWork.ts — the work-modes reads of the demo transport (UI build plan §5 P0, backend spec §6).
//
// The content is the approved round-9 mockup's Envie state (docs/superpowers/specs/work-modes/r9/app.html, "data (Envie, 18 Dec 10:15)"): the same tasks, the same
// two decisions, the same artifacts, so `?demo` and the mockup show the same words. Times are written as an offset from DEMO_T0, the anchor the demo clock is
// pinned to, so a label never ages. Every read answers the box's wire shape (src/shared/workTypes.ts); the writes (`artifactsSeen`, `artifactsDismiss`, `workLooked`)
// change this module's own state and publish the same hints the box does, so a screen refetches in the demo exactly as it does against a box.
//
// It serves the reads in EVERY demo state: nothing calls them unless the work-modes switch is on, so no other baseline moves.

import { DEMO_T0 } from "./demoFixture.js";
import { nowMs } from "../clock.js";
import { statusOf } from "../../server/work/statusRule.mjs";
import { outcomeOf } from "../../shared/pageChanges.mjs";
import { setPageTools } from "../work/pageTools";
import type { PageChangesDoc, PageChangesHint } from "../../shared/pageChanges.mjs";
import type { Api } from "../../shared/api.js";
import type {
  ActivityRow, ArtifactFeedbackSent, FailureAction, ArtifactFeedbackTarget, ArtifactGet, ArtifactPage, ArtifactResearch, ArtifactPageShare, ArtifactRow, ArtifactsAll, ArtifactsAllInput, ArtifactsReady, NextRow, NowRow, SentenceFacts, StatusBlock, WorkActivity, WorkActivityInput,
  WorkCounts, WorkHome, WorkItem, WorkProject, WorkStatusState, ArtifactContextText, ContextBlock, ContextSource, NeedsContext,
} from "../../shared/workTypes.js";
import type { NeedsYou, TaskQuestion } from "../../shared/types.js";
import { WM_RECOVERY, recoveryNowRows, recoveryWaits, settleRecovery } from "./demoRecovery.js";

const MIN = 60_000;
const HOUR = 3_600_000;
/** 10:15 on the mockup's Friday: the demo's "now". */
const NOW = DEMO_T0;
const ago = (minutes: number) => NOW - minutes * MIN;

/**
 * `?wmstate=` shows Home's states of the round-9 mockup (its State select): `load` and `err` leave the reads Home asks for after the sidebar's first (a pending read, a read that fails), `empty`
 * has nothing waiting and nothing ready. Anything else is the live Envie state.
 */
export const WM_STATE = (typeof window !== "undefined" && new URLSearchParams(window.location.search).get("wmstate")) || "";

/**
 * `?wmpstate=` shows the project page's states of the round-9 mockup (its State select), apart from Home's: `load` leaves `work:project` pending, `err` makes it fail, `empty` is a project with nothing
 * running, waiting or finished (Quiet). Anything else is the live Envie state.
 */
export const WM_PROJECT_STATE = (typeof window !== "undefined" && new URLSearchParams(window.location.search).get("wmpstate")) || "";

/**
 * `?wmfailed` adds three failed Envie tasks whose failure still stands (a run that ran out of time, one that lost its login, and a task a conversation handed over that a restart cut off) with the
 * actions the box would offer; Resume, Run again and Drop work on this module's own copy (the failure leaves, the screens refetch), exactly as they do against a box.
 */
export const WM_FAILED = typeof window !== "undefined" && new URLSearchParams(window.location.search).has("wmfailed");

const MODEL = { sonnet: "anthropic/claude-sonnet-5-5", opus: "anthropic/claude-opus-5-5", astra: "openai/gpt-6.2-astra", sol: "openai/gpt-6.2-sol" } as const;

// ---- projects --------------------------------------------------------------------------------------------------------------------------------------------

type ProjectSeed = { slug: string; name: string; running: number; needs: number; sentence: Partial<SentenceFacts>; strip: number[]; failed?: number };

const PLAN_RESET = NOW + 3 * 24 * HOUR;
const MIXED_PROJECTS: ProjectSeed[] = [
  { slug: "envie", name: "Envie", running: 5, needs: 2, strip: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 2, 4, 3, 1, 0, 0, 1, 0, 0, 1, 2, 1],
    sentence: { finishedSinceLook: 4, waits: [{ kind: "plan", provider: "Codex", count: 16, until: PLAN_RESET }], launchable: 1 } },
  { slug: "leasebot", name: "Leasebot", running: 1, needs: 0, strip: [0, 1, 0, 0, 2, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1], sentence: { finishedSinceLook: 1 } },
  { slug: "ronda", name: "Ronda", running: 1, needs: 0, strip: [1, 2, 3, 2, 1, 2, 3, 1, 0, 2, 1, 1, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], sentence: { finishedSinceLook: 21 } },
  { slug: "mantaui", name: "MantaUI", running: 1, needs: 0, strip: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0], sentence: { launchable: 1 } },
  { slug: "cantina", name: "Cantina", running: 0, needs: 0, strip: [1, 1, 2, 1, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], sentence: { launchable: 1 } },
  { slug: "ethernal", name: "Ethernal", running: 0, needs: 0, strip: [0, 0, 2, 1, 0, 1, 2, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], sentence: { launchable: 1 } },
];


/** `?wmstate=live`: a box shaped like the live one (many projects, long titles, a full box with waiting tasks, failures); the Home and Envie screenshots of the polish round are taken on it. */
const LIVE = WM_STATE === "live";
const LIVE_PROJECTS: ProjectSeed[] = [
  { slug: "cantina", name: "Cantina", running: 2, needs: 0, failed: 2, strip: [3, 0, 1, 1, 4, 0, 2, 2, 6, 4, 1, 7, 4, 9, 8, 5, 3, 1, 2, 5, 5, 4, 3, 0],
    sentence: { launchable: 1, waits: [{ kind: "slots", count: 10 }] } },
  { slug: "leasebot", name: "Leasebot", running: 2, needs: 0, strip: [0, 0, 0, 1, 0, 2, 0, 1, 1, 4, 3, 4, 4, 1, 2, 6, 1, 1, 2, 7, 6, 6, 7, 0],
    sentence: { finishedSinceLook: 26, launchable: 0, waits: [{ kind: "slots", count: 11 }] } },
  { slug: "mantaui", name: "MantaUI", running: 1, needs: 0, strip: [0, 1, 1, 2, 5, 7, 0, 3, 3, 10, 11, 8, 15, 13, 8, 6, 1, 4, 4, 9, 5, 6, 3, 0],
    sentence: { waits: [{ kind: "plan", provider: "Codex", count: 1, until: NOW + 2 * 24 * HOUR }, { kind: "slots", count: 18 }] } },
  { slug: "envie", name: "Envie", running: 3, needs: 0, strip: [0, 0, 0, 0, 2, 0, 0, 2, 0, 5, 2, 2, 2, 4, 5, 3, 3, 3, 1, 5, 4, 3, 6, 0],
    sentence: { finishedSinceLook: 1, waits: [{ kind: "slots", count: 10 }] } },
  { slug: "ronda", name: "Ronda", running: 0, needs: 0, strip: [0, 0, 0, 2, 2, 2, 0, 0, 2, 1, 2, 1, 2, 5, 0, 1, 0, 1, 4, 4, 3, 2, 2, 0],
    sentence: { finishedSinceLook: 1, launchable: 0, waits: [{ kind: "slots", count: 8 }] } },
  { slug: "box", name: "Box", running: 0, needs: 0, strip: Array(24).fill(0), sentence: { waits: [{ kind: "other", count: 1, reason: "couldn't prepare the launch: Box has no folder on this box" }] } },
  { slug: "ethernal", name: "Ethernal", running: 0, needs: 0, strip: [0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0], sentence: { finishedSinceLook: 2, launchable: 0 } },
  { slug: "airtranscript", name: "Airtranscript", running: 0, needs: 0, strip: Array(24).fill(0), sentence: {} },
  { slug: "parcel-otc", name: "Parcel OTC", running: 0, needs: 0, strip: Array(24).fill(0), sentence: {} },
];
const PROJECTS: ProjectSeed[] = LIVE ? LIVE_PROJECTS : MIXED_PROJECTS;

// ---- artifacts ---------------------------------------------------------------------------------------------------------------------------------------------

type ArtifactSeed = Omit<ArtifactRow, "projectName" | "ready" | "seenAt" | "dismissedAt" | "action" | "research"> & { seen: boolean; body?: string; availability?: "available" | "expired" | "missing"; pageId?: string; superseded?: boolean; /** A page version: what changed since the previous one. */ changes?: string; /** A research report: the library entry its task saved (the row says "Research · N sources", the Read panel shows the block). */ library?: ArtifactResearch };
const ACTION = { text: "copy", link: "open", file: "download", report: "read", page: "open" } as const;
const ART = (a: Omit<ArtifactSeed, "source">): ArtifactSeed => ({ source: "demo", ...a });

/**
 * `?wmpages=<box address>`: three versions of one page (Envie's onboarding mockup, v3 the newest and unopened), framed from `<address>/artifact-pages/<id>`. The check that drives it
 * (scripts/visual/wm-pages-electron.cjs) serves the three documents at those addresses with the real page route. Not asked for: no page, and no other demo state moves.
 */
export const WM_PAGES = (typeof window !== "undefined" && new URLSearchParams(window.location.search).get("wmpages")) || "";
/**
 * `?wminline=<box address>`: inline HTML in the demo (HTML artifacts step 2). Two snippets at the end of the work-chat conversation (a `widget_show` call each, found by the box's own transcript view, framed from
 * `<address>/widgets/<id>`) and a page on the newest Ronda pulse run (`&wmschedules`), framed from `<address>/artifact-pages/<id>`. The check that drives it (scripts/visual/wm-inline-electron.cjs) serves the
 * documents at those addresses with the real routes. Not asked for: none of it, and no other demo state moves.
 */
export const WM_INLINE = (typeof window !== "undefined" && new URLSearchParams(window.location.search).get("wminline")) || "";
export const DEMO_INLINE_IDS = { chart: "a".repeat(64), tall: "b".repeat(64), funnel: "c".repeat(64), vh: "d".repeat(64), vhChild: "e".repeat(64), churn: "f".repeat(64), grow: "1".repeat(64), wide: "2".repeat(64) } as const;
/** `&wmstress`: the conversation ends with three snippets that stress the height report (viewport-relative content and content that never stops changing) instead of the two ordinary ones. */
export const WM_INLINE_STRESS = typeof window !== "undefined" && new URLSearchParams(window.location.search).has("wmstress");
/** `&wmwide`: the conversation ends with one snippet that asks for a 1000 px card (four metrics side by side). */
export const WM_INLINE_WIDE = typeof window !== "undefined" && new URLSearchParams(window.location.search).has("wmwide");
export const DEMO_PAGE_IDS = { v1: "1".repeat(64), v2: "2".repeat(64), v3: "3".repeat(64) } as const;
const PAGE_SEEDS: ArtifactSeed[] = WM_PAGES
  ? (["v1", "v2", "v3"] as const).map((v, i) => ART({ id: `art_p${i + 1}`, project: "envie", kind: "page", title: "Onboarding checklist: mockup", itemId: "itm_212", number: 212, agent: "product-designer", agentName: "Product designer", model: MODEL.opus,
      createdAt: [ago(26 * 60), ago(2 * 60), ago(25)][i], seen: v !== "v3", superseded: v !== "v3", pageId: DEMO_PAGE_IDS[v], size: 4_000,
      changes: [undefined, "The headline now says what Envie does, and there is a new second step: connect your bank.", "Get paid: the three steps are reordered so the invoice comes first, and the button at the bottom now says “Send my first invoice”. The help link under the steps is gone."][i] }))
  : [];

/**
 * `?wmroutinerows`: two unread routine reports in Ready (Ronda's daily pulse, Envie's weekly disk audit): each row leads with its routine's name and keeps the report's title as the second line.
 * The pulse names the run the Schedules demo (`&wmschedules`) has, so its title and Read open that run's page. Not asked for: no such rows, and no other demo state moves.
 */
const ROUTINE_ROWS = typeof window !== "undefined" && new URLSearchParams(window.location.search).has("wmroutinerows");
const ROUTINE_SEEDS: ArtifactSeed[] = ROUTINE_ROWS
  ? [
      { ...ART({ id: "art_rt1", project: "ronda", kind: "report", title: "Pulse Dec 20: a 3-week-old signup built 2 sites", routineId: "rondapuls", routineName: "Daily Ronda pulse", runId: "pulse53", agent: "dev", agentName: "Dev", model: MODEL.sonnet, createdAt: ago(31), seen: false, body: "1 signup, 32 edits by 2 workspaces." }), source: "routine" },
      { ...ART({ id: "art_rt2", project: "envie", kind: "report", title: "Disk audit: root 95% full, opencode-v2.db +3 GB/week, three folders worth clearing", routineId: "weeklydisk", routineName: "Weekly disk audit: what Manta should garbage-collect", runId: "disk7", agent: "dev", agentName: "Dev", model: MODEL.sonnet, createdAt: ago(48), seen: false, body: "Root is 95% full." }), source: "routine" },
    ]
  : [];

/**
 * `?wmresearch`: a research report on Envie's Artifacts tab (HTML artifacts step 3): markdown with a table, and the research-library entry its task saved (the "Research · 6 sources" marker and the Read panel's block).
 * Not asked for: no such report, and no other demo state moves.
 */
const WM_RESEARCH = typeof window !== "undefined" && new URLSearchParams(window.location.search).has("wmresearch");
const RESEARCH_SEEDS: ArtifactSeed[] = WM_RESEARCH
  ? [ART({ id: "art_res1", project: "envie", kind: "report", title: "Rendering generated HTML safely in Electron", itemId: "itm_214", number: 214, agent: "tech-lead", agentName: "Tech lead", model: MODEL.opus, createdAt: ago(2 * 60), seen: false,
      body: [
        "## The question",
        "",
        "How should Manta show HTML that agents generate, inside the desktop app, without it being a browser?",
        "",
        "## Answer",
        "",
        "Load each page in an **iframe sandboxed with scripts only** (no same-origin), served by the box with a policy that blocks all network. This is what the app's chat widgets already do, and how Claude's and Open WebUI's artifacts isolate generated pages.",
        "",
        "| Option | Isolation | Works on |",
        "| --- | --- | --- |",
        "| `<iframe src>` with `sandbox=\"allow-scripts\"` | Opaque origin, no network | Desktop, web, iOS |",
        "| `<iframe srcdoc>` | Inherits the app's policy | Desktop, web |",
        "| `<webview>` | Separate process | Desktop only |",
        "",
        "Raw HTML in a report stays text: <script>alert(1)</script>",
      ].join("\n"),
      library: {
        state: "ok", id: "rl_demo1", topic: "Rendering generated HTML safely in Electron", scope: "global", status: "fresh", thin: false, ageDays: 2, checkedAt: "2026-12-19", checkedBy: "tech-lead", sourceCount: 6, privateFindings: 1, usedBy: ["Dev", "Reviewer"],
        findings: [
          { claim: "Claude runs each artifact in a sandboxed iframe on its own origin, with a strict CSP.", quote: "We use iFrame sandboxes with full-site process isolation… We also use strict Content Security Policies (CSPs) to enforce limited and controlled network access.", url: "https://newsletter.pragmaticengineer.com/p/how-anthropic-built-artifacts", date: "2024-08-01", publisher: "The Pragmatic Engineer" },
          { claim: "Open WebUI recommends blocking all outbound requests from previews.", quote: "…blocking all fetch/XMLHttpRequest/WebSocket traffic, useful when you do not want a model to be able to exfiltrate session data through a generated preview.", url: "https://docs.openwebui.com/getting-started/advanced-topics/hardening/", date: "2026-06-01", publisher: "Open WebUI docs" },
          { claim: "Electron's guide: limit navigation and new windows for anything showing untrusted content.", quote: "If your app has no need for navigation, you can call event.preventDefault() in a will-navigate handler.", url: "https://www.electronjs.org/docs/latest/tutorial/security", date: "2026-11-02", publisher: "Electron docs" },
          { claim: "Never combine allow-scripts with allow-same-origin.", quote: "with it on, script inside a preview is same-origin with the application and can reach your session.", url: null, date: "2026-06-01", publisher: "Open WebUI docs" },
        ],
      } })]
  : [];
const ARTIFACT_SEEDS: ArtifactSeed[] = [
  ...RESEARCH_SEEDS,
  ...PAGE_SEEDS,
  ...ROUTINE_SEEDS,
  ART({ id: "art_a1", project: "envie", kind: "text", title: "TestFlight “What to test” notes, build 0.9.14", preview: "What changed: Places now show “Closed” after Google's closing time…", itemId: "itm_212", number: 212, agent: "dev", agentName: "Dev", model: MODEL.sonnet, createdAt: ago(17), seen: false,
    body: "What changed:\n• Places now show “Closed” after Google's closing time, even if the website says later.\n• Menus keep words split across lines in PDFs.\n• Slow menu reads say “waiting” instead of “failed”." }),
  ART({ id: "art_a2", project: "envie", kind: "file", title: "Instagram review templates", preview: "6 PNG · 2.4 MB", size: 2_400_000, agent: "product-designer", agentName: "Product designer", model: MODEL.astra, createdAt: ago(23 * 60 + 39), seen: false }),
  ART({ id: "art_a4", project: "envie", kind: "report", title: "Reader timeouts: round 2 findings", itemId: "itm_211", number: 211, agent: "tech-lead", agentName: "Tech lead", model: MODEL.opus, createdAt: ago(15), seen: true,
    body: "The Instagram timeouts were not caused by the early-exit change. About 1 in 10 profile reads stall in the reader before the page body arrives. Round 3: cancel the old body before the browser fallback." }),
  ART({ id: "art_a3", project: "envie", kind: "link", title: "Map top bar: three layout options", url: "https://example.invalid/pages/map-top-bar", expiresAt: ago(-6 * 60), agent: "product-designer", agentName: "Product designer", model: MODEL.astra, createdAt: ago(33 * 60 + 9), seen: true }),
  ART({ id: "art_r1", project: "ronda", kind: "text", title: "Release note for the in-chat actions update", agent: "dev", agentName: "Dev", model: MODEL.sonnet, createdAt: ago(9), seen: false,
    body: "In-chat actions now confirm before they run.\nUndo is available for 10 seconds after each action.\nNothing changes for existing projects." }),
  ART({ id: "art_m2", project: "mantaui", kind: "link", title: "Work modes mockups, round 7", url: "https://example.invalid/pages/work-modes-r7", agent: "product-designer", agentName: "Product designer", model: MODEL.opus, createdAt: ago(63), seen: true }),
  ART({ id: "art_r2", project: "ronda", kind: "link", title: "PR: align the sitemap runbook with the disabled Action", url: "https://example.invalid/pull/1", agent: "reviewer", agentName: "Reviewer", model: MODEL.opus, createdAt: ago(16 * 60 + 55), seen: true }),
  ART({ id: "art_m1", project: "mantaui", kind: "report", title: "Needs you holds only what you must answer: root-cause spec", agent: "tech-lead", agentName: "Tech lead", model: MODEL.opus, createdAt: ago(21 * 60 + 35), seen: true,
    body: "All 75 Needs-you entries were tracker holds; 62 were bookkeeping or task-failure notices that Manta can settle itself. Only 13 were real questions." }),
  ART({ id: "art_m3", project: "mantaui", kind: "file", title: "needs-you-snapshot-20261217.json", size: 48_000, agent: "tech-lead", agentName: "Tech lead", model: MODEL.opus, createdAt: ago(22 * 60 + 1), seen: true }),
  ART({ id: "art_a5", project: "envie", kind: "link", title: "Reel processing status and all-reels section", url: "https://example.invalid/pages/reels", agent: "product-designer", agentName: "Product designer", model: MODEL.astra, createdAt: ago(34 * 60 + 20), seen: true, availability: "expired" }),
];

const nameOf = (slug: string) => PROJECTS.find((p) => p.slug === slug)?.name ?? slug;
const readyState = new Map<string, { seenAt?: number; dismissedAt?: number }>();
const isReady = (a: ArtifactSeed) => !LIVE && WM_STATE !== "empty" && WM_PROJECT_STATE !== "empty" && !a.seen && !readyState.get(a.id)?.seenAt && !readyState.get(a.id)?.dismissedAt && a.project !== "mantaui";

function rowOf(a: ArtifactSeed): ArtifactRow {
  const { seen: _seen, body: _body, availability: _availability, pageId: _pageId, superseded: _superseded, changes: _changes, library, ...rest } = a;
  const st = readyState.get(a.id) ?? {};
  const seenAt = st.seenAt ?? (a.seen ? a.createdAt + MIN : undefined);
  return { ...rest, ...(library?.state === "ok" ? { research: { sourceCount: library.sourceCount } } : {}), projectName: nameOf(a.project), action: ACTION[a.kind], ready: isReady(a), ...(seenAt ? { seenAt } : {}), ...(st.dismissedAt ? { dismissedAt: st.dismissedAt } : {}) };
}
const bySeed = new Map(ARTIFACT_SEEDS.map((a) => [a.id, a]));
const newest = (rows: ArtifactSeed[]) => [...rows].sort((x, y) => y.createdAt - x.createdAt || (x.id < y.id ? 1 : -1));
const count = (rows: ArtifactSeed[], key: (a: ArtifactSeed) => string) => rows.reduce<Record<string, number>>((m, a) => ({ ...m, [key(a)]: (m[key(a)] ?? 0) + 1 }), {});

// ---- the project's tasks -----------------------------------------------------------------------------------------------------------------------------------

const MIXED_NOW_ROWS: NowRow[] = [
  { itemId: "itm_210", number: 210, title: "Send duplicate-merge numbers to PostHog", runs: 1, agent: "dev", agentName: "Dev", model: MODEL.sonnet, startedAt: ago(28), line: "Dev is running the tests", step: "Review", jobId: "job_210", sessionId: "ses_demo_210" },
  { itemId: "itm_202", number: 202, title: "Menu reader stops early on long one-page menus", runs: 1, agent: "dev", agentName: "Dev", model: MODEL.sonnet, startedAt: ago(34), line: "Dev is merging with main", step: "Tech lead sign-off", jobId: "job_202", sessionId: "ses_demo_202" },
  { itemId: "itm_211", number: 211, title: "Reader timeouts", runs: 1, agent: "tech-lead", agentName: "Tech lead", model: MODEL.opus, startedAt: ago(15), line: "Tech lead asked for one more short round", step: "Dev fixes it", jobId: "job_211", sessionId: "ses_demo_211" },
  { itemId: "itm_212", number: 212, title: "Google's earlier closing time wins", runs: 1, agent: "reviewer", agentName: "Reviewer", model: MODEL.opus, startedAt: ago(12), line: "Reviewer is checking the build", step: "Merge", jobId: "job_212", sessionId: "ses_demo_212" },
  { itemId: "itm_99", number: 99, title: "Menu PDF prices printed apart from the dish", runs: 1, agent: "tech-lead", agentName: "Tech lead", model: MODEL.opus, startedAt: ago(2), line: "Tech lead is reviewing the fix", step: "Merge and live check", jobId: "job_99", sessionId: "ses_demo_99" },
];

const MIXED_NEXT_ROWS: NextRow[] = [
  { kind: "queued", queuedFor: "start", itemId: "itm_53", number: 53, title: "Prices after a bullet (“Dish • 18€”) are dropped", agent: "dev", model: MODEL.sonnet },
  { kind: "queued", queuedFor: "start", itemId: "itm_208", number: 208, title: "Test pool crash on main", agent: "dev", model: MODEL.sonnet },
  { kind: "scheduled", title: "Weekly check: short-name menus survive refresh", agent: "dev", model: MODEL.sonnet, at: NOW + 3 * 24 * HOUR - HOUR },
  { kind: "wait", title: "16 tasks resume when the Codex plan resets", agent: "dev", model: MODEL.sol, at: PLAN_RESET, waitKind: "plan", provider: "Codex", count: 16 },
  { kind: "scheduled", title: "Weekly duplicate-merge review", agent: "dev", model: MODEL.sonnet, at: NOW + 7 * 24 * HOUR },
];

/** The live Envie page: three long titles and lines, one run on a model Auto chose, a free-slot wait, the schedules (never an open item: the box stopped sending them). */
const LIVE_NOW_ROWS: NowRow[] = [
  { itemId: "itm_236", number: 236, title: "Location checks: judge “same area” by geocoded distance, not town or street names (suburbs, neighbouring streets)", runs: 1, agent: "dev", agentName: "Dev", model: MODEL.sonnet, auto: true, startedAt: ago(117), line: "Now I have enough context. Let me look at how the location check compares names today and where the geocoder is called", step: null, jobId: "job_236", sessionId: "ses_demo_236" },
  { itemId: "itm_241", number: 241, title: "Build D-76: share opens the restaurant page, filling in…", runs: 1, agent: "dev", agentName: "Dev", model: MODEL.sonnet, startedAt: ago(104), line: "Now the implementation.", step: null, jobId: "job_241", sessionId: "ses_demo_241" },
  { itemId: "itm_235", number: 235, title: "Menu recognition: fix the root causes behind every open menu miss (one combined task)", runs: 1, agent: "dev", agentName: "Dev", model: MODEL.opus, startedAt: ago(52), line: "todo: Pull in #221 option-2 area, then the parser tests, then run the live check on the failing menus", step: "Review", jobId: "job_235", sessionId: "ses_demo_235" },
];
const LIVE_NEXT_ROWS: NextRow[] = [
  { kind: "queued", queuedFor: "start", itemId: "itm_234", number: 234, title: "Triage 3 stale “ready to ship” menu items (#53, #48, #72)…", agent: "dev", model: MODEL.sonnet },
  { kind: "wait", waitKind: "slots", scope: "project", project: "envie", title: "", count: 10 },
  { kind: "scheduled", title: "Envie: short-name menu survives 60-day refresh (#31)", at: NOW + 2 * 24 * HOUR },
  { kind: "scheduled", title: "Envie: weekly duplicate-merge and announced-count review", at: NOW + 6 * 24 * HOUR },
  { kind: "scheduled", title: "Envie reader: timeouts + read time, week 2 (25 Dec)", at: NOW + 6 * 24 * HOUR },
];
const NOW_ROWS = LIVE ? LIVE_NOW_ROWS : MIXED_NOW_ROWS;
const NEXT_ROWS = LIVE ? LIVE_NEXT_ROWS : MIXED_NEXT_ROWS;

const EARLIER_UNSORTED: ActivityRow[] = [
  { at: ago(77), kind: "shipped", itemId: "itm_82", number: 82, title: "Google's first result is accepted when it's the restaurant's own", agent: "dev", agentName: "Dev", model: MODEL.sonnet },
  { at: ago(72), kind: "shipped", itemId: "itm_84", number: 84, title: "Place details parser tested against a real response", agent: "dev", agentName: "Dev", model: MODEL.sonnet },
  { at: ago(69), kind: "shipped", itemId: "itm_148", number: 148, title: "Slow menu reads show “waiting”, not “failed”", agent: "dev", agentName: "Dev", model: MODEL.sonnet },
  { at: ago(67), kind: "shipped", itemId: "itm_205", number: 205, title: "Words split across lines in menu PDFs stay whole", agent: "dev", agentName: "Dev", model: MODEL.sol },
  { at: ago(20), kind: "answered", itemId: "itm_212", number: 212, title: "You decided: Google's earlier closing time wins", text: "Google wins: Closed" },
  { at: ago(34), kind: "request", itemId: "itm_210", number: 210, title: "You asked to send duplicate-merge numbers to PostHog" },
  { at: ago(600), kind: "check", title: "Live check on #126 and #203", agent: "dev", agentName: "Dev", model: MODEL.sonnet },
  { at: ago(520), kind: "check", title: "Live check L7", agent: "dev", agentName: "Dev", model: MODEL.sonnet },
  { at: ago(660), kind: "run-ended", title: "iOS build didn't run", status: "failed", text: "The Mac was offline; it ran at 09:54 and passed" },
];
const EARLIER_ROWS = EARLIER_UNSORTED.sort((a, b) => b.at - a.at);

const FAILED_SEEDS = [
  { n: 214, title: "Export the duplicate-merge numbers as CSV", reason: "time-limit", durationMs: 4 * HOUR, endedAgo: 95, model: MODEL.sonnet, actions: ["run-again", "drop"] as FailureAction[], gone: false },
  { n: 215, title: "Re-check the opening hours of the new places", reason: "OAuth access token has been revoked.", durationMs: 11 * MIN, endedAgo: 40, model: MODEL.sonnet, actions: ["run-again", "drop"] as FailureAction[], gone: false },
  { n: 216, title: "Add the closing-time fix to the menu reader", reason: "the run was cut off — opencode stopped before it finished", durationMs: 2 * HOUR, endedAgo: 25, model: MODEL.sonnet, actions: ["resume", "run-again", "drop"] as FailureAction[], gone: false },
];
const standing = () => (WM_FAILED ? FAILED_SEEDS.filter((f) => !f.gone) : []);
const failedRows = (): ActivityRow[] => standing().map((f) => ({ at: ago(f.endedAgo), kind: "run-ended", itemId: `itm_${f.n}`, number: f.n, title: f.title, agent: "dev", agentName: "Dev", model: f.model, status: "failed", text: f.reason, durationMs: f.durationMs, actions: f.actions }));
const earlierRows = (): ActivityRow[] => [...EARLIER_ROWS, ...failedRows()].sort((a, b) => b.at - a.at);

const ITEMS: Record<number, { title: string; pill: WorkItem["header"]["pill"]; state: string; priority: string; result?: WorkItem["result"]; history: WorkItem["history"]; startedFrom?: boolean }> = {
  210: { title: "Send duplicate-merge numbers to PostHog", pill: "running", state: "active", priority: "normal", startedFrom: true, history: [
    { at: ago(34), kind: "request", text: "can we also log those measurement in posthog" },
    { at: ago(28), kind: "run-started", agent: "dev", agentName: "Dev", model: MODEL.sonnet, text: "Build and tests" },
    { at: ago(32), kind: "run-ended", agent: "product-designer", agentName: "Product designer", model: MODEL.astra, status: "done", text: "Design" },
  ] },
  212: { title: "Google's earlier closing time wins", pill: "running", state: "active", priority: "high", startedFrom: true, history: [
    { at: ago(12), kind: "run-started", agent: "reviewer", agentName: "Reviewer", model: MODEL.opus, text: "Review" },
    { at: ago(41), kind: "run-ended", agent: "dev", agentName: "Dev", model: MODEL.sonnet, status: "done", text: "Build" },
    { at: ago(49), kind: "run-ended", agent: "product-designer", agentName: "Product designer", model: MODEL.astra, status: "done", text: "Design" },
    { at: ago(51), kind: "answered", text: "Google wins: Closed" },
  ] },
  82: { title: "Google's first result is accepted when it's the restaurant's own", pill: "done", state: "done", priority: "normal", result: { status: "done", at: ago(77), text: "Shipped" }, history: [
    { at: ago(77), kind: "shipped" },
    { at: ago(94), kind: "run-ended", agent: "reviewer", agentName: "Reviewer", model: MODEL.opus, status: "done", text: "Review passed" },
    { at: ago(125), kind: "run-ended", agent: "dev", agentName: "Dev", model: MODEL.sonnet, status: "done", text: "Build" },
  ] },
  236: { title: "Location checks: judge “same area” by geocoded distance, not town or street names (suburbs, neighbouring streets)", pill: "running", state: "active", priority: "high", startedFrom: true, history: [
    { at: ago(117), kind: "run-started", agent: "dev", agentName: "Dev", model: MODEL.sonnet, auto: true, text: "Build and tests" },
    { at: ago(122), kind: "run-ended", agent: "tech-lead", agentName: "Tech lead", model: MODEL.opus, status: "done", text: "Wrote the root-cause spec: compare geocoded distance, keep the town name only as a tiebreak when one place has no coordinates" },
    { at: ago(125), kind: "request", text: "the location check says two places are the same area when they only share a town name" },
  ] },
  235: { title: "Menu recognition: fix the root causes behind every open menu miss (one combined task)", pill: "running", state: "active", priority: "normal", history: [
    { at: ago(52), kind: "run-started", agent: "dev", agentName: "Dev", model: MODEL.opus, text: "Build" },
    { at: ago(75), kind: "run-ended", agent: "product-manager", agentName: "Product manager", model: null, status: "done", text: "Spec" },
    { at: ago(90), kind: "run-started", agent: "product-manager", agentName: "Product manager", model: null, text: "Spec" },
  ] },
  53: { title: "Prices after a bullet (“Dish • 18€”) are dropped", pill: "next", state: "open", priority: "urgent", history: [{ at: ago(300), kind: "created" }] },
};

const itemNumber = (ref: string | number): number => Number(String(ref).replace(/^itm_/, "").replace("#", ""));

// ---- decisions' context ------------------------------------------------------------------------------------------------------------------------------------

const sources = (...items: Array<[string, string, number | null]>): ContextSource[] => items.map(([kind, ref, at]) => ({ kind, ref, at }));

const CONTEXTS: Record<string, NeedsContext> = {
  "q:item:itm_13:1": {
    state: "written", stale: false, writtenAt: ago(4),
    text: {
      ledHere: [
        { at: "15–17 Dec", text: "Reels posted by other Instagram accounts started showing on place pages (reel takedown work, #13)." },
        { at: "17 Dec", text: "Sharing step 2 shipped (#168), so outside testers can be invited to shared lists next." },
        { at: "17 Dec 21:46", text: "The tech lead flagged that place pages show content posted by other people, and asked you to choose." },
      ],
      rule: "Apple's App Review guideline 1.2 asks apps with content posted by others to offer a way to report it.",
      options: [
        { label: "Report button now", effect: "Adds a report button before the public launch.", recommended: true },
        { label: "Hide them for now", effect: "Hides other accounts' reels until a report button exists.", recommended: false },
      ],
      ifItWaits: "Nothing breaks, but outside testers can't be invited until you choose.",
    },
    sources: sources(["question", "itm_13", ago(1200)], ["item-events", "itm_13", ago(1100)]),
  },
  "q:item:itm_74:1": {
    state: "written", stale: false, writtenAt: ago(4),
    text: {
      ledHere: [
        { at: "00:29", text: "The audio-vs-naming measurement was built and reviewed." },
      ],
      options: [
        { label: "Turn it on", cost: "A week of real numbers", effect: "It stops itself if more than 1 in 10 disagree.", recommended: true },
        { label: "Not yet", effect: "No numbers until the naming queue ships.", recommended: false },
      ],
      ifItWaits: "Nothing breaks; you just don't get the numbers.",
    },
    sources: sources(["question", "itm_74", ago(600)], ["run-report", "product-manager", ago(500)]),
  },
};

const ARTIFACT_CONTEXTS: Record<string, ContextBlock<ArtifactContextText>> = {
  art_a1: {
    state: "written", stale: false, writtenAt: ago(10), sources: sources(["request", "req_212", ago(60)]),
    text: { what: "The “What to test” notes for TestFlight build 0.9.14.", why: "You asked for notes to paste into TestFlight after #212 shipped.", request: { quote: "write the testflight notes", messageRef: "msg_demo_1" }, whatToDo: "Copy it into TestFlight's “What to test” field." },
  },
  art_a5: {
    state: "fallback", stale: false, writtenAt: null, sources: [], text: { agentOwn: "Reel processing status and all-reels section. The hosted page has expired." },
  },
};

// ---- the hints -----------------------------------------------------------------------------------------------------------------------------------------------

type Hear<T> = Set<(p: T) => void>;
const workHeard: Hear<{ projects: string[]; version: number }> = new Set();
const artifactsHeard: Hear<{ project: string }> = new Set();
const contextHeard: Hear<{ key: string }> = new Set();
let version = 1;
const subscribe = <T,>(set: Hear<T>) => (cb: (p: T) => void) => {
  set.add(cb);
  return () => void set.delete(cb);
};

// ---- the reads -------------------------------------------------------------------------------------------------------------------------------------------------

const statusBlockOf = (p: ProjectSeed): StatusBlock => statusOf({ needs: p.needs, failed: p.failed ?? 0, running: p.running, queued: 0, waiting: p.sentence.waits?.length ?? 0, limits: p.sentence.waits?.some((w) => w.kind === "plan") ? 1 : 0, launchable: p.sentence.launchable ?? 0 });

const readyOf = (slug: string) => ARTIFACT_SEEDS.filter((a) => a.project === slug && isReady(a)).length;
const factsOf = (p: ProjectSeed): SentenceFacts => ({ running: p.running, queued: 0, launchable: p.sentence.launchable ?? 0, finishedSinceLook: 0, needs: p.needs, ready: readyOf(p.slug), failedOpen: p.failed ?? 0, waits: [], ...p.sentence });
const seedOf = (slug: string): ProjectSeed => {
  const p = PROJECTS.find((x) => x.slug === slug);
  if (!p) throw new Error("Project not found");
  return p;
};

const workCounts = async (): Promise<WorkCounts> => ({
  version,
  box: { needs: PROJECTS.reduce((n, p) => n + p.needs, 0), ready: ARTIFACT_SEEDS.filter(isReady).length },
  projects: Object.fromEntries(PROJECTS.map((p) => [p.slug, { status: statusBlockOf(p).state as WorkStatusState, needs: p.needs, ready: readyOf(p.slug), running: p.running }])),
});

if (WM_STATE === "empty") for (const p of PROJECTS) p.needs = 0;

// the sidebar reads Home's projects first (its effect runs before Home's); the Loading and Error states are about the reads after it
let homeReads = 0;
const homeState = async (): Promise<void> => {
  if (WM_STATE !== "load" && WM_STATE !== "err") return;
  if (++homeReads <= 1) return;
  if (WM_STATE === "load") await new Promise<never>(() => {});
  throw new Error("Couldn't load your projects. Try again");
};

const workHome = async (): Promise<WorkHome> => (await homeState(), {
  version,
  box: { needs: PROJECTS.reduce((n, p) => n + p.needs, 0), ready: ARTIFACT_SEEDS.filter(isReady).length, facts: {
    running: PROJECTS.reduce((n, p) => n + p.running, 0), queued: 0, finishedSinceLook: LIVE ? PROJECTS.reduce((n, p) => n + (p.sentence.finishedSinceLook ?? 0), 0) : 55, needs: PROJECTS.reduce((n, p) => n + p.needs, 0), ready: ARTIFACT_SEEDS.filter(isReady).length,
    failedOpen: PROJECTS.reduce((n, p) => n + (p.failed ?? 0), 0), waits: [] } },
  projects: PROJECTS.map((p) => ({ slug: p.slug, name: p.name, status: statusBlockOf(p).state as WorkStatusState, facts: factsOf(p), strip: p.strip })),
});

const workProject = async ({ project }: { project: string }): Promise<WorkProject> => {
  if (WM_PROJECT_STATE === "load") await new Promise<never>(() => {});
  if (WM_PROJECT_STATE === "err") throw new Error("Couldn't load this project. Try again");
  const p = seedOf(project);
  const envie = p.slug === "envie" && WM_PROJECT_STATE !== "empty";
  if (WM_PROJECT_STATE === "empty") return { project: p.slug, version, status: statusOf({ needs: 0, failed: 0, running: 0, queued: 0, waiting: 0, limits: 0, launchable: 0 }), facts: { running: 0, queued: 0, finishedSinceLook: 0, needs: 0, ready: 0, failedOpen: 0, waits: [] }, lastLookedAt: null, earlier: null, now: [], next: [] };
  const shipped = EARLIER_ROWS.filter((r) => r.kind === "shipped");
  return {
    project: p.slug, version, status: statusBlockOf(p), facts: factsOf(p), lastLookedAt: envie ? ago(755) : null,
    earlier: envie ? { since: ago(755), counts: { shipped: 4, checks: 2, decisions: 2, failed: 1, failedThenPassed: 1 },
      names: { kind: "shipped", items: shipped.map((r) => ({ itemId: r.itemId!, number: r.number!, title: r.title })), more: 0 }, total: earlierRows().length } : null,
    now: envie ? [...NOW_ROWS, ...recoveryNowRows()] : [], next: envie ? NEXT_ROWS : [],
  };
};

const workActivity = async (input: WorkActivityInput): Promise<WorkActivity> => {
  seedOf(input.project);
  if (input.project !== "envie") return { rows: [], nextCursor: null };
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
  const edge = input.cursor ? Number(input.cursor.split(":")[0]) : Infinity;
  const rows = earlierRows().filter((r) => r.at < edge && (input.after == null || r.at >= input.after) && (input.before == null || r.at < input.before));
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return { rows: page, nextCursor: rows.length > limit && last ? `${last.at}:${page.length}` : null };
};

const workItem = async ({ item, project }: { item: string | number; project?: string }): Promise<WorkItem> => {
  const n = itemNumber(item);
  const known = ITEMS[n];
  const nowRow = NOW_ROWS.find((r) => r.number === n) ?? null;
  const failed = standing().find((f) => f.n === n);
  if (failed) {
    return {
      item: { id: `itm_${n}`, number: n, title: failed.title, state: "active", priority: "normal" }, header: { pill: "next" }, now: null, result: null,
      failure: { actions: failed.actions, endReason: failed.reason, durationMs: failed.durationMs, at: ago(failed.endedAgo), model: failed.model },
      history: [{ at: ago(failed.endedAgo), kind: "run-ended", agent: "dev", agentName: "Dev", model: failed.model, status: "failed", text: failed.reason, durationMs: failed.durationMs }, { at: ago(failed.endedAgo + Math.round(failed.durationMs / MIN)), kind: "run-started", agent: "dev", agentName: "Dev", model: failed.model, text: "Build" }],
      artifacts: [], runs: [{ jobId: `job_${n}`, sessionId: `ses_demo_${n}`, status: "failed", live: false }],
    };
  }
  const title = known?.title ?? nowRow?.title ?? NEXT_ROWS.find((r) => r.number === n)?.title ?? EARLIER_ROWS.find((r) => r.number === n)?.title;
  if (!title || (project && project !== "envie")) throw new Error("Task not found");
  return {
    item: { id: `itm_${n}`, number: n, title, state: known?.state ?? "active", priority: known?.priority ?? "normal" },
    header: { pill: known?.pill ?? "running", ...(known?.startedFrom ? { startedFrom: { requestId: `req_${n}`, sessionId: "ses_demo_envie", messageId: "msg_demo_1" } } : {}) },
    now: nowRow, result: known?.result ?? null, history: known?.history ?? [], artifacts: n === 212 ? [rowOf(bySeed.get("art_a1")!)] : [],
    runs: nowRow ? [{ jobId: nowRow.jobId!, sessionId: nowRow.sessionId, status: "running", live: true }] : [],
  };
};

/** Resume, Run again and Drop in the demo: the failure leaves (the box's rule: a newer run exists, or the item is closed), and every screen refetches. */
const leave = (item: string | number, what: string) => {
  const f = FAILED_SEEDS.find((x) => x.n === itemNumber(item) && !x.gone);
  if (!f || !WM_FAILED) throw new Error(`Task ${what}`);
  f.gone = true;
  version += 1;
  for (const cb of workHeard) cb({ projects: ["envie"], version });
  return { ok: true as const };
};
const workRunAgain = async ({ item }: { item: string | number; project?: string }) => leave(item, "isn’t failed any more");
const workResume = async ({ item }: { item: string | number; project?: string }) => leave(item, "isn’t failed any more");
const workDrop = async ({ item }: { item: string | number; project?: string }) => leave(item, "isn’t failed any more");

const workLooked = async ({ project, at }: { project: string; at: number }) => {
  seedOf(project);
  version += 1;
  for (const cb of workHeard) cb({ projects: [project], version });
  return { lastLookedAt: at };
};

const needsContext = async ({ key }: { key: string }): Promise<NeedsContext> => {
  const c = CONTEXTS[key];
  // a key the box has no row for reads as "not written yet": the caller shows the agent's own words at once
  return c ?? { state: "pending", text: null, sources: [], writtenAt: null, stale: false };
};

const artifactsReady = async (input?: { project?: string }): Promise<ArtifactsReady> => {
  const all = ARTIFACT_SEEDS.filter((a) => !a.superseded).filter(isReady);
  const rows = newest(all.filter((a) => !input?.project || a.project === input.project)).map(rowOf);
  return { rows, counts: { byProject: count(all, (a) => a.project), total: all.length } };
};

const artifactsAll = async (input?: ArtifactsAllInput): Promise<ArtifactsAll> => {
  const projects = input?.projects?.length ? new Set(input.projects) : null;
  const kinds = input?.kinds?.length ? new Set<string>(input.kinds) : null;
  const limit = Math.min(Math.max(input?.limit ?? 50, 1), 100);
  const sorted = newest(ARTIFACT_SEEDS.filter((a) => !a.superseded));
  const edge = input?.before ? Number(input.before.split(":")[0]) : Infinity;
  const rows = sorted.filter((a) => (!projects || projects.has(a.project)) && (!kinds || kinds.has(a.kind)) && a.createdAt < edge);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    rows: page.map(rowOf), nextCursor: rows.length > limit && last ? `${last.createdAt}:${last.id}` : null,
    counts: { byProject: count(sorted.filter((a) => !kinds || kinds.has(a.kind)), (a) => a.project), byKind: count(sorted.filter((a) => !projects || projects.has(a.project)), (a) => a.kind) },
  };
};

/** A page's address and its versions (every seed with the same title, oldest first = v1). */
function pageOf(a: ArtifactSeed): ArtifactPage {
  const line = ARTIFACT_SEEDS.filter((x) => x.kind === "page" && x.title === a.title).sort((x, y) => x.createdAt - y.createdAt);
  const versions = line.map((x, i) => ({ id: x.id, version: i + 1, createdAt: x.createdAt, ...(x.changes ? { changes: x.changes } : {}) })).reverse();
  return { url: `${WM_PAGES}/artifact-pages/${a.pageId}`, lineage: `demo-${a.title.replace(/\W+/g, "-").toLowerCase()}`, version: versions.find((v) => v.id === a.id)?.version ?? 1, latestId: versions[0].id, versions, ...(a.changes ? { changes: a.changes } : {}), feedback: [{ id: "headline", ask: "Does this say what Envie does?" }, { id: "steps", ask: "Are these the right steps?" }] };
}
/** What the demo does with a page's Share and feedback: nothing leaves the page; the answers are the box's shapes. */
const demoPageWrites: Pick<Api, "artifactsSharePage" | "artifactsFeedbackTarget" | "artifactsSendFeedback"> = {
  artifactsSharePage: async ({ id }): Promise<ArtifactPageShare> => {
    if (bySeed.get(id)?.kind !== "page") throw new Error("This artifact is not a page");
    return { ok: true, url: "https://demo.example/pages/share-0123456789abcdef", expiresAt: nowMs() + 7 * 24 * HOUR };
  },
  artifactsFeedbackTarget: async ({ id }): Promise<ArtifactFeedbackTarget> => {
    if (bySeed.get(id)?.kind !== "page") throw new Error("Only a page takes feedback.");
    return { to: "task", running: false, agent: "product-designer", agentName: "Product designer", number: 212, project: "envie" };
  },
  artifactsSendFeedback: async ({ id, text }): Promise<ArtifactFeedbackSent> => {
    if (bySeed.get(id)?.kind !== "page" || !text.trim()) throw new Error("Write something to send.");
    return { ok: true, delivery: "continue", agent: "product-designer", agentName: "Product designer", number: 212 };
  },
};

// ---- the notes and changes kept on a page (the box's `artifacts:page-changes*`, in memory) ------------------------------------------------------------------------
/** `?wmtools`: the editing tools are on in the demo. */
if (typeof window !== "undefined" && new URLSearchParams(window.location.search).has("wmtools")) setPageTools(true);
const changesHeard: Hear<PageChangesHint> = new Set();
const changeDocs = new Map<string, PageChangesDoc & { sentN: number }>();
function changesOf(id: string) {
  const a = bySeed.get(id);
  if (a?.kind !== "page") throw new Error("This artifact is not a page");
  const page = pageOf(a);
  const doc = changeDocs.get(page.lineage) ?? { v: 1 as const, lineage: page.lineage, rev: 0, changes: [], sentLine: null, sentN: 0 };
  changeDocs.set(page.lineage, doc);
  return { doc, page };
}
const changesAnswer = ({ sentN: _sentN, ...doc }: PageChangesDoc & { sentN: number }): PageChangesDoc => structuredClone(doc);
/** The revision moves, and the hint goes out, only when a write changed something. */
function changed(doc: PageChangesDoc) {
  doc.changes.sort((a, b) => a.n - b.n);
  doc.rev += 1;
  for (const cb of changesHeard) cb({ lineage: doc.lineage, rev: doc.rev });
}
const demoPageChanges: Pick<Api, "artifactsPageChanges" | "artifactsPageChangesWrite" | "artifactsPageChangesSent" | "artifactsPageChangesChecked" | "onPageChanges"> = {
  artifactsPageChanges: async ({ id }) => changesAnswer(changesOf(id).doc),
  artifactsPageChangesWrite: async ({ id, set, remove }) => {
    const { doc } = changesOf(id);
    const refused: { id: string; why: "sent" | "full" }[] = [];
    const before = JSON.stringify(doc.changes);
    doc.changes = doc.changes.filter((c) => !remove.includes(c.id));
    for (const c of set) {
      const i = doc.changes.findIndex((x) => x.id === c.id);
      const had = doc.changes[i];
      const draft = { ...c, state: "draft" as const, sent: null, outcome: null, rev: doc.rev + 1 };
      if (had?.state === "sent") refused.push({ id: c.id, why: "sent" });
      else if (had) {
        if (JSON.stringify({ ...had, rev: 0 }) !== JSON.stringify({ ...draft, n: had.n, rev: 0 })) doc.changes[i] = { ...draft, n: had.n };
      } else if (doc.changes.filter((x) => x.state === "draft").length >= 100) refused.push({ id: c.id, why: "full" });
      else {
        const free = c.n > doc.sentN && !doc.changes.some((x) => x.n === c.n);
        doc.changes.push({ ...draft, n: free ? c.n : Math.max(doc.sentN, ...doc.changes.map((x) => x.n)) + 1 });
      }
    }
    if (JSON.stringify(doc.changes) !== before) changed(doc);
    return { ...changesAnswer(doc), refused };
  },
  artifactsPageChangesSent: async ({ id, sent, line }) => {
    const { doc, page } = changesOf(id);
    let moved = false;
    for (const c of doc.changes) {
      if (c.state !== "draft" || !sent.some((s) => s.id === c.id && s.rev === c.rev)) continue;
      Object.assign(c, { state: "sent", sent: { on: page.latestId, version: page.versions[0].version, at: nowMs() }, rev: doc.rev + 1 });
      doc.sentN = Math.max(doc.sentN, c.n);
      moved = true;
    }
    if (line && (doc.sentLine?.text !== line || doc.sentLine.version !== page.versions[0].version)) {
      doc.sentLine = { text: line, version: page.versions[0].version };
      moved = true;
    }
    if (moved) changed(doc);
    return changesAnswer(doc);
  },
  artifactsPageChangesChecked: async ({ id, results }) => {
    const { doc, page } = changesOf(id);
    const numberOf = (v: string) => page.versions.find((x) => x.id === v)?.version ?? 0;
    let moved = false;
    for (const found of results) {
      const c = doc.changes.find((x) => x.id === found.id);
      if (!c?.sent || page.version <= numberOf(c.sent.on) || (c.outcome && page.version <= c.outcome.version)) continue;
      c.outcome = { on: id, version: page.version, at: nowMs(), ...outcomeOf(c, found) };
      c.rev = doc.rev + 1;
      moved = true;
    }
    if (moved) changed(doc);
    return changesAnswer(doc);
  },
  onPageChanges: subscribe(changesHeard),
};

const artifactsGet = async ({ id, markSeen }: { id: string; markSeen?: boolean }): Promise<ArtifactGet> => {
  const a = bySeed.get(id);
  if (!a) throw new Error("Artifact not found");
  if (markSeen) readyState.set(id, { seenAt: nowMs(), ...readyState.get(id) });
  return {
    ...(a.kind === "page" ? { page: pageOf(a) } : {}),
    ...(a.library ? { research: a.library } : {}),
    row: rowOf(a), body: a.body ?? null, availability: a.availability ?? "available", context: ARTIFACT_CONTEXTS[id] ?? null,
    ...(a.kind === "file" ? (() => { const name = a.title.replace(/[^\w.-]+/g, "-").toLowerCase() + ".zip"; return { file: { sessionId: "ses_demo_envie", name, mime: "application/zip", path: `/home/demo/.manta-outbox/ses_demo_envie/${name}` } }; })() : {}),
  };
};

const write = (id: string, patch: { seenAt?: number; dismissedAt?: number }) => {
  const a = bySeed.get(id);
  if (!a) throw new Error("Artifact not found");
  const had = readyState.get(id) ?? {};
  // idempotent, like the box: the first time wins
  readyState.set(id, { ...patch, ...had });
  for (const cb of artifactsHeard) cb({ project: a.project });
  return { ok: true, row: rowOf(a) };
};

export const demoWorkApi: Pick<Api, "workCounts" | "workHome" | "workProject" | "workActivity" | "workItem" | "workRunAgain" | "workResume" | "workDrop" | "workLooked" | "needsContext" | "artifactsReady" | "artifactsAll" | "artifactsGet" | "artifactsSeen" | "artifactsDismiss" | "artifactsSharePage" | "artifactsFeedbackTarget" | "artifactsSendFeedback" | "artifactsPageChanges" | "artifactsPageChangesWrite" | "artifactsPageChangesSent" | "artifactsPageChangesChecked" | "onPageChanges" | "onWorkChanged" | "onArtifactsChanged" | "onNeedsContext"> = {
  workCounts, workHome, workProject, workActivity, workItem, workRunAgain, workResume, workDrop, workLooked, needsContext, artifactsReady, artifactsAll, artifactsGet,
  artifactsSeen: async ({ id }) => write(id, { seenAt: nowMs() }),
  artifactsDismiss: async ({ id }) => write(id, { dismissedAt: nowMs() }),
  ...demoPageWrites,
  ...demoPageChanges,
  onWorkChanged: subscribe(workHeard), onArtifactsChanged: subscribe(artifactsHeard), onNeedsContext: subscribe(contextHeard),
};


// ---- Needs you, in the mockup's Envie state (`?demo`): the two decisions of r9 `#needs`, asked by the tech lead and the product manager. ----------------------------------

/** `contextKey`: the key the demo's `needs:context` answers (`CONTEXTS`), so the question opens the mockup's Context panel. */
const question = (id: string, agentSlug: string, agentName: string, text: string, options: Array<[string, string]>, askedMinutesAgo: number, contextKey: string): TaskQuestion => ({
  contextKey, id, rootJobId: "", jobId: "", parentSessionID: "ses_demo_envie", agentSlug, agentName, project: "envie", taskName: "",
  questions: [{ question: text, options: options.map(([label, description]) => ({ label, description })), multiple: false }],
  state: "open", askedAt: ago(askedMinutesAgo), answeredAt: null, answer: null, delivery: null, delivering: null, error: null,
});

const wmNeeds = (): NeedsYou => ({
  questions: [
    question("sq_demo000000000013", "tech-lead", "tech lead", "Reels from other accounts show on a place page. What should happen before outside testers join?", [
      ["Add a “Report reel” button (Recommended)", "Dev builds it next, about a day. Outside testers can join once it ships."],
      ["Hide other accounts' reels", "About an hour. Place pages show only Envie's own reels until a report button exists."],
    ], 2 * 24 * 60, "q:item:itm_13:1"),
    question("sq_demo000000000074", "product-manager", "product manager", "Turn on the audio-vs-naming measurement in production?", [
      ["Turn it on (Recommended)", "Goes live with the next deploy. Switches itself off after 30 minutes if more than 1 in 10 reels disagree."],
      ["Not yet", "Stays built but off. Manta asks again after the naming queue ships."],
    ], 9 * 60 + 46, "q:item:itm_74:1"),
  ],
  changes: [], reviews: [], count: 2,
});

/** The Needs-you read and its two writes for the work-modes Home in the demo: answering or dismissing resolves, as the box does, and the next read no longer lists the question. */
const settled = new Set<string>();
export const demoWmNeedsApi: Pick<Api, "agentsNeedsYou" | "agentsQuestionAnswer" | "agentsQuestionDismiss"> & Partial<Pick<Api, "agentsItemWaitAnswer" | "agentsItemWaitDismiss">> = {
  ...(WM_RECOVERY ? { agentsItemWaitAnswer: settleRecovery, agentsItemWaitDismiss: settleRecovery } : {}),
  agentsNeedsYou: async () => {
    const all = wmNeeds();
    const questions = LIVE || WM_STATE === "empty" || WM_PROJECT_STATE === "empty" ? [] : all.questions.filter((q) => !settled.has(q.id));
    if (WM_RECOVERY) return { ...all, questions: [], itemWaits: recoveryWaits(), count: recoveryWaits().length };
    return { ...all, questions, count: questions.length };
  },
  agentsQuestionAnswer: async ({ id }) => {
    settled.add(id);
    version += 1;
    return { ...wmNeeds().questions.find((q) => q.id === id)!, state: "answered" };
  },
  agentsQuestionDismiss: async ({ id }) => {
    settled.add(id);
    version += 1;
    return { ...wmNeeds().questions.find((q) => q.id === id)!, state: "dismissed" };
  },
};
