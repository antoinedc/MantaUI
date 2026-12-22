# Review — #73 PR A (publish / fetch through Manta, hardened git runner), round 2

Reviewed commit `1c7ade9a7` on `needs-build-agent-shells-can-sti-2` (round-2 delta over r1's `2acb8f288`: commits `de9495659`, `269b47c56`, `1c7ade9a7`, plus a merge of the r1 review branch; 14 files, +567 / −40). Full line-by-line read of the whole round-2 delta: `agentPublish.mjs`, `shipPush.mjs`, `delegate.mjs` changes, `gitHardening.mjs`, the `index.mjs` / `rpc.mjs` wiring, and all new tests.
Spec: `docs/superpowers/specs/2026-12-17-agent-command-isolation.md` r4, PR A scope.

## Verdict

**APPROVE WITH NOTES** — `1c7ade9a7`. All three r1 Blocking findings are fixed and I re-measured each one. F4 and F5 are fixed too. Full check green on Freestyle. One Should: no test checks that Ship actually uses the new safe push.

## r1 findings

| # | Status | Evidence |
|---|---|---|
| F1 jobs denied `git_publish`/`git_fetch` | Fixed | `withGitToolAllows` is added to the worktree ruleset and to approval-edited grant lists for worktree jobs. Read-only jobs and the Architect don't get it. New test in `delegateV2Jobs`. Mutation that removes the `startJobV2` line → red. |
| F2 planted hook runs as Manta | Fixed | Re-ran the r1 probe: `no_remote`, `hook ran as Manta: false`. Local paths and `file:` are refused, and every remote call carries `-c protocol.file.allow=never` (measured: `fatal: transport 'file' not allowed`). Mutations M1, M2 and M4 → red. |
| F3 agent picks the push destination | Fixed for jobs and for pinned lead chats | Re-ran the r1 pin probe with local remotes allowed: `.git` redirect → `remote_changed`, nothing pushed. New job probe: a per-worktree `remote.origin.url` is ignored (the push still goes to the project's remote), and redirecting the worktree's `.git` → `repository_changed`. Mutations M3 and M6 → red. |
| F4 Ship honours agent-set network settings | Fixed | `shipPush.mjs` pushes from a Manta-owned copy. The test plants `core.sshCommand`, `credential.helper` and `insteadOf`; none of them run. Mutation M8 → red. |
| F5 `--git-dir` hides the subcommand | Fixed | `VALUE_OPTIONS`; new test; mutation M9 → red. |

## Author's claims

- "F1–F5 fixed": held (table above).
- "Each new test seen red without its fix": held for the 9 mutations I ran. Two gaps: a mutation that reads the remote from the session's folder instead of the project's stays green, and so does one that drops the file-transport switch on the Ship push. One more mutation, the one that unwires `shipPush` from Ship, couldn't run here; no test covers that wiring (F6).
- "Full npm test 0 fail, typecheck 0 on Freestyle": held (my run: typecheck exit 0, `npm test` exit 0, 368 vitest files passed, no `not ok`).
- Disclosed: a lead chat's first-use pin is still read from its own folder until PR B. Accurate: `projectDirectory` returns null for a non-job session, so `projectDir = dir`.

## Acceptance criteria (PR A)

- US-7 publish from a lead chat: met. From a job worktree: met (F1 fixed).
- FR-016 "the project's recorded remote": met for jobs. For lead chats it is met after the first use (accepted limit until PR B).
- FR-009 / US-4 (no hook or setting-named program runs when Manta publishes or the owner ships): met for publish, fetch and Ship.
- FR-017: not in this round (D8 open).

## Findings

### F6 — Should — no test checks that Ship uses the safe push
`src/server/rpc.mjs:1272` (`{ gitPush: shipPush }`). The whole F4 fix rests on this one argument. `rpc.test.mjs`'s `forge:ship` test fails at `no_forge`, before any push. If the argument is dropped, `shipPullRequest` quietly falls back to the plain `localGitPush` in the checkout, and nothing turns red. INFERRED: I couldn't run the mutation here (`rpc.test` needs deps). grep shows no test names `shipPush` outside its own file.
**Weighing**: a refactor of `forge:ship` drops it: plausible / F4 silently comes back / one test.
**What would pass**: a test that the `forge:ship` handler passes `shipPush`, or that `buildHandlers` takes `gitPush` as a dep and the test asserts it is called.

### F7 — Note — two of the fix's lines have no test
- `agentPublish.mjs:149`: the remote is read from `projectDir`. Reading it from `dir` instead stays green, because the pin covers it once a pin exists. On a project's first publish from a job, that one line is what stops a per-worktree origin. A test with a fresh store and a `config --worktree remote.origin.url` would pin it.
- `shipPush.mjs:52`: the file-transport switch on Ship is defence in depth behind `isSafeRemoteUrl`. Removing it stays green. Low value.

### F8 — Note — Ship no longer uses the owner's per-repository push settings
Ship now pushes from `~/.manta/agent-repos/ship-*.git`. A repository-local `core.sshCommand` or `credential.helper`, and a global `includeIf "gitdir:…"` block, no longer apply. Neither does an origin that is a folder on the box (it is refused). Owners who rely on these see "push failed". INFERRED from git's config scoping (the `includeIf gitdir` rule matches the copy's own path). The box sets no per-repo credentials itself (grep). This is the trade-off FR-009 asks for, and the error is visible. It belongs in the release notes, not a fix.

## Set aside

- Lead-chat first-use pin read from the agent-writable folder: disclosed and accepted until PR B; it must be closed there.
- `jobProjectDirectory` for adopted subagent records falls back to the session's cwd (`delegate.mjs:1112`). Adoption passes the parent's folder in practice. Worktree jobs can't start subagents or jobs (the catch-all deny has no `task`/`delegate` allow).
- `ssh://localhost/…` remote reaching a local repository over the owner's own ssh: needs ssh-to-self keys; rare.
- Two Ship pushes on one checkout at the same instant share `refs/agent/<branch>` in the copy: rare and visible, a retry fixes it.
- Remote URL with embedded credentials is written into the copy's config: the copies folder is 0700 and Manta-owned; same as before.

## What I ran

- Targeted on this box: `agentPublish` 27/27, `agentGitRoute` 6/6, `gitHardening` 6/6, `gitExec` 7/7, `shipPush` 5/5.
- Mutations, each restored, `git status` clean afterwards. Red: M1 `file:` allowed, M2 absolute path allowed, M3 no `repository_changed`, M4 file transport on, M6 key from the common dir, M8 Ship without the URL check, M9 `VALUE_OPTIONS`, M10 the `startJobV2` git allows. Green: M5 remote read from `dir`, M7 Ship without the file transport switch. Couldn't run: M11 Ship wiring (no deps locally).
- Probes: the r1 probes in `docs/reviews/evidence/` (hook: refused; pin: refused with local remotes allowed). A new job probe (per-worktree origin, `.git` redirect) is described above. `git -c protocol.file.allow=never push <path>` → refused.
- Full check on a Freestyle VM (`npm ci && npm run typecheck && npm test`): typecheck exit 0, `npm test` exit 0.
