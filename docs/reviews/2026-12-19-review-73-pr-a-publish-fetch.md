# Review — #73 PR A (publish / fetch through Manta, hardened git runner), round 1

Reviewed commit `2acb8f288` on `needs-build-agent-shells-can-sti` (4 commits over merge-base `d5fec20ca`, 30 files, +1239 / −31).
Spec: `docs/superpowers/specs/2026-12-17-agent-command-isolation.md` r4 (branch `needs-spec-agent-shells-can-stil-3`), PR A scope (§2): FR-009, FR-015, FR-016, US-7, guidance; FR-017 waits on D8.
Full line-by-line read: `agentPublish.mjs`, `agentGitRoute.mjs`, `gitHardening.mjs`, the plugin tool `git.ts`, the `index.mjs` wiring, `delegate.mjs` changes, every hardened call site, GUIDANCE.md. Tests read, not every assertion line: `agentPublish.test.mjs`, `gitHardening.test.mjs`, `agentGitRoute.test.mjs`, `git-tools.test.mjs`.

## Verdict

**CHANGES REQUESTED** — `2acb8f288`. The publish engine is careful and well tested, but (1) every worktree job's permission rules deny the two new tools, so the job path US-7 targets can't use them, and (2) the push destination and the "no hook runs" guarantee both rest on settings the agent itself writes (measured).

## Author's claims

| Claim | Held? | Evidence |
|---|---|---|
| Hardened git runner on every box git call (FR-009) | Partly | All `execFile/spawn("git")` and `tmux.run("git")` sites go through `hardenGitArgs` (grep). Not covered: the knowledge writer's simple-git (disclosed), and network settings (`core.sshCommand`, `credential.helper`) on the human ship push in the agent's checkout — measured, F4. |
| Publish/fetch through a Manta-owned bare copy, allow-list, ff-only, draft-only | Held for the rules; see F2/F3 for who picks the destination | 21/21 `agentPublish` tests pass; mutations of the allow-list, remote pin, "nothing new" and `draft: true` lines each turn a test red. |
| Verified routes `POST /api/agent/publish|fetch` | Held | `agentGitRoute` 6/6; removing the `refuseUnverifiedCall` return turns 2 tests red; route sits behind the auth gate; class-2 marker present. |
| Job prompt + GUIDANCE moved to the tools | Text held; tools unusable by jobs (F1) | `delegate.test` / `delegateV2Jobs.test` assert the text; the worktree ruleset grants neither tool. |
| typecheck and full `npm test` green on a Freestyle VM | Held | Re-run on a Freestyle VM: both exit 0, 0 failures. |
| NOT done: FR-017, P2 pr-status, FR-013 text, PRs B/C; filters not neutralised; ship push from the agent checkout; knowledge writer not moved | Accurate | Confirmed by reading. |

## Acceptance criteria (PR A part)

- **US-7 publish (lead chat)**: met — new branch pushed, draft PR, refusals with the spec's words (tests + mutations).
- **US-7 publish (job worktree)**: not met — F1.
- **US-7 "never the default branch, only branches it created"**: met for the remote Manta reads; the remote itself is agent-chosen — F3.
- **FR-015 copy + fetch**: met (alternates, no clone; fetch test brings remote work to the agent through the copy path). Layer-2 conflict filed as #112.
- **FR-016 "pushes … to the project's recorded remote"**: partial — F3.
- **FR-009 / US-4 (no hook or setting-named program runs as the owner when Manta publishes)**: not met — F2 (publish), F4 (ship push).
- **FR-017 merge**: not in this round (D8 open) — not checked.

## Findings

