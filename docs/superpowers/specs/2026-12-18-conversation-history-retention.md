# Conversation history stops growing without limit — spec

Status: tech check done (2026-12-24), ready for @dev; checked by @reviewer. No screens to design (one message's wording changes).
**Decided 2026-12-18 (Q1):** the rule covers every conversation not open in the sidebar, after 30 idle days (the recommended
option; settled by Manta under the user's settings, the user is told afterwards).
Tracker: #93 (parent #92). Builds on: `docs/reviews/2026-12-18-fix-design-data-volume.md` (on main, commit 96c3b934: triage of the dev
box volume; option 3 "bound the history" was handed to product), the existing close / delete flow (`sessions:close`), the internal
session reaper (Manta's own one-shot sessions are already deleted), and the existing "This session no longer exists." refusal when a
removed conversation is opened.

## 1. Problem

**Story.** The maintainer's dev box ran out of room twice this autumn. On 2026-12-18 the box's conversation history was 13.2 GB
and grows by roughly 0.25–0.6 GB a day; nothing in it is ever removed (the database has almost no free space inside it, so
nothing has been deleted at scale). At that rate the shared data volume fills in January. The only thing that stops it today is a
person deleting files by hand. Every user's box keeps the same history the same way, more slowly, and a user has no way to see it
or limit it: the first sign is a full disk, which stops chats, updates and the box itself.

**Who has it.** Every box. Heaviest on boxes that run many background tasks, because agents' work (tasks and the subagents they
start) makes up most of the history: subagent conversations alone hold two thirds of all messages on the dev box.

**What users do today.** Nothing; the history only grows. A user can delete one conversation from its ⋯ menu ("Delete session"),
one at a time.

**Measured on the dev box (2026-12-18, read-only):** ~1.0 M messages in 23.0 k conversations. By the conversation's last activity:
under 14 days 25 % of messages, 14–30 days 20 %, 30–90 days 50 %, over 90 days 5 %. The oldest conversation is from August 2026.
So a 30-day rule keeps ~45 % of today's history; a 90-day rule keeps ~95 % today and lets the history keep growing for another
three months before it levels off (at today's rate, roughly 25–50 GB).

**How we'll know it worked.**
- Outcome: on the dev box the history file stops growing. Baseline: +0.25–0.6 GB/day. Target: over the 14 days after the
  first clean-up pass finishes, the file grows by at most 0.5 GB in total, and the space in use inside it is at most 9 GB.
- Guardrails: no conversation that is open in the sidebar, running, waiting on the user or part of a kept conversation is ever
  removed (zero in the box's removal log); chat response times on the box during the first pass stay within the stall
  recorder's normal range (no new STALL lines attributable to the clean-up).

## 2. Appetite

Small: one PR, server only, about 3–4 days including a run against a copy of the dev box history. That rules out:
- shrinking the file on disk (needs a rebuild that wants up to twice the file's size free and exclusive access; §3 Out);
- any new setting, page, toggle or confirmation (none approved; §10 Q3);
- archiving conversations somewhere before removing them;
- per-project or per-agent rules.

## 3. Scope

**In**
- The box removes, on its own, every conversation that has had no activity for 30 days and is not protected (FR-002), with all
  its subagent conversations.
- It works through the backlog gradually in the background, without slowing chats.
- Opening a conversation the box removed says so, and says why.
- It arrives with the normal box update; nothing to do for existing users.

**Out (no-gos)**
- Shrinking the history file. Removing frees space *inside* the file, which new conversations reuse, so the file stops growing but
  does not get smaller. Rebuilding a 13 GB file needs ~13 GB free and stopping opencode, which is its own risky job. Follow-up
  filed (§10 Q2).
- The second copy of the history some boxes keep for token reporting (agentsview on the dev box). It is a dev-box tool, not part
  of the product; the dev box clean-up (#92) owns it.
- opencode's undo snapshots (6.4 GB on the dev box): removing them breaks undo in older conversations; not touched.
- Any user-facing control to change or switch off the rule (not approved; §10 Q3).

**Accepted limits**
- A removed conversation is gone for good. → Acceptable because only conversations nobody has touched for 30 days and that are
  not open in the sidebar go, and the user is told in the release notes. Anything the user wants to keep, they keep open.
- Closed chats and Manta's older conversations count like everything else. → They are only reachable from the agent's
  conversation list and from links; the list simply gets shorter.
- Links to removed conversations stay where they are (tracker items, routine run history, the agent profile's Conversations tab,
  Fleet). → Opening one shows the removal message (FR-005) instead of a dead end.
- The agent's own written report of a task, the tracker, Fleet facts and learned preferences live outside the history and are
  kept. The knowledge search index forgets a removed conversation within its normal re-check cycle (it already does this for any
  deleted conversation).
- A manual check-up asked to look back more than 30 days (it allows up to 35) finds nothing for days 31–35. → Rare, and the
  scheduled check-up looks back 7 days.
- A conversation the user reopens in the same minute the box removes it may be gone. → The box re-checks protection right before
  each removal; the remaining window is seconds, once per conversation, after 30 idle days.
- The usage chart (30 days) is unaffected: everything it reads is newer than the rule's cut-off.

## 4. Options

1. **Age rule on idle conversations, everything not open (chosen, Q1).** One rule a user can understand ("idle 30 days and
   not open → removed"), bounds the history at about 30 days of activity, needs no control.
2. **Age rule on agents' work only; keep the user's own chats and Manta's conversations forever.** Safer for the user's own words,
   but the history keeps growing (more slowly) and the box has to tell "the user's chat" from "agent work" for every old
   conversation, which old records do not always say. Kept as an answer to Q1.
3. **Size budget** (remove oldest until the history is under N GB or the disk has N GB free). Bounds disk directly but makes
   removal unpredictable for the user ("why did last week's chat go?") and still needs an age floor. Not chosen.
4. **No automatic removal; show the size and let the user delete** (the request as the filer phrased it: "what does the user see").
   Needs new controls nobody approved and does not stop growth on a box nobody watches. Kept as an answer to Q1.

## 5. User stories

**US-1 (P1) Old idle conversations go away by themselves.**
Given a conversation (with its subagents) whose newest message is 31 days old, that has no window in the sidebar and no running or
pending work, When the box's clean-up runs, Then the conversation and all its subagent conversations are removed from the history
and no longer appear in any list; And nothing else is removed.

**US-2 (P1) What the user keeps is never touched.**
Given a conversation that is open in the sidebar (pinned or not) and has been idle for 90 days, When the clean-up runs, Then it and
its subagents and its earlier parts (a continued conversation) are kept in full; And the same holds for a conversation that is
running, has a message queued, has a question waiting on the user, or belongs to a background task that is not finished (running
or paused).

**US-3 (P1) Opening a removed conversation explains itself.**
Given a tracker item, routine run or conversation list entry pointing at a conversation the box removed, When the user opens it on
desktop or iPhone, Then they see "This conversation was removed after 30 days without activity." And not the generic "This
session no longer exists."; And a conversation the user deleted themselves still shows the existing message.

**US-4 (P1) Chats stay responsive during the first clean-up.**
Given a box with months of history (the dev box: ~18 k removable conversations), When it starts the new version, Then the backlog
is worked through in the background over hours or days; And a chat turn started meanwhile behaves as before (no new stall lines in
the stall recorder attributable to the clean-up).

**US-5 (P2) When the box can't tell, it keeps.**
Given the box cannot read one of the facts it needs (the sidebar's window list, the background task store, opencode itself, or the
box is mid-upgrade), When the clean-up is due, Then that pass removes nothing and tries again later; And the reason is in the box's
log.

## 6. Requirements

- **FR-001** A conversation is removable when its last activity (the newest message or change anywhere in it, subagents and
  earlier parts included) is more than **30 days** old and it is not protected.
- **FR-002** A conversation is protected (never removed) while any part of it — the conversation, a subagent of it, or an
  earlier/later part of the same continued conversation — has a window in the sidebar (any project, pinned or not); is running or
  has a queued message; has a question waiting on the user; or belongs to a background task, routine run or agent task that is not
  finished.
- **FR-003** A conversation is removed as a whole: the top-level conversation with all its subagent conversations, through
  opencode's own delete (never by writing the database directly). Earlier parts of a continued conversation go only when the
  whole chain is removable.
- **FR-004** The clean-up runs in the background, starts by itself after the update, removes conversations one at a time with a
  pause between them, re-checks FR-002 right before each removal, and stops for the pass when opencode is unavailable or the box
  is in upgrade mode (US-5). A failed removal is retried on a later pass, not in a loop.
- **FR-005** The box remembers which conversations it removed under this rule (id and date, kept at least 180 days) so that
  opening one returns the reason in US-3, on both clients. Error body class: **class 1** (reaches the user's screen) — a fixed,
  safe sentence; nothing from the underlying error.
- **FR-006** Every removal and every skipped pass writes one line to the box's log: conversation id, last activity date, number
  of subagent conversations, and for a skipped pass the reason. No message text.
- **FR-007** The release notes (CHANGELOG) say, in one sentence, that conversations not open in the sidebar and idle for 30 days
  are now removed automatically, and that keeping one open keeps it.
- **FR-008** Existing boxes get this through the normal update; no manual step, no setting, no migration the user runs.

## 7. Technical approach (high level)

- **Where the facts come from (all exist):** the conversation tree and last activity from opencode's history (read through the
  shared read-only reader, heavy reads in the background worker per the repo rule); windows from the sidebar's tmux listing;
  running / queued / waiting state from the box's live session status; unfinished work from the background task, routine and
  agent task stores; continued-conversation chains from the handoff records.
- **Removal:** opencode's delete for the top-level conversation (it removes its subagent conversations too; on the dev box no
  messages of deleted conversations were left behind — checked 2026-12-18). Same path the internal reaper and "Delete session" use.
- **Pattern to follow:** the internal-session retirement poller (bounded batch per pass, persisted state, never acts on an
  `unknown` answer) and the tmux sidecar rule "a failed listing never prunes".
- **Tech check done 2026-12-24** (`docs/reviews/2026-12-24-tech-check-history-retention.md`): its section 5 changes this spec and wins where they differ.
- **Pace:** one conversation per call, deepest subagents first and the parent last, read ahead by the background database worker, 2 s pause, up to 100
  per pass, a pass every 5 minutes. A delete over 1 s ends the pass. The call is never aborted. Trees with a conversation over 1,000 messages wait for a
  moment with nothing running, else 02:00-05:00 box time, at most 5 a night.
- **Removal record (FR-005):** a small file under the box's state directory (`statePath`, so the test sandbox covers it),
  bounded by age.
- **No new route.** The removal record is checked first, before the project lookup (which today answers "No workspace owns this session." for a removed
  conversation), in every way of opening one. No client change: both clients show the box's sentence (confirmed for the iPhone 2026-12-24).
- **Tests:** pure selection logic (which conversations are removable given the facts) with injected facts; each protection in
  FR-002 has a case that keeps; a "facts unreadable" case removes nothing; history reads only against the V2 test fixture, never
  the live database. Builds, full suites and typechecks run on the remote VMs, not on the box.

## 8. Libraries considered

| Need | Chosen | Considered | Why rejected |
|---|---|---|---|
| Deleting conversations | opencode's own session delete (already used by the box) | OpenCode CLI 2.0.30: `session delete` / `export` / `import` only, no prune or retention (checked on the box). Upstream `db prune --max-age` + `db vacuum` PR #43456 — auto-closed unmerged 2026-09-19 ([PR](https://github.com/anomalyco/opencode/pull/43456)). skoelle/opencode-prune (bash, 0 stars, no licence, last push 2026-11-05). kuznecov-anatoliy/opencode-db-cleaner (PowerShell, 0 stars, MIT, last push 2026-09-06). | The scripts write the database directly while opencode runs (Manta treats it as read-only and lets opencode own writes); unmaintained/no licence; no upstream feature to adopt. |
| Reclaiming file space | none in v1 | SQLite VACUUM needs up to 2× the file size free and fails while another connection holds a write lock ([sqlite.org/lang_vacuum](https://www.sqlite.org/lang_vacuum.html)); a contributor reports plain VACUUM on a 104 GB opencode DB writing ~56 GB of WAL without finishing (PR #43456). | Out of the appetite; follow-up (Q2). |
| Scheduling the pass | the box's existing poller pattern | cron / systemd timer | The pass needs the box's live facts (windows, running state); an outside timer can't see them. |

Research library entry "OpenCode history database growth: retention, pruning and SQLite space reclaim" (saved 2026-12-18, 0 days old).

## 9. Risks and rabbit holes

1. **Removing something the user wanted.** Permanent. Mitigated by the 30-day idle rule, the "open = kept" rule, US-5's
   keep-when-unsure, and the release note. The user's answer to Q1 is the real control here.
2. **A protection we didn't list** (some other place that keeps a conversation id and expects it to exist for longer than 30
   days). Tech check: grep every store that records a conversation id and decide keep / accept-the-message for each.
3. **First pass on a big box.** ~18 k removals on the dev box; each is a write in opencode competing with live turns. Measure the
   pace on a copy first (§7).
4. **The file doesn't shrink.** Users with an already-full disk get no space back in v1, only an end to growth. Q2.

## 10. Open questions

- **Q1 (settled 2026-12-18):** which conversations, after how many days? Options were: all not open, 30 days; all not open,
  90 days; only agent work, 30 days; nothing automatic. **Decision: all not open, 30 days** — the only option that levels the dev
  box off well below its free space, and it matches the 30-day usage chart.
- **Q2 (not blocking):** one-time shrink of the history file after the backlog is cleared. Recommendation: a separate small spec
  using the box's existing upgrade-mode machinery (stop, rebuild into a new file, swap), offered only when enough disk is free.
  Filed as a follow-up.
- **Q3 (not blocking; unapproved proposal, not scope):** a Settings → About line showing the history size and the rule, and/or a
  way to change the number of days or switch the rule off. Recommendation: not in v1; propose to the user only if someone asks to
  keep everything.
- **Assumption:** other users' boxes have the same shape of history (mostly agent work, steady growth), only smaller. Not measured:
  the box sends no telemetry about it. [NEEDS CLARIFICATION: none needed for v1; the rule is per box.]

## 11. Measurement after release (for the lead to turn into a scheduled check)

Daily for 14 days after the dev box takes the release, read-only, on the dev box:
- the history file size (`OPENCODE_DB` from the opencode service env; today `~/.local/share/opencode/opencode-v2.db`);
- `PRAGMA page_count`, `PRAGMA freelist_count` (space in use = (page_count − freelist_count) × 4096);
- count of removal lines and skipped-pass lines in the box log;
- `grep -h STALL ~/.manta/stall-recorder/*.log` for the same days.
Baseline 2026-12-18: file 13.17 GB, page_count 3,216,632, freelist 1. Expect the freelist to rise sharply during the first pass,
then fall slowly as new conversations reuse it. **Thresholds:** after the first pass ends, file growth > 0.5 GB over 14 days, or
space in use > 9 GB, → the rule is not holding (re-check the number of days or the protections); any removal of a protected
conversation → stop and fix.

## 12. Hand-off

- **Goal:** the box removes, by itself, conversations nobody has touched for 30 days and that aren't open, so the history stops
  growing without limit. Server only; no new control.
- **Must keep:** anything with a sidebar window, running, queued, waiting on the user, in an unfinished task, or part of a kept
  conversation (subagents, earlier parts); the existing "Delete session" flow and its message; read-only access to the history for
  every reader; removal only through opencode.
- **Acceptance criteria:** US-1 … US-5 and FR-001 … FR-008 above.
- **Accepted limits:** §3.
- **Spec:** `docs/superpowers/specs/2026-12-18-conversation-history-retention.md`.
- **How to check:** unit tests for the selection rules with injected facts (one keeping case per protection, one "unreadable →
  remove nothing" case); a run against a copy of the dev box history on a remote VM with a chat running, checking the removal log
  and that kept conversations are intact; after release, §11. Builds, full test suites and typechecks run on the remote VMs, not
  on the box.
- **Blocking before build:** nothing (Q1 settled: all conversations not open, 30 idle days).
