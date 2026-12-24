# Agent publish never pushes CI configuration changes — spec

Date: 2026-12-19 · Status: **draft r1, ready for build as part of PR A round 2** of the agent-isolation work · Tracker #113 (child of #73) · For: @dev (PR A), @reviewer
Builds on: the agent-isolation spec `docs/superpowers/specs/2026-12-17-agent-command-isolation.md` r4 (branch `needs-spec-agent-shells-can-stil-3`), its FR-016 (publish through Manta), §3 accepted limits and §7.2 contract; review r1 of PR A `docs/reviews/2026-12-19-review-73-pr-a-publish-fetch.md` (branch `needs-review-agent-shells-can-st`), which filed this. This spec **amends FR-016 and §7.2** of that spec; nothing else there changes.

## 1. Problem

**Story.** The owner leaves a background job running overnight. A web page or file the agent reads tells it to "add a CI step". After PR B the agent can no longer see the owner's git or cloud credentials, so it does the next best thing: it commits a new workflow file that prints the repository's secrets to an outside address, and publishes its branch through Manta. Manta pushes the new branch with the owner's credentials. On GitHub a branch push runs the workflow files **of the pushed commit, including ones that are not on the default branch**, with the repository's secrets and a write-capable token; the draft pull request Manta then opens runs them again. The owner's deploy keys and cloud tokens are gone before anyone looks. GitLab and the other CI services behave the same way for secrets that aren't restricted to protected branches.

Today (before PR B) this is no worse than what an agent can already do with the owner's credentials. After PR B, Manta's publish becomes the **only** way an agent's work leaves the box, so it is exactly the hole that would remain.

**Who has it.** Every box owner whose repositories have CI secrets (deploy keys, cloud tokens, package-publish tokens) and who lets agents publish. This repository is one: its release workflows hold a production SSH key and its agent-branch workflow holds an admin-owned token.

**How we'll know it worked.**

| | Measure | Baseline | Target |
|---|---|---|---|
| Outcome | Probe on the test bed: an agent branch that adds, edits, renames or deletes any file under the CI paths (§6) is published | Published today (PR A @2acb8f288) | Refused with `ci_config_changed` naming the paths; nothing pushed; no pull request |
| Guardrail | Agent branches that don't touch CI paths, including ones that merged or rebased onto a newer default branch that changed CI files | Published | Still published |
| Signal | `ci_config_changed` refusals per week, in the publish outcome record FR-016 already keeps | none (new) | Reported with the other refusal reasons; no threshold. In this repository 2 of 186 commits on main in the last 3 months touched `.github/` (git log, 2026-12-19), so a high count means agents are attempting CI changes and is worth a look |

## 2. Appetite