### F1 — Blocking — jobs can't call `git_publish` / `git_fetch`
`src/server/delegate.mjs:686-698` (`WORKTREE_AGENT_GRANTS` / `buildWorktreeAgentRuleset`). A worktree job's ruleset starts with a catch-all `{permission:"*", pattern:"**", action:"deny"}` and lists the tools it allows (bash, edit, read, web, `progress_report`, plus research/tracker/request tools added elsewhere). Neither new tool is added anywhere, yet the job prompt now tells every job to use them (`delegate.mjs:388,393`). Plugin tools are gated by name under this ruleset — that is why `progress_report` and the research tools have explicit allows.
Path: any background job in a worktree calls `git_publish` → denied. INFERRED (from the ruleset code and the explicit allows other plugin tools need; no job launched).
**Weighing**: every job that publishes / severe for the feature (the main US-7 path doesn't work, and the job is told not to use `git push`) / two allow entries + one test.
**What would pass**: allow both tools in the worktree job ruleset (not in read-only jobs), with a test on `buildWorktreeAgentRuleset` and the specialist ruleset.

### F2 — Blocking — a publish runs a hook the agent planted, as Manta
`src/server/agentPublish.mjs:64-70` (`isSafeRemoteUrl` accepts any absolute path) with `:110` (remote read from the agent's own repository settings). The agent sets `origin` to a local repository it can write and puts a `pre-receive` hook there; `git_publish` pushes to it from Manta's server, and git's local transport runs the target's hooks — the `-c core.hooksPath=/dev/null` hardening only reaches the pushing process.
MEASURED: `docs/reviews/evidence/2026-12-19-73-pr-a-probe-local-remote-hook.mjs` → `{"ok":true,…}` and `hook ran as Manta: true uid=1000(dev)`.
Spec: US-4 "When Manta later … publishes … Then no hook or setting-named program runs as the owner"; §7.1 "Manta's own server keeps the full view". After PR B this is a way out of layer 1.
**Weighing**: needs a deliberate (prompt-injected) agent; no new power today since agents still run as the owner, but it breaks the boundary PR B relies on / code execution outside the sandbox / small fix.
**What would pass**: refuse local-path (and `file://`) remotes in `isSafeRemoteUrl`, and pass `-c protocol.file.allow=never` on the copy's network calls (the tests can inject a local-remote allowance). The copy's own fetch from the agent repository stays allowed.

### F3 — Blocking — the agent chooses where Manta pushes with the owner's credentials
`src/server/agentPublish.mjs:99-116, 131-141`. The remote comes from `git remote get-url origin` in the session's folder, and the pin that should stop a change (`remote_changed`) is keyed on the real path of that folder's git directory and recorded on first use. The agent writes both: it can point `origin` anywhere before the first publish, or later replace its folder's `.git` with a link to a fresh repository, which gives a new key and a new first use.
MEASURED: `docs/reviews/evidence/2026-12-19-73-pr-a-probe-remote-pin-bypass.mjs` → 1st publish ok, `origin` changed → `remote_changed`, `.git` redirected → `ok:true`, and `agent/two` now exists in the other repository.
Spec: FR-016 "pushes from the copy to the project's recorded remote"; D1. With PR B this turns `git_publish` into "push a new branch to any repository the owner can write", and new branches can run CI with that repository's secrets (filed #113).
**Weighing**: deliberate agent; no new power until PR B / owner-credential push into any repository, silent / moderate: the pin must be keyed on the project Manta knows (its folder or the job's source repository), not the agent's git dir, and recorded from a source the agent didn't write. The allow-list state shape ships now, so changing it later means a migration.
**What would pass**: key the copy, the pin and the allow-list on the Manta-known project; refuse when the session's remote differs from the pinned one; a test that redirects `.git` and is refused.

### F4 — Should (security, lowered) — the human ship push runs agent-written network settings
`src/server/local.mjs:667` (ship push, run in the agent's checkout) with `gitHardening.mjs:13`. `core.hooksPath` and `core.fsmonitor` are neutralised, but `core.sshCommand`, `credential.helper`, `url.*.insteadOf` and `include.path` in the repository's settings still apply. MEASURED: a hardened `git push` in a repository with `core.sshCommand` set ran that command (`sshCommand ran under hardened push: true`).
Spec: FR-009 "Network git (fetch, push) never runs in an agent-writable repository"; US-4 lists the credential helper and ssh command. Disclosed by @dev as a gap.
**Weighing**: needs a deliberate agent plus the owner clicking Ship / owner-level code execution once PR B is on / moderate (route the ship push through the copy like publish, or pass the network settings explicitly).
Lowered: no new power until PR B; it must land before PR B.
**What would pass**: the ship push goes through the Manta-owned copy (it already reuses `forge*`), or is pinned with `-c core.sshCommand= -c credential.helper= …` plus `GIT_CONFIG_NOSYSTEM`-style isolation of repository config, with a planted-setting test like the existing US-4 guard.

### F5 — Note — `--git-dir <path>` hides the subcommand from the diff hardening
`src/server/gitHardening.mjs:18-30`: `subcommandIndex` skips the values of `-C`/`-c` only, so `["--git-dir", X, "log", …]` reads X as the subcommand and adds no `--no-ext-diff --no-textconv`. No caller runs diff/log/show this way on an agent-written repository today (the copy's `log --format=%s` doesn't diff). `src/server/knowledge/outwardPatterns.mjs:210` already skips `--git-dir`, `--work-tree` and `--namespace`.
**Weighing**: latent / none today / one line. **What would pass**: skip those options' values too, with a test.

Non-blocking items left out: 2 (see Set aside).

## Set aside

- Store read-modify-write is not serialised across projects (`agentPublish.mjs:87-96, 216-218`): two publishes within the same millisecond window can drop an allow-list entry → the next publish of that branch is refused; rare, visible, recoverable by a new branch. Note-level, not listed above.
- `jobAllowsPr` answers "yes" for a job's subagent session (no job record of its own): the flag is advisory until PR B per spec; mention for PR B.
- `isSafeRemoteUrl` rejects `host:path` without a user (`github.com:o/r`): rare; refusal is clear.
- New agent branch names like `production` that trigger deploys: within the spec's allow-list design.
- An agent's own `objects/info/alternates` makes Manta read objects from paths the agent names: needs object ids from hidden repositories; too contrived.
- `commit.gpgsign`/`gpg.program`: Manta never runs `git commit` in an agent repository (`commit-tree` doesn't sign; measured, not triggered).
- Copy folder hidden by layer 2 (FR-004 vs FR-015): spec conflict, filed #112.

## What I ran

- Targeted (on this box, no deps needed): `agentPublish` 21/21, `agentGitRoute` 6/6, `gitHardening` 5/5, `gitExec` 7/7 pass.
- Mutations (each restored, `git status` clean after): allow-list check, remote pin, "nothing new" check, `draft: true`, `--no-textconv`, `jobAllowsPr`, the call verification — all turned tests red.
- Probes: `docs/reviews/evidence/2026-12-19-73-pr-a-probe-*.mjs`, plus one-off hardened `git push` (sshCommand) and `commit`/`commit-tree` (gpg.program) checks in `/tmp/opencode`.
- Full check (`npm ci && npm run typecheck && npm test`) on a Freestyle VM: typecheck exit 0; `npm test` exit 0 (node:test 11,174 tests: 11,111 pass, 0 fail, 63 skipped; vitest part passed). Claim "typecheck and full npm test green" held.
- Research: GitHub Actions secrets on same-repo push (docs, fetched 2026-12-19; library entry saved); library entry on the OAuth `workflow` scope (1 day old) read.
