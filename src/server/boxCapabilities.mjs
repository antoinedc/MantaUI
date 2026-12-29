// boxCapabilities.mjs — the ONE list of server-first capabilities this box
// advertises (master D25). Returned as `capabilities: string[]` from
// GET /api/version and the `server:version` RPC. A client on an older box finds
// an id missing and hides / disables the dependent feature with "Update your
// box to use this" — there is no fallback copy of the moved logic on a client.
//
// Ids are `kebab-name-N` (N bumps when a capability's shape changes
// incompatibly). Every later workstream APPENDS its ids here; nothing else may
// create a second capability list.

import { FAILURE_RECOVERY } from "./work/recovery/flag.mjs";

export const BOX_CAPABILITIES = Object.freeze([
  "chat-cards-1",
  "artifacts-list-1",
  // WS09 (models / spend / usage)
  "models-table-1",
  "models-picker-1",
  "models-unidentified-1",
  "models-price-form-1",
  "ledger-view-1",
  "optimizer-view-1",
  "usage-resume-view-1",
  "usage-alerts-1",
  "usage-window-tone-1",
  // WS06 (search)
  "search-scope-all-1",
  // WS05 (git / PR / review / inbox)
  "forge-pr-view-1",
  "forge-diff-view-1",
  "forge-inbox-view-1",
  "forge-messages-1",
  // WS11 D2 (stale-cache instant, context against the selected model)
  "cache-stale-at-1",
  "context-selected-model-1",
  // WS11 D3 (box-derived Settings fields)
  "devices-view-1",
  "forge-status-secondary-1",
  "update-targets-view-1",
  "upgrade-view-1",
  "launchers-flags-1",
  // WS11 D4 (accounts copy, row states)
  "accounts-copy-1",
  // WS11 D5 (naming, rename, proposed root)
  "sessions-naming-1",
  "forge-clone-view-1",
  // WS11 D6 (close flow)
  "sessions-close-1",
  // WS11 D7 (window status + job nesting)
  "sessions-window-status-1",
  // WS11 D8–D9 (message.view: turn footer, truncation, canonical media)
  "transcript-view-1",
  // WS11 D10 (plan question data)
  "questions-plan-1",
  // WS11 D11 (tool activity wording + runs: part.view, message.view.runs, the toolRuns frame, runningSet.epoch)
  "transcript-runs-1",
  // Work modes (docs/superpowers/specs/2026-12-19-work-modes-ui-build.md §1.1 S1). `work-reads-1`: the reads the new screens call: `work:counts`, `work:home`,
  // `work:project`, `work:activity`, `work:item`, `work:looked` and `artifacts:ready` / `all` / `get` / `seen` / `dismiss`. `needs-context-1`: `needs:context`
  // and the `contextKey` on Needs-you entries (W5b).
  "work-reads-1",
  "needs-context-1",
  // iPhone app (docs/superpowers/specs/2026-12-23-iphone-app.md). `question-act-1`: `act {kind, confirm}` on questions and tracker holds, and `via` / `confirmed`
  // on their answer calls. `question-push-1`: the decision alert carries `answers`, `answerRef`, `confirm`, `badge`, `timeSensitive`, and the number follows
  // the desktop's Needs you. `spoken-1`: `opencode:prompt` accepts `spoken`, and sends one prompt per noteId.
  "question-act-1",
  "question-push-1",
  "spoken-1",
  // `merge-result-1`: a merge question carries `result {text, itemId, number}`, and a task's result text is the run's own `Result:` line.
  "merge-result-1",
  // `work-overview-1`: `work:overview`, and the lock screen card: `push:register-activity` / `push:end-activity`, then the box's updates through the gateway.
  "work-overview-1",
  // the "+" screen offers your projects: `projects:start-target`, and `project` on each `forge:probe` repository
  "project-start-1",
  // `failure-recovery-1`: failed tasks recover or ask: `recovery` on tasks, `failure` on Needs-you entries. Only while recovery is on.
  ...(FAILURE_RECOVERY ? ["failure-recovery-1"] : []),
  // `handoff-thread-1` (docs/superpowers/specs/2026-12-25-handoff-one-conversation.md §2): `thread:get`, `threadId` on
  // every window, `view.handoff`, `opencode:search-messages` `thread:true`. (`sessions:close` `wholeThread:true` gets an id of its own.)
  "handoff-thread-1",
  // `handoff-run-1` (same spec, §3-4): `handoff:create` takes `start: true` and hands off by itself; `handoff.state` waiting / running, and `paused`.
  "handoff-run-1",
  // `handoff-queue-1` (docs/superpowers/specs/2026-12-28-queue-messages-during-handoff.md): a message sent during a handoff is kept
  // on the box and listed as waiting, so an app never pauses its composer.
  "handoff-queue-1",
  // `page-changes-1` (docs/superpowers/specs/2026-12-28-visual-mockups-technical.md P1.4): the box keeps a person's notes and changes on a page:
  // `artifacts:page-changes` / `-write` / `-sent` / `-checked`, and the `page.changes` event.
  "page-changes-1",
  // `side-chats-1` (docs/superpowers/specs/2026-12-28-iphone-side-chats.md §2): `asks:list`, `asks:seen`, `asks.changed`, `asks:find` and `runs[].sessionId`.
  "side-chats-1",
]);

export const CAPABILITY_ID_PATTERN = /^[a-z0-9-]+-\d+$/;
