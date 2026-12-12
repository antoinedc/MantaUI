# @dev brief — Consolidated work, phase 1: clean sidebar, trimmed Fleet, background messages tagged

Spec: `docs/specs/consolidated-work/spec.md` (§1 measurements, §3 session roles, §5.1–5.2, §6 phase-1 tag). Plan:
`plan.md`. Design source: `docs/screens/consolidated-work/` (approved by the founder). Base your branch on `origin/main`.
On return, send the branch to @tech-lead for review.

## Rules for this task
- **Only the controls listed here.** The founder approved: no sidebar rows for agent jobs and routine runs, running work
  under "Agent work · N" on the chat that started it (hidden by default; agent, task, time, model, Open), dropping agents'
  standalone conversations, trimming Fleet. Anything else you think is needed (a button, a setting, a confirmation) → stop
  and report it; don't build it.
- Front-end work: load the modern-web-guidance skill first (`DISABLE_TELEMETRY=1 npx -y modern-web-guidance@latest search
  "accordion"`, then `retrieve`), use the native `<details>` for "Agent work". End your report with the skill's
  `### Modern Web Guidance` section. The reviewer checks against it.
- Heavy work (builds, typecheck, full suites) runs on Freestyle VMs via `~/.local/bin/fs-run.sh`, never on this box. Fix loops
  run targeted tests only (`vitest related`, single `node --test` files); the full check runs once at the end.
- Draft PR at most; never merge. No manual upgrade step: an existing box must converge on update.
- Never stub a control (repo AGENTS.md). Nothing is deleted or closed: this phase only changes what is drawn and what is
  recorded.

## What to build

### A. Session role on the box (pure, tested)
Add `role` and `live` to every `SessionTreeNode` the box sends (`src/server/sessionStatus.mjs` builds the rows;
`src/shared/types.ts` `SessionTreeNode`). One pure function `sessionRole(facts)` with facts the box already holds:
- `job` — a delegate record names the session as `childSessionID` (any status, superseded included);
- `subagent` — the OpenCode session has a parent (`parentID`) and no job record (covers jobs whose record was pruned and
  backgrounded `task` children);
- `routineRun` — a routine run names the session, or its metadata carries `manta.routineId`;
- `agentConversation` — its folder is a specialist agent's home (`~/.manta/agents/<slug>/home`, slug ≠ the lead) or the
  retired agents folder (`~/.manta/agents-removed-*/<slug>/home`); use the existing `agentOfDirectory`/`agentOfHome` helper,
  don't add another path parser;
- `terminal` — no session id;
- `chat` — everything else (Manta's own conversations in its home folder are `chat`).
`live` = running, paused, waiting on a question / permission, or a job whose result delivery is pending (reuse `isLiveJob`).
Also send `empty: true` when the session has no message at all — read it in the db worker (one indexed `LIMIT 1` query per
root, cached per session once non-empty; never on the main thread).
Old clients ignore the new fields.

### B. Sidebar (renderer)
In `src/renderer/sessionTree.ts` `buildRailGroups` (pure, tested) and `Sidebar.tsx`:
1. Roots only for `chat` and `terminal`. A node of another role is never a root.
2. Under a chat row, one folded line **"Agent work · N"** when it has `live` descendants (N = their count). Opened (native
   `<details>`, closed by default, state kept per row while the app runs): each live item's title (`displayTitle`, never the
   slug), agent, elapsed time, model, and Open (the existing open / materialize action). Ended items are not listed. No line
   when N = 0.
3. The session open in the main pane keeps its row in its usual nested place while it is open, whatever its role, so
   selection, ⌘1..9 and ⌥⌘↑/↓ keep working; it leaves once the founder moves away and it is not live. Check
   `flatSessions(projects)` ordering stays consistent with what is drawn.
4. A `chat` with `empty: true`, not open, created more than an hour ago → no row (a new chat the founder just made always
   shows).
5. Agents section: agent rows keep opening the profile; remove the conversation disclosure, "All N", "New conversation" and
   the "Conversations" row + `ConversationsPage`. Keep the profile's Conversations tab (existing conversations stay readable;
   remove its "New conversation" if it has one). Delete the code that becomes dead, with its tests; don't leave hidden
   branches.

