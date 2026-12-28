# A command can only open the secrets its own conversation was given — spec

Date: 2026-12-28 · Status: **draft r1, for @tech-lead's check** · Tracker #997 · For: @tech-lead, then @dev, @reviewer
Builds on: the agent isolation spec (#73, `2026-12-17-agent-command-isolation.md` r4.1, branch `needs-spec-isolation-spec-lacks` @5a2cd4fa); its part B, built, unmerged (branch `73-pr-b-agent-isolation-layer-job_8c940333-…` @476d7dc7); `docs/reviews/2026-12-22-fix-design-settings-and-project-scope.md`; `docs/repo-notes/tool-secrets.md`.

**Relation to #73.** #73 already covers this problem, but only in its last part (C), which is not built. Part B does **not** fix it: it still lets every command open the whole secrets folder. This spec takes the secrets rule out of part C and ships it first, alone. Part C later adds rules to the same per-command step; it doesn't build a second one.

## 1. Problem

**Story.** A task in project A installs a package. The package's install script reads every file in the user's home that looks like a key and sends it away. Among them are the secrets saved for project B, for other conversations, Manta's complete secrets list, and the saved Claude and Codex logins. Manta's rules look at the text of the command (`npm install`), which names none of these files, so nothing stops it. The code itself says so: matching text "is not a security boundary".

**Who has it.** Everyone whose agents run commands on the box: tasks, chats, subagents, routines. Found by reading code; no known incident.

**How we'll know it worked.** The probe list in US-1, run as a script inside a project A task. Today every read is expected to succeed (from the code; the build records it first). Target: every read refused. **Must not get worse:** commands that use their own secrets, and ordinary work (US-2).

## 2. Appetite

Judgement call: one medium pull request, after a short tech check. That rules out:
- hiding the user's own logins (ssh keys, GitHub, cloud tools): #73 parts B and C. Hiding them stops chats from deploying, and the way round that isn't designed;
- blocking Docker, tmux or the service manager: 877 Docker and 152 service commands ran in 14 days (22 Dec review);
- any new screen, setting, question or step for the user.

## 3. Scope

**In**
- Every command an agent runs on a Linux box, and everything that command starts.
- The files that hold secrets, and the keys to Manta that would hand them out (FR-2).
- File tools in chats as well as tasks (US-3).
- Existing boxes, through the normal update.

**Out**
- Which project an older secret belongs to: #998. This spec enforces the answer the box gives; #998 corrects that answer.
- Tasks on separate machines: they get no secrets from the box.
- Terminals the user opens: they are the user.

**Accepted limits**

| Case | What happens | Why acceptable |
|---|---|---|
| Code that deliberately starts a new program through Docker, tmux or the service manager | That program is outside the lock and can read the files | Closing it breaks daily work. #73 closes it. **So this stops scripts that collect files, not an attacker who targets Manta.** Release notes must not say "isolated" |
| The user's own logins in the home folder | Still readable | #73 |
| Shared secrets | Readable by every command | That is what "shared" means. Users should keep a sensitive key at project level |
| Project plugins, tool servers, formatters and language servers that OpenCode starts itself | Not covered: they are not commands | #73 part B. The tech check says which are on by default |
| OpenCode's own database | Still readable, including conversations | Measurement scripts read it. It must not hold a secret handed through Manta; provider logins in it stay with #73 |
| macOS, or a kernel without Landlock | Commands run as today; the server log says so at start | Same as #73. Refusing to run would stop all work there |
| Names of secret files | May still be visible | Names are shown to agents today; values are what matter |
| `sudo` inside commands | Fails | The lock requires it. Five real uses in 14 days, all commands; the 22 Dec review recommended accepting it |

## 4. Options

| | Verdict |
|---|---|
| **A. A kernel lock (Landlock) on each command** | **Chosen.** No admin rights, reaches every box by update, inherited by everything the command starts. The user already chose Landlock for #73 |
| B. Wait for #73 part C | Rejected: it is the longest part and waits on part B's tests and the deploy question. The hole is open meanwhile |
| C. More text rules | Rejected: a script never shows its file names |
| D. Encrypt the stored secrets | Rejected: the key must sit where the same user can read it |
| E. Delete handed files after use | Rejected as the fix: the full list stays readable |
| F. A separate system user per project | Rejected in #73: admin rights on every box |

## 5. User stories

**US-1 (P1): a script can't open what its conversation wasn't given.**
Given a Linux box with Landlock, and projects A and B each with a secret already written to disk,
When a command of project A starts a script that tries to read, directly, through a link it made, and from a background child: B's secret; another conversation's secret; Manta's full secrets list; a saved Claude or Codex login; the box token or a backup of it; the OpenCode password, from its file or from a running process's environment,
Then every read fails with "Permission denied";
And no value appears in the output. The same holds for a chat, a task, a subagent, a routine and a command run in the background.

**US-2 (P1): normal work goes on.**
Given the same box,
When agents use a shared secret, their project's secret and their conversation's secret by the path Manta gave; run scripts that name a shared secret's existing path; install packages, run tests, commit, push; use Docker, ssh and `gh`; create a worktree; start a dev server that runs for an hour,
Then each works as today, with **unchanged secret paths**;
And a secret handed over after a dev server started is usable in the next command.

**US-3 (P1): a file tool can't be used as a detour.**
Given a script left a link in project A that points to B's secret,
When an agent opens that link with a read or search tool, or searches a folder that contains Manta's secret files,
Then it is refused: "Manta's secret files can't be opened with this tool. Use the secret in a command instead.";
And no value reaches the conversation, in chats or in tasks.

**US-4 (P1): it never fails open in silence.**
Given a kernel that has Landlock, When the lock can't be applied to a command, Then the command does not run and says "Couldn't protect your secrets for this command: <reason>. It did not run.";
Given the box can't tell which project the conversation belongs to, or doesn't answer, Then the command runs with shared secrets only, and a refused read of any other secret is followed by "Manta couldn't check which secrets this conversation may use. Try again.";
Given no Landlock, Then commands run as today and the log names the reason once per start.

**US-5 (P1): existing boxes get there by updating.**
Given a box with saved secrets, When it updates, Then the lock is on with no step for the user, every saved secret and login still works, and an interrupted update loses none of them.

## 6. Requirements

- **FR-1 One rule.** A command can open exactly the secret files that `secret_provide` would give its conversation. The box decides, from the conversation, never from the command's text. A background task keeps its narrower access.
- **FR-2 Hidden from commands:** other projects' and conversations' secret files; the full secrets list; saved account logins under the secrets folder; the box token with its backups; the OpenCode password; Manta's server-only folder. Any new file under the secrets folder is hidden unless FR-1 grants it.
- **FR-3 Subagents** also get what the conversation that started them was handed, up to and including the task or chat they belong to. A task does not get its parent chat's conversation secrets (as today).
- **FR-4** The lock covers foreground, background and `!` commands. A command with no known conversation gets shared secrets only.
- **FR-5** Secret files inside the lock are read-only to commands.
- **FR-6** File tools check the file's real location, links followed, in every conversation. If the check can't be made, the tool refuses.
- **FR-7** Today's text rules stay: they also stop honest mistakes on boxes without Landlock. Task rules must let a task use its own project's secret by the path Manta gives it; today the text rules deny the whole projects folder.
- **FR-8** Update path: automatic, repeatable, and moves a file by writing the new one before removing the old.
- **FR-9** Added time per command: median at most 50 ms over the same box before the change (#73's limit), 50 runs of `true`.

## 7. Technical approach (for @tech-lead to settle)

- **Reuse the compiled launcher from #73 part B**, with a per-command mode. Take the launcher and its release steps without turning on part B's lock around OpenCode.
- The plugin already sees each command before it starts and already asks the box about it. That is where the allowed list can come from.
- **Main difficulty.** Landlock can only allow, not exclude. Hiding a folder in the home means allowing everything beside it. So a file or folder newly made *directly in the home* may be unreadable until the next command, and a file there that is replaced during a long command is lost to it. The 22 Dec probe solved this for writing, not for reading. If US-2 can't hold because of this, come back to the spec; don't ship it broken.
- The secrets list, box token and password sit in a folder agents also need (their own skills are there). The server-only folder is the existing precedent for moving such files. Only the server's own code reads the secrets list; the token has more readers.
- `POST /api/agent/…` routes used by the plugin: error bodies are class 2 (AI tool only). No user-facing route changes.

## 8. Libraries considered

| Need | Chosen | Considered | Why rejected |
|---|---|---|---|
| Kernel lock | go-landlock v0.11.2 (10 Nov 2026, MIT, 0 advisories; deps.dev, read today), already in part B. Stars, not re-read: 380 on 18 Dec | Rust landlock 0.4.8 (library entry, 4 days old) | Equal; part B already uses Go |
| Ready-made wrapper | none | `@anthropic-ai/sandbox-runtime` 0.0.83 (Apache-2.0, 888,559 downloads a week, 7,557 stars; library entry, 11 days old) | Uses bubblewrap, which needs an admin step on Ubuntu 24.04 |

Kernel facts: a lock is inherited by children and can't be removed, only tightened; a locked process can't inspect one outside its lock ([kernel docs](https://docs.kernel.org/userspace-api/landlock.html), read today).

## 9. Design

None: no screen, control or question. The three messages above are read by agents.

## 10. Risks

1. **Ordinary commands break** because of the home folder difficulty (§7). Settle with a probe before the build.
2. **Scripts in chats that read the box token** to call Manta stop working. The tech check counts them over the last 14 days and names a Manta tool for each real use.
3. **Proof needs the right machine.** Freestyle machines and the machine this spec was written on have no Landlock (kernel 6.1), so nothing here was probed. Use #73's test bed on GitHub's Ubuntu 24.04 and 22.04 runners. It changes CI files, so the user's side pushes it.

## 11. Open questions

| Question | Blocking? | Recommendation |
|---|---|---|
| Can reads be limited beside a busy home folder without breaking US-2? | Yes, for the build | Probe on Ubuntu 24.04 first |
| Can the box token be hidden from commands now? | Yes, for the build | Yes. If a real use has no replacement, ship the rest and list the token as a limit: it lets targeted code drive Manta, not a file-collecting script |
| Build from part B's branch or copy its launcher? | No | Take only the launcher and its release steps |

Nothing needs the user: it stays within their #73 decisions (full isolation, Landlock) and adds no control. `[NEEDS CLARIFICATION: that Landlock was the user's choice comes from the lead's note on #73, not from the user's own message.]`

## 12. Hand-off

- **Goal:** a script in one project can't read another project's secrets, on every Linux box with Landlock, after a normal update.
- **Must keep:** secret paths; Docker, ssh, `gh` and deploys from chats; the user's terminals; no new control.
- **Acceptance:** US-1 to US-5, FR-1 to FR-9. Run US-1 before the change too: a probe that already fails proves nothing.
- **Accepted limits:** §3; reviewers treat them as settled.
- **How to check:** lock probes on #73's test bed only, never against a live box. Builds, typechecks and full suites on the remote VMs.
- **Next:** @tech-lead settles §7 and §11 with a probe, then @dev, then @reviewer. #73 part C drops this rule from its list once it ships.
