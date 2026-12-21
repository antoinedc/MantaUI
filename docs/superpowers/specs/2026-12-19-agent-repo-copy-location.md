# Where Manta's repository copies live, so agents can fetch from them and never write them — spec

Date: 2026-12-19 · Status: **draft r1, addendum to the agent-isolation spec (#73)** · Tracker #112 (filed by the PR A review) · For: @dev (PR A fix round), @tech-lead (PR B/C launcher lists), @reviewer
Builds on: `docs/superpowers/specs/2026-12-17-agent-command-isolation.md` r4 (branch `needs-spec-agent-shells-can-stil-3` @77ffa1947): FR-002, FR-004, FR-008, FR-009, FR-015; PR A at `needs-build-agent-shells-can-sti` @2acb8f288; review `docs/reviews/2026-12-19-review-73-pr-a-publish-fetch.md` (@8e175ba12), finding F4 (a repository setting naming an ssh program still runs under Manta's hardened git — measured).

Size: a decision plus a small contract change. Not a feature; no screen, no control.

## 1. Problem

**Story.** An agent calls the fetch tool. Manta fetches the remote into its own copy of the repository and answers with the copy's path; the agent then runs `git fetch <that path>` in its own folder. PR A puts the copy inside Manta's state folder. The isolation spec hides that whole folder from agent commands once the per-command layer is on (FR-004), so the agent's second step fails with "permission denied", and every agent that follows the guidance can no longer rebase on fresh main.

There is a second, worse problem the issue didn't name. Before the per-command layer ships (PR B alone), and on any box where it isn't on, the outer layer gives agent work **write** access to the state folder (FR-002). The copy would then be writable by agents. Manta's own fetch and push run in that copy with the owner's credentials, and a setting that names an ssh program still runs under Manta's hardened git (review F4, measured). So an agent could plant such a setting in the copy and have Manta run it as the owner on the next fetch: exactly the escape #73 exists to close. The outer layer can't carve a read-only sub-folder out of a writable one (the spec's residual (a)), so this can't be fixed by a rule; only by where the copy lives.

**Who has it.** Every box once PR B ships; every agent that fetches once PR C ships.

**How we'll know it worked.** On FR-014's test bed, with each layer on: the agent's `git fetch <copy path>` succeeds, and writing anything in any copy fails. Baseline: probe below. No metric section: this is pass/fail.

**Probe run for this spec (2026-12-19, this box, kernel 6.8, Landlock ABI 4, the r3 probe script `docs/reviews/evidence/2026-12-17-landlock-probe.py`).** A bare copy sharing objects with the project (the PR A shape), the state folder not granted, the copy granted read-only, the project read-write:
- copy at a separate top-level folder: `git fetch <copy> main` brought the new commit; `git config` in the copy → "could not lock config file … Permission denied"; listing and reading the state folder → "Permission denied";
- copy inside the state folder, only that sub-folder granted: same three results.
So the kernel side works either way; the choice is decided by the outer layer (above), not by Landlock.

## 2. Appetite

Part of PR A's open fix round: a path change, two grant lines pinned for PR B and PR C, probes. About half a day. Rules out: a new transport for fetch (bundles, a local server), per-project grants (§4), cleanup of copies for removed projects.

## 3. Scope

**In**
- The copies move to their own top-level folder next to the uploads and secrets folders, outside the state folder.
- What each layer may do with that folder (FR-112-2), pinned so PR B's and PR C's allow-lists are built against it.
- Probes for both directions (fetch works, write fails) in the isolation test sets.
- The update path, only if PR A ships before this change.

**Out**
- Neutralising network settings (ssh program, credential helper, address rewrites) on Manta's network git calls: not needed once only Manta can write the copy; the human ship path's version of it is review F4, owned by PR A's fix round.
- Hiding other projects' copies from an agent: other projects' folders stay readable to agents under r4 anyway (§4).

**Accepted limits**

| Case | What happens | Why acceptable |
|---|---|---|
| An agent reads another project's copy (branch names, commits fetched from its remote) | Readable, read-only | The same agent can read that project's own folder under r4; a per-project grant would add a contract and protect nothing extra. Revisit if project folders are ever hidden from each other. |
| A box where no layer is on (today; macOS; a kernel without Landlock) | Copies are writable by agents, as everything is | Status says "not isolated"; agents are the owner there. |
| The copy holds refs of remote branches (incl. other people's) | Visible to agents of that project | That is what fetch is for. |

## 4. Options

| | **A: own top-level folder (chosen)** | B: stay in the state folder, read-only grant of the sub-folder in layer 2 | C: in the agents' own HOME |
|---|---|---|---|
| Layer 2 (PR C) | grant read-only | grant read-only (works, probed) | writable |
| Layer 1 alone (PR B, or layer 2 off) | read-only: the outer layer lists the folder read-only | **writable**: the state folder is read-write in layer 1 and a read-only hole can't be cut | writable |
| Manta's credentialed git runs only in a repository agents can't write (FR-009) | yes, whenever any layer is on | no, until PR C, and never while layer 2 is off | never |
| "The state folder is hidden" stays a simple, testable rule | yes | no (one exception inside it) | yes |
| Cost | path change before PR A merges | none now; a hole forever | — |

C fails FR-009 outright. B fails it between PR B and PR C. A follows an existing layout: the uploads, secrets, outbox and voice folders already sit next to the state folder, and r4 already grants per folder there.

## 5. User stories

**US-1 (P1) — An agent fetches through Manta under isolation.**
Given layer 1 (and, after PR C, layer 2) is on, and the agent called the fetch tool and got a copy path,
When it runs `git fetch <copy path> <branch>` in its session folder (lead chat in the main checkout, or a job worktree),
Then the fetch succeeds and the fetched commit is available for a rebase;
And no "permission denied" on the copy, its shared objects or the copies folder.

**US-2 (P1) — An agent can't change a copy.**
Given any layer is on,
When an agent command or file tool tries to write anything under the copies folder (the copy's settings, hooks, refs, objects, the shared-objects pointer, or a new file),
Then it fails with "permission denied" (file tools: "Agent tools can't change this file: <path>");
And the copy's settings are byte-identical afterwards, and Manta's next fetch and publish behave as before.

**US-3 (P1) — The state folder stays fully hidden.**
Given layer 2 is on,
When an agent command lists or reads the state folder,
Then it fails, with no exception for the copies (they are not in it).

## 6. Requirements (amend r4; numbered for this addendum)

- **FR-112-1 Location.** The copies live in `~/.manta-agent-repos/` (one bare copy per project, named as PR A does today), created by Manta's server with owner-only permissions. The path comes from the shared state-path helpers, so the test sandbox redirects it like the uploads folder, and FR-014's canary covers it. Replaces "in its state folder" in FR-015; nothing else in FR-015 changes.
- **FR-112-2 Grants (pinned for PR B and PR C).**
  - Manta's server: read-write (it runs outside both layers).
  - Layer 1 (FR-002): the whole folder **read-only**. Added to FR-002's read-only list. The launcher grants it at opencode start, so the server creates the folder (empty) before opencode starts on every start and after the update; a missing folder at launch is created, never skipped.
  - Layer 2 (FR-004): the whole folder **read-only**. Added to FR-004 as a grant; FR-004's "Manta's whole state folder" hidden stays unqualified.
  - Agents also need read access to the objects the copy shares with their own repository; FR-004 already grants the repository's shared git folder for objects in job worktrees and the whole checkout in lead chats. No change.
- **FR-112-3 Probes.** FR-008's layer-1 and layer-2 probes add: writing a file in the copies folder fails. US-3's legitimate-work set ("fetch through Manta and rebase") runs the agent's fetch from the copy path, in a lead chat and in a job worktree, under each layer.
- **FR-112-4 Update path, only if PR A merges before this change.** On its first start after the update, Manta's server deletes the state folder's `agent-repos/` if present; nothing is carried over. Safe: a copy is a cache (the branch allow-list, remote pin and outcomes live in Manta's publish store, not in the copy), so the next fetch or publish rebuilds it. If this change lands in PR A's fix round, as recommended, no box ever has the old folder and this requirement is dropped.

## 7. Technical approach (high level)

Contract change only: the location (FR-112-1) and the grants (FR-112-2). The fetch tool's answer keeps its shape (`copyPath` now under the new folder). Error bodies of the routes are unchanged (class 2, r4 §7.2).

## 8. Libraries considered

None: a path and two allow-list entries in components r4 already chose (Landlock launcher, go-landlock). No new need.

## 9. Design

None. No screen, no control, no new message.

## 10. Risks

- **R1. Order.** If PR B ships with the outer layer granting the state folder read-write while copies are still in it, the escape in §1 is live. Mitigation: FR-112-1 lands in PR A's fix round; PR B's reviewer checks the copies folder is read-only in layer 1.
- **R2. Read-only fetch.** Measured working on Landlock ABI 4 (§1). A git version that writes into the source repository during a local fetch would break US-1; FR-112-3's probe catches it on the test bed.

## 11. Open questions

| Question | Blocking? | Recommendation |
|---|---|---|
| Land FR-112-1 in PR A's current fix round, or ship PR A as is and migrate (FR-112-4)? | No (both work) | Fix round: PR A is unmerged and already in changes-requested, so no box ever has the old folder. |

No assumptions marked: the probe and the code settle the facts used.

## 12. Hand-off

- **Goal:** agents can fetch from Manta's copy under every isolation layer, and can never write it.
- **Must keep:** FR-015's behaviour (objects shared, no full clone, Manta fetches with the owner's credentials); the fetch tool's answer shape; "the state folder is hidden" without exceptions; no user step.
- **Acceptance:** US-1 … US-3; FR-112-1 … FR-112-4 (FR-112-4 only if PR A already merged).
- **Accepted limits:** §3.
- **How to check:** PR A: unit tests for the new location through the state helpers (sandboxed). PR B/C: FR-112-3's probes on FR-014's test bed (real Ubuntu 24.04 kernel; never Freestyle VMs or this box's runner for isolation probes). Builds, typechecks and full suites run on remote VMs, never on this box.
- **Next:** @dev, in PR A's fix round; @tech-lead adds the two grant lines to PR B's and PR C's lists.
