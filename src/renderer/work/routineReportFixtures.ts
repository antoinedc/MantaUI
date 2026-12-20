// A real-shaped routine report for the report page's tests, demo and screenshots: Ronda's "Daily ronda pulse", run #53 of Dec 20 (the mockup's own worked example, adapted from the real report, with the
// older runs shortened and run #49's failure invented). Test and demo support only: the pages and the tests build their runs from it.

import type { Routine, RoutineRun, ReportItem } from "../../shared/routines";
import { routine, run } from "./schedulesFixtures";

export const PULSE_BODY = `**Window:** Dec 19 08:13 → Dec 20 08:03 UTC · prod, PostHog and the mailbox all readable

## Numbers

| | Count | Note |
|---|---|---|
| Signups | 2 | both ChatGPT, both connected |
| New projects | 3 | all "new site" starters, ready in ≤ 30 s |
| Active workspaces | 8 | 88 calls, 3 refusals |
| Edits | 8 | 0 failed |
| PRs opened | 1 | first PR of a 3-week-old signup |

## Users who did something

- **Returning, ChatGPT (3a0474ce):** signed up Nov 28 and never used ronda; came back, started two new sites from chat, made 8 edits, opened its first PR 9 hours later. Then answered the in-chat "Was this change what you wanted?" with **No** (no comment). First negative in-chat answer from a real user.
- **New, ChatGPT (4c0e2617):** no usable repo, started a new site from the card, preview ready in 30 s, left a minute later without an edit.
- **New, ChatGPT (2b743969):** connected, nothing else.
- **Your 4 interview invites (Dec 19):** two used the assistant afterwards; one only reopened preview links; one silent.

## Problems

- **New: a build check knocks out the preview on our own starter site.** 3 of the 4 build checks the assistant ran were followed by a dev-server restart; after the last one the preview came back near-empty until the restart. Likely cause: the build and the running dev server write to the same output folder.
- **New (minor): "session not found" for a session that is still starting.** Opening by id only accepts sessions that are ready or asleep. Second case in 7 days.
- **New (analytics): partial feedback answers are not counted**, so the "No" above shows as "no feedback".
- Still open: 3-project cap with no upgrade path (8 refusals in 7 days, still 0 upgrade-page views).
- **Resolved:** ChatGPT connect not finishing. 5 of 5 new connections since the Dec 16 fix completed.

**Funnel**, matured 14-day ChatGPT cohort: \`82 → 76 → 23 → 18 → 10\` (was 77 → 72 → 22 → 17 → 9).

## Needs you

1. Build check vs preview: hand to @tech-lead for a root fix? It hits our own starter template, so it affects every "new site" user.
2. Small fixes for @dev, if you agree: opening a still-starting session should answer "still starting"; count partial feedback answers.
3. ChatGPT plugin 1.5.2 is live on the server, but the submission notes say it is prepared and not yet uploaded.
4. The user who answered "No": no email now. If it stays quiet I'll send a short note from Dec 22 asking what went wrong; tell me if you'd rather not.`;

/** What a longer report adds: more sections and a second table, to see the page scroll under its composer. */
export const PULSE_LONG_EXTRA = `

## Replies and follow-ups

- **Replies:** none (outreach or interview invites).
- **Follow-ups:** none sent, nobody eligible. Tailored era: 25 sent, 13 returned, 0 replies (template era: 25 sent, 1 returned).

## Slow wakes

4 of 14 preview wakes took 64–102 s instead of under 30 s: the project image was rebuilt before the restore. All succeeded. Likely the new base image from Dec 19; I flag it again only if it repeats.

| Workspace | Wakes | Slowest |
|---|---|---|
| 50d4a4b1 | 3 | 102 s |
| b1762f0c | 1 | 64 s |
| others | 10 | 21 s |

## Deploys

- 14 deploys since yesterday; live = main, API restarted Dec 20 03:36 UTC.
- 0 server errors, 0 failed restores or saves, alerts quiet.
- Plugin listings ChatGPT 1.5.1 and Claude 2.1.1 published.
- The "no repositories" answer now names the GitHub account.
- Sandbox hours are checked before waking.

## Earlier this week, for context

- **Dec 18:** 1 signup, 32 edits by 2 workspaces, 16 releases live; 4 open problems closed.
- **Dec 17:** both new signups connected, 30 edits; a PR conflict cost a user 35 min.
- **Dec 16:** 3rd new signup in a row failed to connect; diagnostics pointed to a real gap (fixed the same day).
- **Dec 15:** both new signups failed to connect ChatGPT (needed a manual test); 5 PRs merged.

## Code quality

Rule 1 healthy (4 checks, 587 ms median); 0 failed or reverted by checks. PR outcome watch: 68 rows (16 open, 43 merged, 9 closed), 0 overdue. Rules 2–6 next on Dec 22 (weekly).

## Edit speed

Baseline p50 4.3 s, p90 6.1 s. Dec 19 (n = 8): p50 2.8 s, max 4.3 s. Nothing to flag.`;

