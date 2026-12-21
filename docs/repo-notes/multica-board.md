# Multica board and its CI sweeps

Read this on demand: multica scripts, issue sweeps, agent-branch-pr. Moved out of the root AGENTS.md with the text unchanged.

## Work tracking (Multica)

MantaUI has a Multica workspace for structured issue dispatch to AI agents.

- **Workspace**: https://multica.ai/better-ui (ID: `264c89bb-4659-4570-af7b-5f8daaf87985`)
- **Agents** (all OpenCode runtime):
  - `manta-dev` (ID: `ab49c3e2-0239-43cb-81cf-32d3ee9102f2`) — the single implementer, covers the full codebase
  - `manta-pm` (ID: `df781c72-9408-47e3-be9e-cfa317ed6bc9`) — delivery coordinator / decomposer / merger
  - `manta-reviewer` (ID: `f4605213-cc2e-4ab6-9e53-af6695174779`) — PR review gate
  - `manta-ops` (ID: `b3f61b23-bceb-4cba-8404-574cff90ee5b`) — board liveness (autopilot PAUSED since 2026-07-21)
- **Skill**: `verify-build-manta` (ID: `ef855df1-92f6-4cff-906f-80f8ab53b48e`) — runs `npm run typecheck && npm test`

**The implementer was renamed `better-ui-dev` → `manta-dev`** (the agent id changed
too — `87bf6d8f-…` is the retired one). Any doc, skill, or issue template still
saying `better-ui-dev` is stale; `multica issue assign … --to better-ui-dev` no
longer resolves.

**Source of truth**: `.multica/` directory in this repo. Edit files there, commit, then push to Cloud.

```bash
# Push updated agent instructions
multica agent update ab49c3e2-0239-43cb-81cf-32d3ee9102f2 \
  --instructions "$(cat .multica/agents/manta-dev.md)"

# Push updated skill
multica skill update ef855df1-92f6-4cff-906f-80f8ab53b48e \
  --content "$(sed '/^---$/,/^---$/d' .multica/skills/verify-build-manta/SKILL.md)"

# Push updated workspace context
multica workspace update 264c89bb-4659-4570-af7b-5f8daaf87985 \
  --context-stdin < .multica/workspace-context.md

# Create and assign an issue
multica issue create --title "..." --description "..." --project <project-id> --priority medium
multica issue assign <key> --to manta-dev

# Check status
multica daemon status
multica runtime list
```

Full CLI cheat sheet: `/home/dev/projects/shared/multica/setup.md`

### Board self-healing — two cron sweeps, one failure mode

**Multica agents are event-triggered: a run starts when an issue is ASSIGNED to
an agent. Nothing polls on their behalf.** Every "the board is stuck again"
report so far traces back to that one fact — some transition was supposed to
fire and didn't, and no amount of correct-looking status will make it fire
later. Two deterministic CI sweeps close the loop. Neither is an agent, so
neither can itself go quiet:

| Sweep | Cadence | Fixes |
|---|---|---|
| `scripts/multica-unblock.mjs` (in `multica-close-on-merge.yml`) | hourly + after every merge | a `blocked` issue whose named blockers are all `done` → `todo` |
| `scripts/multica-unstick.mjs` (`multica-unstick.yml`) | every 15 min (throttled — see below), plus on every PR opened / marked ready | an agent-assigned `todo`/`in_progress`/`in_review` issue with nothing in flight and a terminal (or missing) run → re-dispatched to whoever owes the next move |
| `scripts/agent-branch-pr.mjs` (`agent-branch-pr.yml`) | after every push to `agent/**` or `multica/**` (via `agent-branch-pr-signal.yml` → `workflow_run`) | a pushed agent branch with no pull request → one is opened for it |

The two are complementary and never act on the same issue: unblock owns
`blocked` and changes STATUS (plus the one assignment `next_owner` declares —
see below); unstick owns the live statuses and changes ASSIGNMENT. Unstick's routing mirrors the pipeline — implementer → reviewer,
reviewer → PM, stalled PM → re-run — and it refuses to act on human-assigned
issues, on anything with a run in flight, or twice on one issue inside two
hours. All the judgement is the pure `decideUnstick` / `screenIssue` pair,
unit-tested in `scripts/multica-unstick.test.mjs`.

