# Merging on GitLab: name the unmet rule, don't end a wait early — spec

Status: ready to build (tracker #410). Small fix, so a short spec. Server only: no screen, no new control.
Builds on: `git_merge` (#2153, follow-ups in #2160), fix design `docs/reviews/2026-12-22-fix-design-settings-and-project-scope.md`, brief 3.

## 1. Problem

A chat asks Manta to merge a GitLab merge request once its checks pass. Three things go wrong today. Nothing is ever merged wrongly.

1. **The reason is missing.** A reviewer asked for changes, or another merge request must go first, and the chat only hears "not mergeable". Neither the chat nor the user knows what to fix without opening GitLab.
2. **The wait ends too early.** Just after a push, GitLab can still be syncing approvals, or still show the previous commit's pipeline. Manta takes that as a final answer and gives up on a merge that would have been ready minutes later.
3. **A chat is never told** (GitHub too). Chat A waits for a merge. Chat B asks about a newer commit. A's request is dropped; if B's merge happens at once or is refused, A hears nothing and keeps waiting.

Reproduced on main `5effcc3c` with the review's probes. **C, G, H and I fail.** The item lists D instead of C, but D (a wait older than 6 hours) already passes; C is the forgotten chat.

**How we'll know it worked:** the acceptance criteria below pass. No usage metric: we have no count of GitLab merges through Manta.
**Must not get worse:** nothing merges that is refused today; projects with merged results pipelines still merge.

## 2. Scope

One small PR. That rules out new GitLab requests, new settings and changes to GitHub's rules.

**Out**
- Merging past a missing approval on GitLab. The user's "merge with your rights" choice stays GitHub only; GitLab documents no way to do it.
- Probe J (a raw merge command naming another repository). A separate rule, not part of this item.

**Accepted limits**

| Case | What happens | Why that's fine |
|---|---|---|
| Several rules unmet | Only the first is named | GitLab reports one at a time |
| External status checks, or a security policy's pipelines, still running | Refused by name, not waited for | GitLab's status doesn't say running or failed; the chat can ask again. Telling them apart needs extra requests |
| Merged results pipeline of an older commit that failed, before GitLab starts the new one | The wait ends as "failed", as today | Its commit is a temporary one, so its age can't be read from this answer; the chat can ask again |

## 3. Requirements

**FR-001 Name the rule.** Each GitLab status below gives these words, in the chat's answer and wherever the app already shows why a merge request can't merge.

| GitLab status | Words |
|---|---|
| `requested_changes` | changes requested by a reviewer |
| `merge_request_blocked` | blocked by another merge request |
| `status_checks_must_pass` | external status checks haven't passed |
| `security_policy_violations` | a security policy isn't satisfied |
| `security_policy_pipeline_check` | a security policy needs every pipeline of this commit to pass |
| `locked_paths` | changes files locked by another user |
| `locked_lfs_files` | changes LFS files locked by another user |
| `jira_association_missing` | no Jira issue in the title or description |
| `missing_linked_work_item` | no linked work item |
| `merge_time` | outside its allowed merge time |
| `title_regex` | the title doesn't match the project's required format |
| `commits_status` | the source branch is missing or has no commits |
| `draft_status` | draft |
| `not_open` | not open |
| any other value | GitLab reports "<value>" |

- Existing words stay, including "approval required" and "unresolved discussions".
- Never use exactly "review required": that text starts "review requested" automations.
- An older GitLab that sends no detailed status keeps "not mergeable".

**FR-002 Approvals syncing is "not known yet".** `approvals_syncing` is treated like `checking`: a wait goes on, and a direct call is refused as not ready yet, with today's advice to wait.

**FR-003 Only this commit's pipeline counts,** when the project requires pipelines to succeed:
- a. A pipeline of another commit counts as **not reported yet**, whether it passed or failed.
- b. A merged results or merge train pipeline (ref `refs/merge-requests/<number>/merge` or `/train`) runs on a temporary commit. **Never reject it for its commit id.**
- c. If the pipeline reads "passed" but GitLab's status is `ci_must_pass` or `ci_still_running`, it is **pending**: GitLab isn't counting it.
- d. If the pipeline reads "failed" but GitLab's status is `ci_still_running`, it is **pending**: a new one is starting.

**FR-004 A replaced request ends with one message** (GitHub and GitLab). When a newer head commit is accepted for the same pull request, the old request ends at once, before the new one is handled:
- Every waiting chat except the one asking now gets: "Manta has not merged pull request #7 “…” of acme/widget: a newer commit, bbbbbbb, was asked for in another chat, so this request ended. If you still need it merged, check that commit and ask again with it."
- Those chats don't follow the new request. Today they sometimes do, and get a result for a commit they never checked.
- The old card is still taken down, and its yes never applies to the new commit.
- Delivery uses the existing path for ended requests (retried for up to 24 hours).

Unchanged: the 6-hour limit, the merge setting being read again before merging, the commit and target-branch checks, routes and stored data. It reaches existing boxes with the normal server update; there is no migration or manual step.

## 4. Acceptance criteria

**US-1 (P1) The chat learns which rule is unmet**
1. Given each status in FR-001, when a chat asks to merge, then the refusal contains its words and nothing is merged.
2. Given an unknown status `brand_new_rule`, then the refusal contains `GitLab reports "brand_new_rule"`.

**US-2 (P1) A wait survives GitLab catching up** (chat asked to wait for checks)
1. Given approvals are syncing, when a pass runs, then the request is kept, nothing is merged and no message is posted. When GitLab then says mergeable, it merges once and posts one message. When it says `not_approved` instead, it ends with "approval required".
2. Given pipelines must succeed and GitLab shows an older commit's pipeline, passed or failed, with `ci_must_pass`, then the request is kept, no merge is sent to GitLab and no message is posted. When this commit's pipeline passes, it merges. When it fails, the wait ends and names the pipeline.
3. Given a merged results pipeline that passed, with a commit id different from the head, and status `mergeable`, then it merges. (Works today; must keep working.)
4. Given the same pipeline with `ci_must_pass`, then the request is kept and no merge is sent.
5. Given a failed merged results pipeline with `ci_still_running`, then the request is kept.
6. Given a state in 1, 2, 4 or 5 lasts 6 hours, then the wait ends with one message, as today.

**US-3 (P2) A replaced request is reported** (GitHub and GitLab)
1. Given chat A waits, or has a card open, for the old commit, when chat B asks for the new head, then A gets exactly one message, the FR-004 text. This holds whether B's request merges at once, waits, puts up a card, or is refused because checks are still running.
2. After that, A gets nothing about B's request; B gets its own result once.
3. Given the same chat asks for the newer commit itself, then it gets no extra message; the tool's answer is enough.
4. Given B asks for the **same** commit, then both chats get the result, as today.

## 5. How GitLab behaves (checked 2026-12-24)

- [Documented status values](https://docs.gitlab.com/api/merge_requests/#merge-status). `missing_linked_work_item` is only in [GitLab's source](https://gitlab.com/gitlab-org/gitlab/-/raw/master/app/graphql/types/merge_requests/detailed_merge_status_enum.rb), hence the "any other value" row.
- [Status order](https://gitlab.com/gitlab-org/gitlab/-/raw/master/app/services/merge_requests/mergeability/detailed_merge_status_service.rb): the first unmet rule is returned, and a pipeline status only when every other rule is met. `approvals_syncing` replaces `not_approved` while the approval is only temporarily missing.
- [Which pipeline counts](https://gitlab.com/gitlab-org/gitlab/-/raw/master/app/models/merge_request.rb) (`diff_head_pipeline`): GitLab ignores a head pipeline that isn't for the current commit, but its API still returns it. That is the cause of probe I.
- [Merged results pipelines](https://docs.gitlab.com/ci/pipelines/merged_results_pipelines/) run on a commit that is in neither branch. Comparing commit ids alone would leave these projects waiting 6 hours and never merging.

This was read from GitLab's docs and source and tested against a fake GitLab, not a live project.

**Libraries considered**

| Need | Chosen | Considered | Why rejected |
|---|---|---|---|
| Read GitLab's merge status | The existing GitLab adapter, no new dependency | `@gitbeaker/rest` 44.1.10 (2026-11-21), MIT, no advisories; downloads and stars not fetched | It is an API client. The gap is what a status means to Manta, which it doesn't decide |

## 6. Hand-off to @dev

- **Where:** `src/server/forge/gitlab.mjs` (status words, merge gate) and `src/server/agentMerge.mjs` (replaced request, and its header comment).
- **Tests:** turn C, G, H and I from `docs/reviews/evidence/2026-12-22-git-merge-review/probe.test.mjs` (branch `review-pr-2153-merges-from-chats`) into product tests, and add the criteria above. The probe's G checks only that "not mergeable" is gone; check the exact words.
- **Fixtures:** in `mergeGate.test.mjs`, several GitLab pipelines have no commit id. GitLab always sends one, so add it there instead of loosening FR-003.
- **Checks:** single test files with `npm run test:file -- <path>`; the full typecheck and suite on the remote VMs, once at the end.
- **Biggest risk:** breaking merged results pipelines (US-2.3 guards it).

Open questions: none blocking.