export const PULSE_ITEMS: ReportItem[] = [
  { key: "build-check-breaks-preview", status: "new", title: "A build check knocks out the live preview on ronda's own starter site", detail: "3 of 4 build checks were followed by a dev-server restart; one preview came back near-empty. Likely cause: build and dev server share one output folder." },
  { key: "open-session-starting-not-found", status: "new", title: "Opening a still-starting session answers \"not found\"", detail: "Explicit open of a session still starting answers SESSION_NOT_FOUND. Cases Dec 15 and Dec 19; the assistant's retry worked." },
  { key: "feedback-partial-answers-not-counted", status: "new", title: "Partial feedback answers are not counted", detail: "The analytics script counts only finalized feedback cards." },
  { key: "plan-cap-no-upgrade-path", status: "still-open", title: "Workspaces hit the 3-project cap and never see the upgrade page", detail: "8 refusals in 7 days, still 0 upgrade-page views by any external workspace." },
  { key: "connect-not-finishing", status: "resolved", title: "New ChatGPT signups not finishing the connection", detail: "5 of 5 new connections since the Dec 16 fix completed (3 web, 2 Android)." },
];

export const PULSE_ROUTINE_ID = "rondapuls";

export const pulseRoutine = (over: Partial<Routine> = {}): Routine => routine({ id: PULSE_ROUTINE_ID, name: "Daily ronda pulse", projectName: "Ronda", cron: "0 9 * * *", directory: "/home/dev/projects/ronda", ...over });

const at = (now: number, daysAgo: number, h: number, m: number) => {
  const d = new Date(now);
  d.setDate(d.getDate() - daysAgo);
  d.setHours(h, m, 0, 0);
  return d.getTime();
};