### C. Fleet (renderer)
`src/renderer/agents/FleetProjects.tsx`: remove the second paragraph (`FleetOutcome` in `SummaryBlock`), both "Work items"
renderings (the block and the Quiet row's line) and "More details". Keep the title, first paragraph and Working now exactly
as they are. Remove the reads that only fed what was removed if nothing else uses them; list any box-side read you leave
unused in your report.

### D. Background messages record their origin (box, no visible change)
Pass `origin` and a new `sourceRef` from every sender to the prompt chokepoint and record both:
- senders: scheduled prompts (`schedule.mjs`: `"schedule"`, job id), webhooks (`webhooks.mjs`: `"webhook"`, hook id), plugin
  completions (`capNotifier.mjs`: `"plugin"`, cap job id), peer messages (`peers.mjs`: `"peer"`, sender session id), a routine
  moved into a chat (`"routine"`, routine id), and the tracker's question posts (new origin `"tracker"`, item id);
- path: `promptDelivery.deliver({…, origin, sourceRef})` → `handoffEngine.admitPrompt` → `oc.sendPrompt` → `postPrompt`
  (all already take or forward `origin`; check each hop keeps it, including the deferred queue and coalescing);
- store: `promptOrigins.mjs` — add `"tracker"` to `PROMPT_ORIGINS`, add a nullable `source_ref` column (idempotent `ALTER`
  guarded by a column check; existing rows untouched), record it.
- Must not change: only `"user"` is evidence of a person (knowledge, request tracking, `isUserAuthored`); a background origin
  must never read as user. A failure to record never fails a delivery.

## Acceptance criteria
1. `sessionRole` returns the role above for each fact combination, including: a job record whose job was superseded; a child
   session with no job record; a routine run found only by metadata; the retired agents folder; Manta's home → `chat`.
2. **Corpus gate on this box (read-only).** Write a small script (`scripts/sidebar-roles-report.mjs`, read-only: tmux list,
   copies of the stores, OpenCode DB opened read-only) that prints, per workspace, roots before → after. Commit its output.
   Expected from the 2026-12-10 measurement (the box moves; explain any difference from the facts, never by tuning a rule):
   about 128 → 56 roots; **envie 26 → 2** ("Envie — recovered chat", "Envie lead dispatch…"; its 3 running jobs under
   "Agent work · 3"); **Leasebot 13 → 5** (5 routine-run and 3 job windows gone, its running job under Agent work; 4 if "Routine · Tenanture cold email" turns out to carry routine metadata) — the
   independent case; manta-agents 39 → 22 (7 agent conversations, 7 jobs — the running one under Agent work —, 1 orphan child, 1 routine run and 1 empty chat gone).
   No row whose session is `live` disappears without showing under Agent work.
3. A running job started from a chat shows under that chat as "Agent work · 1"; when it ends it leaves; opening it from
   Agent work selects it and its row stays while it is open.
4. A routine run opened from the Routines page opens as today and has no row once the founder moves away.
5. Empty-conversation rule: a brand-new empty chat shows; an empty one older than an hour that isn't open doesn't.
6. Fleet shows title, first paragraph and Working now; no second paragraph, Work items or More details anywhere.
7. No "Conversations" row, page or agent "New conversation" control remains; an agent profile still lists its existing
   conversations.
8. A scheduled prompt, a webhook delivery, a plugin completion and a peer message each record their origin and source
   reference; a founder's message still records `user`; `isUserAuthored` is false for all four.
9. `npm run typecheck` and `npm test` pass on Freestyle; the visual gate (`tests/visual`) is updated only where the removed
   pieces were, and `manta-*` hook classes it uses are kept or the gate is reconciled (`docs/repo-notes/renderer-visual-gate.md`).

## Tests to add or change
- `src/server/sessionStatus.test.mjs`: `sessionRole` table; tree nodes carry `role`/`live`/`empty`; the empty check runs off
  the main thread (fixture DB via `opencodeV2DbFixture.mjs`, never the live DB).
- `src/renderer/sessionTree.test.ts`: roots by role; Agent work count; open session stays; empty rule with a fixed clock.
- Sidebar / AgentsSection tests: no Conversations row; Agent work `<details>` closed by default, Open calls the real action.
- `FleetProjects` / `FleetLayout` tests: removed blocks absent, kept ones unchanged.
- `promptDelivery.test.mjs`, `promptOrigins.test.mjs`, `schedule.test.mjs`, `webhooks.test.mjs`, `capNotifier.test.mjs`,
  `peers.test.mjs`: origin + sourceRef reach the store, survive deferral and coalescing; the column migration is idempotent on
  an existing file; non-user origins are not user-authored.

## Report back
The branch and commit, the corpus-gate output, what you removed (files, channels), anything left unused, any control you
thought was needed and didn't build, and the Freestyle run results.