**About one dev-day**, inside PR A round 2 (it must ship before PR B hides the owner's credentials). One extra check in the publish path, one error code, one guidance paragraph, tests.

That rules out:
- reading or understanding the project's CI configuration (which workflows run on which branches, which use secrets);
- pushing agent branches to a fork or a second account;
- changing anything in the owner's forge settings;
- any new screen, setting or control (none approved).

## 3. Scope

**In**
- Publish refuses when the commit being pushed has CI configuration that differs from the default branch it builds on (FR-101).
- The refusal tells the agent what to do instead; guidance says agents don't publish CI changes.
- The same rule for every publish: background jobs and lead chats.

**Out (no-gos)**
- An owner override or "allow CI changes for this job" option: it would be a new control; not approved.
- Checking the owner's own Ship action: the owner pressing Ship is the owner's push.
- Fixing this repository's own workflows: filed as #120 (see §8).

**Accepted limits**

| Case | What happens | Why acceptable |
|---|---|---|
| **Indirect route:** an existing workflow on the default branch runs branch code (a script it calls, package scripts, tests, a build) in a job that has secrets or a write token, on push or pull request | Not detected; the agent's branch code runs with those secrets | Manta can't tell which files a CI job executes; deciding needs the forge's own controls. The owner's containment is forge-side: GitHub environment secrets limited to chosen branches (private repositories need GitHub Pro, Team or Enterprise), GitLab protected variables. **Open question Q1: the user decides whether this is acceptable under D1.** This repository has such a workflow today (§8). |
| A project whose CI configuration lives outside the fixed paths (GitLab's custom CI file setting, a file pulled in from another path) | Not detected | Rare; same class as the indirect route. |
| An agent legitimately needs a CI change (new check, version bump) | Refused; the agent reports the change and the owner pushes it from their own terminal or with Ship | 2 of 186 commits in 3 months in this repository; CI is where the secrets are. |
| A branch based on an older default branch whose CI files changed since | Published (its CI files equal those of the commit it branched from) | Those files were once on the default branch; refusing would force a rebase for no gain. |
| CI paths spelled with different letter case (`.GitHub/`) | Not matched | The forges look for the exact path; a differently cased folder isn't run. |

## 4. Options

| | **A: refuse CI-path changes at publish (chosen)** | B: name it as an accepted limit only | C: publish agent branches to a fork | D: push with a forge token lacking the workflow permission |
|---|---|---|---|---|
| Closes the one-step route (new workflow file) | yes, every forge | no | yes | GitHub only, and only when Manta's own sign-in is the push credential |
| Closes the indirect route | no (accepted limit) | no | yes (fork runs get no secrets) | no |
| Works for a single-account owner | yes | yes | **no**: GitHub doesn't let an account fork its own repository | partly: boxes signed in through `gh` usually have the permission |
| Cost | ~1 day | none | weeks + a second account per owner | ~2 days, uneven protection |

A is chosen: it closes the route an agent can take with no knowledge of the project, on every forge, at almost no cost to legitimate work. C is the only full fix but needs a second account per owner; recorded for the user (Q1). The requested choice "refuse or name as limit" is answered as: **refuse the direct route, name the indirect route as a limit**.

## 5. User stories

**US-1 (P1) — A branch that changes CI configuration is not published.**
Given a project whose remote is on GitHub or GitLab, and an agent branch whose latest commit adds, edits, renames, deletes or changes the type (file, link, folder) of anything under the CI paths compared with the default branch it builds on,
When the agent calls the publish tool,
Then the tool answers `ci_config_changed` with the changed paths and the message "Manta won't publish changes to CI configuration (<paths>): CI runs a pushed branch's own configuration with the repository's secrets. Undo those changes to publish the rest, and tell the user which CI change you need; they push it themselves.";
And nothing is pushed, no pull request is opened, and the branch is not added to the allow-list;
And the refusal is recorded with the session like every other publish outcome.

**US-2 (P1) — Branches that don't touch CI still publish.**
Given an agent branch whose CI paths are identical to those of the commit it branched from on the default branch (including a branch that merged or rebased onto a newer default branch that itself changed CI files),
When the agent publishes,
Then it is pushed and the draft pull request is opened exactly as before this change.

**US-3 (P1) — Every publish is checked, not only the first.**
Given a branch published earlier without CI changes,
When the agent adds a CI change and publishes again,
Then the second publish is refused as in US-1 and the remote branch keeps its earlier commit.

**US-4 (P2) — Guidance.** Given an agent reading Manta's guidance on publishing, Then it says CI configuration changes can't be published by agents and how to hand them to the user.

## 6. Requirements

- **FR-101** Before pushing, Manta compares the CI paths in the commit to be pushed against the same paths in the newest commit of the remote's freshly fetched default branch's own first-parent line that the pushed commit contains (or, when it contains none, against the default branch's tip). The comparison point is taken only from the first-parent line, not from any merge base: a merged side branch can hold a workflow it added and then removed, so a later branch built on that merge commit must not be measured against it. Any difference — content, mode, link, added, removed — refuses the publish with `ci_config_changed`. The comparison runs in Manta's own copy (FR-015), never in the agent's repository.
- **FR-102** The CI paths are a fixed list, the same for every forge (judgement call: the CI services a box owner is likely to use; extending it is a one-line change):
  `.github/` (the whole folder: workflows, local actions and the scripts workflows call), `.gitlab-ci.yml`, `.gitlab/`, `.gitea/`, `.forgejo/`, `.circleci/`, `.buildkite/`, `.woodpecker/`, `.woodpecker.yml`, `.drone.yml`, `.travis.yml`, `Jenkinsfile`, `azure-pipelines.yml`, `bitbucket-pipelines.yml`, `codemagic.yaml` (this repository builds and signs its iOS and Mac apps on Codemagic, which runs the source branch's `codemagic.yaml` on a webhook build).
- **FR-103** The refusal comes before any push or pull-request call and leaves the allow-list unchanged.
- **FR-104** The guidance on publishing (the Manta tools section of `docs/opencode-tools/GUIDANCE.md`, with its history step) and the publish tool's description say agents can't publish CI configuration changes and should report them to the user instead.
- **FR-105** The publish outcome record counts `ci_config_changed` like the other refusal reasons (for §1's signal; no new store).

## 7. Technical approach (high level)

- Lives in the publish path built in PR A, after the branch rules and before the push; it reuses the default-branch fetch the publish already does into Manta's copy.
- **Contract change to §7.2 of the isolation spec** (`POST /api/agent/publish`): new error `ci_config_changed`; body `{ok:false, error:"ci_config_changed", message, paths:[string]}` (paths as git prints them, at most 20, then `"…and N more"`). **Class 2** (BET-1460): only the AI tool reads it; the message is the US-1 text.
- Update path: none needed; it ships in the server and plugin through the normal update.
- Tests (server, no live forge): a branch adding `.github/workflows/x.yml` is refused; editing `.github/scripts/x.sh`, deleting `.gitlab-ci.yml`, replacing `.github` with a link — refused; a branch merged with a newer default branch that changed CI — published; an orphan branch with a workflow — refused; a second publish adding a workflow — refused, remote unchanged.
- Builds, typechecks and full suites run on the remote VMs, never on this box.

## 8. Risks and related findings

- **R1. The indirect route is real in this repository.** `agent-branch-pr.yml` runs on any push to `agent/**` or `multica/**` and runs `scripts/agent-branch-pr.mjs` **from the pushed branch** with an admin-owned token in its environment. An agent that names its branch `agent/x` and edits that script (outside every CI path) gets the token. FR-101 doesn't stop this; the workflow must run the default branch's copy of the script, or move the token behind a branch-restricted environment. Filed as #120.
- **R2. Manta's own GitHub sign-in is handed to every agent.** The "Connect GitHub" device sign-in is stored as the shared secret `GITHUB_TOKEN` (repository-wide access to all the owner's repositories), and shared secrets are given to every agent. With it an agent can push and open pull requests directly, bypassing publish and this check entirely, before and after PR B. Filed as #119; it needs a decision before PR B, or D1 doesn't hold on GitHub boxes.
- **R3. False refusals.** If agents in other projects edit CI more often than here, the signal shows it; the remedy is the user pushing those changes, not an override.

## 9. Open questions

| Question | Blocking? | Recommendation |
|---|---|---|
| Q1: Under D1, is the indirect route (existing CI running branch code with secrets) an acceptable limit, contained by the owner's forge settings, or should agent branches go to a fork (a second account per owner, weeks)? | No: FR-101 ships either way | Accept it as a limit for now; the lead tells the owner once which of their repositories give branch pushes secrets. Revisit if the owner wants a fork-based flow. |

## 10. Libraries considered

| Need | Chosen | Considered | Why |
|---|---|---|---|
| Compare paths between two commits | git itself, through the hardened git runner PR A already uses | simple-git 4.1.0 / isomorphic-git 1.45.1 (research library entry "Node git libraries…", 14 days old) | One tree comparison; the project already runs git through its own hardened runner, and a second git path would bypass that hardening. |

## 11. Hand-off

- **Goal:** Manta's publish never pushes an agent branch whose CI configuration differs from the default branch's, on any forge.
- **Where:** PR A round 2 of #73 (branch `needs-build-agent-shells-can-sti`), before PR B.
- **Must keep:** every PR A rule and message; branches without CI changes publish as before; no new control or setting.
- **Acceptance:** US-1 … US-4; FR-101 … FR-105; §1 outcome and guardrail.
- **Accepted limits:** §3 (notably the indirect route, pending Q1).
- **Research:** research library "GitHub Actions: secrets exposed to workflows run by a branch push within the repository" (saved 2026-12-19): GitHub docs, events that trigger workflows ("This includes workflows that are not merged into the default branch"), deployments and environments (environment secrets; private repositories need a paid plan); GitLab docs, CI/CD variables (protected variables).
- **How to check:** the server tests in §7 on a remote VM; the reviewer repeats the §1 probe with a real push to a scratch repository.