/** The pulse's runs #48 to #53, newest last, built around `now` (so "Today" is today): #53 the report, #51 replacing #50 and #49 which fold into it, #49 failed, #48 nothing to report. */
export function pulseRuns(now: number): RoutineRun[] {
  const base = { routineId: PULSE_ROUTINE_ID, routineName: "Daily ronda pulse", projectName: "Ronda", via: "job" as const };
  const mk = (seq: number, daysAgo: number, over: Partial<RoutineRun>): RoutineRun => {
    const start = at(now, daysAgo, 9, seq === 53 ? 2 : 0);
    return run({ ...base, id: `pulse${seq}`, seq, queuedAt: start, startedAt: start, endedAt: start + 12 * 60_000, sessionID: `ses_pulse${seq}`, jobId: `job_pulse${seq}`, readAt: start + 60_000, ...over });
  };
  return [
    mk(48, 5, { trigger: "scheduled", tokens: 4_000_000, notifiedAt: null, report: { outcome: "nothing", title: "Nothing to report", summary: "No signups, no edits, release checks normal.", body: "" }, reportCount: 1 }),
    mk(49, 4, { status: "failed", trigger: "scheduled", tokens: 2_200_000, endedAt: at(now, 4, 9, 30), notifiedAt: at(now, 4, 9, 40), error: "PostHog returned 401: the API key was rotated and the run couldn't read analytics.", foldedInto: { id: "pulse51", seq: 51 } }),
    mk(50, 3, {
      trigger: "scheduled", tokens: 5_400_000, notifiedAt: null, foldedInto: { id: "pulse51", seq: 51 }, reportCount: 1,
      report: { outcome: "findings", title: "Pulse Dec 16–17: both new signups connected, 30 edits; a PR conflict cost a user 35 min", summary: "Both new signups connected; 30 edits. A PR conflict cost one user 35 minutes.", body: "## Problems\n\n- **New:** a PR conflict lost a user's work for 35 min.\n", items: [{ key: "merge-request-conflict", status: "new", title: "A PR conflict lost a user's work" }] },
    }),
    mk(51, 2, {
      trigger: "manual", tokens: 6_100_000, notifiedAt: null, reportCount: 1, folds: [{ id: "pulse50", seq: 50 }, { id: "pulse49", seq: 49 }],
      report: { outcome: "findings", title: "Pulse Dec 18: 1 signup, 32 edits by 2 workspaces, 16 releases live; 4 open problems closed, 1 minor new one", summary: "A busy day: 32 edits by two workspaces, 16 releases. Four problems from earlier runs are resolved; one minor new one.", body: "## Problems\n\n- **New (minor):** a branch change during a start is refused.\n- **Resolved:** 4 problems from Dec 15–17.\n", items: [{ key: "branch-change-during-start-refused", status: "new", title: "A branch change during a start is refused" }, { key: "merge-request-conflict", status: "resolved", title: "A PR conflict lost a user's work" }] },
      sent: [{ via: "composer", at: at(now, 2, 9, 40), sessionId: "ses_ronda_chat", chatName: "Ronda", messageId: "msg_pulse51", delivery: "delivered", next: [{ jobId: "job_x", agent: "dev", title: "Fix the branch change", status: "running" }], replied: true }],
    }),
    mk(52, 1, {
      trigger: "scheduled", tokens: 5_900_000, notifiedAt: at(now, 1, 9, 12), reportCount: 1,
      report: { outcome: "findings", title: "Pulse Dec 18–19: quiet day, no edits; one emailed user came back; all release checks normal", summary: "No edits by anyone. 03b15b94 (emailed Dec 17) came back and listed its projects, still did not publish. Release checks normal.", body: "## Numbers\n\n| | Count |\n|---|---|\n| Signups | 0 |\n| Edits | 0 |\n| Deploys | 9 |\n\n## Needs you\n\nNothing today.", items: [{ key: "plan-cap-no-upgrade-path", status: "still-open", title: "Workspaces hit the 3-project cap and never see the upgrade page" }] },
    }),
    mk(53, 0, {
      trigger: "scheduled", tokens: 6_700_000, endedAt: at(now, 0, 9, 2) + 13 * 60_000 + 41_000, notifiedAt: at(now, 0, 9, 16), readAt: null, reportCount: 1, reportRev: 1,
      memoryDiff: { added: ["Run #53 window 2026-12-19 08:13 → 2026-12-20 08:03 UTC; checkpoint advanced.", "ITEMS OPEN: build-check-breaks-preview (NEW Dec 20); open-session-starting-not-found (NEW Dec 20).", "RESOLVED Dec 20: connect-not-finishing (5 of 5 clean since Dec 16)."] },
      report: { outcome: "findings", title: "Pulse Dec 20: a 3-week-old signup built 2 sites and opened a PR, then answered \"No\" in chat; build check breaks the starter preview", summary: "2 signups, 3 new sites, 8 edits, 1 PR; the first real \"No\" to the in-chat feedback question. Two new bugs; the ChatGPT connect problem is resolved.", body: PULSE_BODY, items: PULSE_ITEMS },
      sent: [{ via: "auto", at: at(now, 0, 9, 16), sessionId: "ses_ronda_chat", chatName: "Ronda", messageId: "msg_pulse53", delivery: "delivered", next: [], replied: false }],
    }),
  ];
}