**Why `todo` is in unstick's scope — the two sweeps would otherwise drop the
work between them.** A STATUS change dispatches nothing (only an assignment or a
comment does), so when unblock flips a `blocked` issue to `todo` it fixes the
label and starts nobody. The `todo` rule re-fires that issue's existing
assignment ~30 minutes later, which is what actually restarts the epic.

**Sequencing a chain of children — `next_owner`, NOT a pre-assignment.**
Assigning an issue DISPATCHES A RUN immediately, whatever its status (verified
live 2026-08-02: assigning a `blocked` issue started an agent on it seconds
later). So "who owns this next" and "start now" used to be the same act, leaving
a PM sequencing an epic only two bad options — start an agent before its
prerequisite exists, or leave the issue owned by nobody. **An unassigned issue is
invisible to BOTH sweeps** (unblock only writes status; unstick skips anything
not agent-assigned), so option two is a permanent silent stall: it is exactly
how BET-556..559 sat untouched while the iOS epic stopped dead. Parking the
issue on a HUMAN is the same dead end — unstick deliberately never pages an
agent about work a person has taken.

The fix is to keep the two apart. A queued child carries:

```
status:      blocked
waiting_on:  "BET-555 (S3a) must be done — …"     ← its real blockers
next_owner:  "macos"                               ← who starts it, later
```

unblock assigns `next_owner` at the moment the blockers clear, which is the one
moment dispatch-on-assign is correct. No `next_owner` → status-only, exactly as
before. An unresolvable name does NOT release the issue: it stays `blocked`
(and so stays in scope for a corrected value) rather than becoming an unowned
`todo` no sweep will ever revisit. Logic is the pure `resolveNextOwner`,
unit-tested in `scripts/multica-unblock.test.mjs`.

**`waiting_on` is machine-read — cite ONLY real blockers in it.** Every issue
key in that field is a blocker. Naming the parent epic for context ("per BET-550
stage order") deadlocks the child permanently: the epic cannot go `done` until
its children do. Self-references are dropped; a parent's key is
indistinguishable from a blocker's and is not. Rationale and stage ordering go
in the DESCRIPTION. Always `node scripts/multica-unblock.mjs --dry-run
--verbose` after editing a note — it prints the resolved blocker list per issue,
which is how this trap was caught.

**A branch is not a hand-off — CI opens the PR.** The `macos` worker is
forbidden from opening pull requests (it runs on a daily-driver laptop holding
signing certificates), and `.multica/agents/macos.md` declares the git branch to
be "the hand-off medium" that the Linux agents consume. Nothing consumed it:
BET-555 built cleanly, pushed `agent/macos/bbb581a9`, set itself `in_review`,
and the iOS epic stalled behind a branch no one could review. `agent-branch-pr.yml`
now carries ANY pushed `agent/**` / `multica/**` branch into a PR — which also
covers a run that dies between its push and its hand-off (BET-569 died exactly
there, leaving a green PR stuck as a draft). Two constraints on it:

- **It must use `BUNDLE_PUSH_TOKEN`, not `GITHUB_TOKEN`.** GitHub suppresses
  `pull_request` workflows for a PR opened with the default token, and `ci.yml`
  runs only on `pull_request` + pushes to `main` — so such a PR would carry NO
  checks while `typecheck-test` is the one required context. Permanently
  unmergeable is a worse failure than the stranded branch it replaced.
- **Multica links a PR by the key in its TITLE**, so the branch should be
  `multica/<KEY>-<slug>`; the key is otherwise recovered from commit subjects,
  and failing that the PR is opened unlinked with a warning.
- **`on: push` reads the workflow file from the PUSHED BRANCH, not `main`** — so
  a branch cut from a `main` that predates the workflow never triggers it. This
  bit BET-556 minutes after the workflow landed. Self-resolving as branches move
  forward; for an older branch use
  `gh workflow run agent-branch-pr.yml -f branch=<branch>`, which runs `main`'s
  copy. Applies to any branch-triggered workflow added here.
- **The token never meets branch code (item #120).** The same fact means a
  push-triggered job runs whatever the pusher wrote, so the push only fires
  `agent-branch-pr-signal.yml` (no secret, no checkout, no permissions) and
  `agent-branch-pr.yml` runs from its completion (`workflow_run`, always loaded
  from the default branch) and checks out the default branch explicitly. The
  branch name reaches the shell only through `env`. Do not move the token or the
  script back under `on: push`; `scripts/agent-branch-pr-workflow.test.mjs`
  fails if you do.
- **The token lives in an Environment limited to `main` (item #129).** A repo
  secret is readable by any workflow file pushed to any branch (including a
  pre-#120 copy of this workflow), so the job names `environment: bundle-push`.
  The code half is done; the repository half is the OWNER's and is listed, in
  order, in the header of `agent-branch-pr.yml` (restrict the Environment to
  `main`, add the secret to it, then delete the repo-level secret). Until the
  repo-level secret is deleted the exposure is NOT closed.

**The 15-minute schedule is fiction — assume hours.** GitHub throttles cron
hard: ticks 58-202 minutes apart on 2026-08-01, and a 66-minute gap on
2026-08-02 while three finished issues sat idle. `multica-unstick.yml` therefore
also runs on `pull_request` `opened`/`ready_for_review` — an implementer
finishing merges nothing, so the merge-event trigger never fires for it and the
throttled cron was the only thing left. Paired with `MULTICA_UNSTICK_PR_GRACE_MIN`
(3 min when the issue has a live PR, vs the 30 the no-PR case still gets, since
a terminal run plus a published PR is unambiguous), a dropped hand-off now
routes in minutes. Fork PRs carry no secrets, so the job skips them. The job checks
out the default branch, never the PR merge ref, so a PR can't edit the script that
runs with `MULTICA_TOKEN` (guarded by `scripts/multica-unstick-workflow.test.mjs`).

**These are backstops, not the mechanism.** Agents are still required to hand
off explicitly (`.multica/skills/manta-pr-workflow/SKILL.md` step 10); the sweep
costs 15-30 min of wall clock. A rising rate of unsticks (grep the workflow runs,
or the `unstick_*` metadata on issues) means an agent is systematically dropping
hand-offs — fix the agent, don't lean on the sweep.

**GOTCHA — a comment on an agent-assigned issue DISPATCHES A RUN** (`kind:
"comment"` in the task-run's attribution; verified live 2026-07-27). That is why
unstick records its ledger in `unstick_last` / `unstick_action` /
`unstick_reason` METADATA rather than the audit comment it originally posted:
after a reassign the comment queued a second run of the agent it had just woken,
and before a reassign it would wake the stalled agent being routed away from.
Metadata writes are inert. Anything automated that touches an agent-assigned
issue must account for this — a "harmless status comment" is an agent run.

**A decomposition issue — one whose deliverable is other issues — has exactly
one owner.** BET-484 and BET-475 both decomposed concurrently on 2026-08-01
(two assignments, or an assignment plus a comment, fired two runs and produced
two trees a human had to diff and cancel). Such an issue has one assignee and
is never re-assigned or re-dispatched while a run is in flight; before
decomposing, check whether the children already exist and stop rather than
filing a second set. If two trees do exist, they are reconciled by a human, not
by an agent picking one — an agent must not cancel another agent's issues.

**`manta-ops` is NOT part of this.** It's an agent driven by a Multica autopilot
that has been paused since 2026-07-21, so every recovery path its instructions
describe (`manta-pm.md` cases D and E) currently routes to nobody. The CI
sweeps exist precisely so board liveness doesn't depend on an agent being
switched on.

**Useful Multica REST endpoints** (all `Bearer $MULTICA_TOKEN`; the OpenAPI
surface is undocumented, so these were mapped by proxying the CLI):

```
GET  /api/issues?workspace_id=&status=&limit=      → {issues:[…]}
GET  /api/issues/BET-N                             → issue (id, status, assignee_id, metadata)
GET  /api/issues/BET-N/task-runs?workspace_id=     → [run…]  (NOT /runs)
GET  /api/issues/BET-N/pull-requests?workspace_id= → {pull_requests:[…]}  (state: draft|open|merged|closed)
PUT  /api/issues/BET-N?workspace_id=               → {status} or {assignee_id, assignee_type}
POST /api/issues/<uuid>/rerun?workspace_id=        → re-fire the current assignment
PUT  /api/issues/<uuid>/metadata/<key>?workspace_id= → {value}
POST /api/issues/BET-N/comments?workspace_id=      → {workspace_id, content}
```

Two traps that cost real debugging time: the comments route needs `workspace_id`
on the QUERY STRING (a body-only workspace 400s) and its field is **`content`**,
not `body` — the close-on-merge workflow shipped with both wrong plus a missing
`MULTICA_TOKEN` env, so its "closed without merge" comment had never once
posted. And `metadata` is not writable through a `PUT /issues/<key>` (it returns
200 and silently discards it) — use the dedicated per-key route above.

