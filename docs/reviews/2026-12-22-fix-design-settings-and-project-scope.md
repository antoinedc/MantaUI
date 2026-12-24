# Fix design: Manta follows the user's settings, and a project chat stays in its project (2026-12-22)

Reviewed: `origin/main` @ f536a6418, read-only history of this box (8 to 22 Dec), the agent isolation spec (#73, branch `needs-spec-isolation-spec-lacks` @ 5a2cd4fae).
Choice: put both rules where the box itself acts (its tools, its question check, the start of each command), reusing the settle check, the lead classification and the #73 work. No new setting, no per-project setting, no new layer.
Built elsewhere, not covered here: pull requests in Ready follow the merge setting (#378).
Tracked as #379. **Where it stands: section 8** (24 Dec). Section 8 wins where it differs from the briefs.

## 1. What went wrong, by cause

The user's settings on this box are: change code, hand off and merge = Auto; everything else = Tell me. Nothing is on Ask or Never (read from the policy key stored on 315 of 328 task records).

**Cause A (CONFIRMED): the settings are data for the tasks and for one question check, and only text for everything else.** The lead's chat gets them as a paragraph in its instructions (`autonomy.renderPolicy`). Nothing checks what it then asks, shows or does.

**Cause B (CONFIRMED): a project chat's project is only a default.** `agent_handoff` takes any `project` (`agents.mjs:2935-3040`, added on purpose on 30 Nov in #1801, "from any chat"), the tracker lets a turn the user typed change any project's items (`tracker/engine.mjs:311-326`), and the shell holds the owner's GitHub login for every repository.

The incident is not a one-off:

- **Seven Manta pull requests were merged from other projects' chats in three days:** #2005, #2025, #2026, #2108, #2138 and #2142 from Leasebot, #2022 from Ronda. #2138 used the switch that skips required checks.
- 13 handoffs from project chats named another project; 11 started. All 13 went to Manta. In 39 other handoffs the chat named its own project, and 2,303 named none.
- **The box's own question check approved one of them.** On 22 Dec 06:29 it settled "Should Manta move this item to the Manta project so a build there can apply the tested fix (this job could not change Manta's code)?" as allowed by the settings. That became #2108. So telling chats to behave would not have been enough: the box said yes.

## 2. Part A: every place, and whether it obeys the settings

"Code" = the box decides. "Text" = the model is asked to.

### Where Manta takes the user's attention

| Place | Obeys the settings? | By | Recent case |
|---|---|---|---|
| Ready: pull requests | No | nothing | 9 of 20 recorded pull requests were put in Ready (20 to 22 Dec) with merge on Auto. Being fixed (#378) |
| Ready: `deliver` | Not applicable: something made to read. No delivered link was a pull request in 14 days | - | - |
| Ready: routine reports | Only the routine's own notify choice | code | 32 reports. On 13 and 14 Dec the Ronda pulse waited for an OK to send a draft; sending is on Tell me |
| Needs you: tracker holds | **Yes** | code (`tracker/settle.mjs`) | Works: in 10 days Manta settled 84, the user answered 87 |
| Needs you: a card with one question | **Yes** | code (`settleCaptured.mjs`) | Works: 25 settled since 16 Dec |
| Needs you: a card with several questions, or "pick several" | **No.** Never checked, left to the user | code gap (`settleCaptured.mjs:24-26`) | 65 of 155 cards since 16 Dec, holding 200 of 290 questions. On 4 of them, 5 questions were plain go-aheads the settings already give (send evidence to a supplier, email a user, ship a merged batch, send a test email, delete an old database copy) |
| A question written in a chat reply | **No** | text | 77 messages since 16 Dec, by a word search that includes some fair questions. Clear misses: "want me to have the tech lead push #84/#114?" four times in one night (hand off is Auto); "PR #2028 … want me to ship it?" (21 Dec) |
| `notify` | No | text | 7 in 14 days; one repeated a request for an OK to deploy (14 Dec) |
| Pings for decisions | Follow the card: a settled one never pings | code | - |
| Failure, usage and "chat stopped" alerts | Not applicable: facts, no permission asked | code | The false "chat stopped" alert is #2141 |
| Permission prompts | Own switch (trust mode), not the settings | code | - |

### Where Manta acts for the user

| Action | In an agent's task | In a chat Manta leads | Recent case |
|---|---|---|---|
| Change code | Code: refused on Never | **Text** for the chat's own edits | - |
| Hand off | - | Code on Never. **Text** on Ask | 11 handoffs into another project |
| Merge | Code: the forge's merge commands are always refused | **Text** | 444 merge commands from project chats, 212 with the switch that skips required checks |
| Deploy | The commands listed on the project's page, on Ask/Never; plus the task's own report | **Text** | 280 commands name a deploy script, 787 a root session on a server |
| Publish, send, delete | A short list of known commands, on Ask/Never | **Text** | - |
| Spend | **Text**, plus its own report | **Text** | - |
| Manta's settings | Code: files refused | **Text** | An Envie chat edited the OpenCode configuration (21 Dec), at the user's request |
| Create or change an agent | Code | Code, with an Undo card | 7 requests from project chats, all asked for by the user in that chat |
| Learn a preference | Code | Code | - |
| A routine or plain task with no agent | **No limits at all**: only an agent's task gets them (`delegate.mjs:6854-6858`) | - | 9 of 328 stored tasks |

**On the default settings this matters more than here.** A new user is on Balanced, where merge, deploy, publish, send and delete are on Ask. In a chat, nothing but a sentence in the instructions stops them.

A project's own written rule beats the settings, and that is by design: "only you can publish a Manta release" comes from Manta's `AGENTS.md`.

## 3. Part A: the design

**One answer: the table the settle check already uses.** `judge()` in `tracker/settle.mjs` takes what would be done and answers "Manta's" or "the user's": the setting's level, plus the vetoes (only the user can know it, it changes what users see, it breaks something, the project forbids it). Every place in the first table asks it. Three gaps to close:

1. **Every question on a card is checked on its own.** Settled ones leave the card. The rest stay.
2. **A question in a reply is checked too.** When a lead's turn ends, a reply containing "?" goes through the same check. If the settings already answer it, the chat gets the message it gets today ("Your settings let you do this… tell the user in one line"). Nothing is hidden from the user. If unsure, nothing happens.
3. **The box performs the actions it can recognise.** Merging becomes a Manta tool that reads the setting at that moment: Auto or Tell me merges, Ask puts the card up and merges on the user's yes, Never refuses.

For what the box can't perform (deploy, send, delete, spend), it applies the command rules tasks already have to the lead's chats, on Ask and Never only. On Ask, the command runs only in a turn that answers a message from the user. This changes nothing on this box and protects everyone on the default settings.

**Cost.** Gap 2 is the only one with a running cost: 236 turn-ending replies with a "?" in 6.5 days, about 36 a day on this whole box. At an assumed 3,000 tokens a call (4 KB of project rules plus the prompt) that is about 110,000 tokens a day, 1.1 million at 10x, inside the existing background budget, which can say "wait". The other gaps add no calls or a few.

| Option | Size | Verdict |
|---|---|---|
| **A1. Use the existing table everywhere; merge through a tool** | S + M + M + M | **Chosen.** One table, already tested on real data |
| A2. A new "attention service" all features register with | L | Rejected: a second layer that has to agree with the first |
| A3. Better instructions | S | Rejected by the user, and by the evidence: the current instructions already say it |
| A4. Force every question through the question card | S | Rejected: it is still an instruction |

**Not guaranteed, even then:** the check of a written question is a model's reading. It errs towards leaving the question with the user. Deploy, send, delete and spend are recognised only by known commands.

## 4. Part B: the design

**Which project a chat belongs to** is already a fact on the box: the folder's git remote, or its path (`knowledge/identity.mjs`), and `supervisedChat()` already tells "Manta's own conversation" from "a project's chat". So several folders, worktrees and clones of one repository are one project.

**What counts as another project:** the folders of the *real* projects in Manta (`work/realProjects.mjs`), their worktrees, and Manta's own folders. Everything else stays usable: `/tmp`, the volume, `~/.local/bin`, the shared scripts folder, caches, deploy hosts. The raw project list can't be used: 47 entries, most of them leftover task folders, one of them `/home/dev/projects` itself. A second repository of one product (Ethernal's infrastructure repository) stays writable unless the user has it as a project of its own in Manta.

### Door by door

| Door | Rule for a project chat, its tasks and its routines | Strength |
|---|---|---|
| Handoff, fix round of a task | Own project only | **Guaranteed** (box tool) |
| Tracker changes | Own project only: it files nothing elsewhere and moves nothing in or out (user, 22 Dec) | **Guaranteed** |
| Remove a project; a routine in another folder | Own only | **Guaranteed** |
| Change an agent | As today when the user typed the message being answered; refused on any other turn | **Guaranteed** |
| Message to another project's chat | Allowed: it arrives as another chat's words, not the user's | - |
| File tools | Refused in another project's folder and Manta's own | **Guaranteed**, except a link swapped in the same instant |
| Shell: writing files | Same, applied by the kernel to the command and everything it starts | **Strong**, with the gaps below |
| Shell: merge, push | Manta's tools act only on the chat's own repository. The raw merge command is refused | Tools guaranteed. The raw command is **best effort** until the login leaves the shell (#73) |
| Reading | Free | - |

### What a shell can and can't be held to

Measured here (kernel 6.8, Ubuntu 24.04) with a throwaway probe, `docs/reviews/evidence/2026-12-22-project-scope/`. The kernel's Landlock feature needs no admin rights.

- **Stopped, 10 of 10:** writing, deleting, moving or committing in the other project; from a script, from Python, through a link, in a background child; starting a worktree from it; writing to a stand-in for Manta's folder.
- **Still works, 6 of 6:** reading the other project and its history, writing and committing in its own, its own worktree in a shared folder, temp files.
- **Set-up:** about 10 ms per command once warm (114 ms the first time) with five real project folders on this box, in Python. The product would ship a small compiled launcher.
- **Not stopped (measured):** a copy of the other repository made in a free folder; anything started through the user's service manager. Docker, tmux and ssh back to the box are open the same way (not measured). Closing them would break ordinary work: 877 Docker commands and 152 service commands in 14 days.
- **What breaks:** a command can't create a *new* folder right beside a protected one. At least 27 of 11,768 commands did. `sudo` stops working in those commands (5 real uses).
- **Not covered:** Macs (no Landlock). File tools and Manta's tools still hold there.

**So:** after briefs 1, 3 and 4 a chat can't change another project by mistake or by taking the obvious route. It still could by deliberately cloning it elsewhere and pushing with the owner's login. Only #73 closes that: the user decided on 17 Dec that logins leave agents' reach, and it is waiting on an answer about how.

### A problem in Manta found while working on a project

The chat tells the user in one line. It files nothing there and starts nothing (user, 22 Dec: "Tell me only"). If the user wants it changed, they ask in Manta's own conversation or in a chat of that project.

### Changing another project on purpose

The user asks in Manta's own conversation, or in a chat of that project. The refusal says so. Nothing new on screen.

| Option | Size | Verdict |
|---|---|---|
| **B1. Tools first, then the write lock, then #73** | S, M, then the existing #73 plan | **Chosen.** The first step alone would have stopped all 11 handoffs |
| B2. Wait for #73 and do it all there | L | Rejected: it takes logins away, so today's deploys from chats stop. This part doesn't need that |
| B3. Recognise bad shell commands by their text | S | Rejected as the main answer: scripts and variables slip past. Kept only for the raw merge command |
| B4. One system user per project | L | Rejected: needs admin rights on every box and splits shared caches and tools |
| B5. Allow it when the user's message names the other project | S | Rejected: "never about Manta or another project" names Manta too |
| B6. A one-time "allow this" card | M | Not chosen: a new step for something needed about once a day at most. Decision 1 |

## 5. Decisions for the user (recommendation first)

1. **A project chat can never change another project, even if you ask it there.** You'd ask in Manta's own conversation or in that project's chat. **Decided 22 Dec: always refuse; no override, no card.**
2. **A problem found in another project is only told to you.** Nothing is filed there. **Decided 22 Dec: tell me only** (the recommendation was to file it).
3. **Commands in a project's chat lose two things:** creating a new folder right beside another project's folder, and `sudo`. Recommended.
4. **Merging through Manta doesn't skip required checks.** About half of the merge commands from project chats use that switch today, so some merges would wait for checks. Recommended.
5. **Before logins leave the chats (#73), deploys need a way through Manta.** Your deploy setting says "do it and tell me", and the #73 plan would stop chats deploying. Recommended: hold that part of #73 until such a way is designed. The write lock doesn't depend on it.

Decision 1 is needed before brief 1, 3 before brief 4, 4 before brief 3. Brief 2 needs none.

## 6. Briefs for @dev, in order

Common to all: TDD; related tests while iterating, one full run on Freestyle at the end; no new control, setting or notice; no agent, label or project name in code; existing boxes converge through the normal update. On return: "when @dev returns the branch, send it to @tech-lead for design sign-off, then @reviewer".

### Brief 1 (S): a project chat's tools work on its own project only
- **Goal:** the box refuses, whatever the model asks.
- **Build:** one helper in `agents.mjs` on top of `supervisedChat` / `classify`: Manta's own conversation (or a chat whose folder is no project) = full reach; a project chat, its tasks and its routines = that project; unreadable = refuse, "try again". Use it in `launchHandoff` (a named `project`, and the stored project of `continueJob`), `delegate_send`, `projectRemove`, `chatProjects` (lists only its own), and the routine tools when the routine is, or would go, in another project. In the tracker, pass the scope on the caller: nothing is filed in, moved into or changed in another project. `agent_change` from a project chat needs a turn the user typed (`isUserAuthored`).
- **Refusal:** "This chat works on <own> only, so nothing was started in <other>. If something is broken there, tell the user in one line. If they want it changed, they can ask in Manta's own conversation or in a <other> chat." (the verb follows the tool)
- **Also:** correct the tool descriptions, `GUIDANCE.md` (with its history step) and the lead mechanics that say any project can be named: report it to the user, don't file it.
- **Out of bounds:** shell, file tools, a grant or override of any kind.
- **Acceptance:** replay the 14 days of handoffs from a read-only copy: the 13 that name another project are refused; the 39 naming their own, the 2,303 naming none and the 449 from Manta's own conversation are unchanged. Independent case: Ronda's handoff of 19 Dec (#2022). Also a symlinked project folder, a second clone of the same repository, a worktree, an unreadable session.

### Brief 2 (S): the question check reads every question, and never approves work elsewhere
- **Build:** `settleCaptured.mjs` checks each question of a card (the others go along as context); settled ones leave the card with one message to the asker, the rest stay as they are; all settled = the card is settled. "Pick several" stays the user's. In `settle.mjs`, add the veto `otherProject` (from the asker or the model): never settled.
- **Settled:** a question whose answer depends on another on the same card stays. Every failure stays with the user, as today.
- **Acceptance:** extend `scripts/settle-gate.mjs` with the 65 multi-question cards since 16 Dec, hand-labelled before the run. No question labelled "the user's" may be settled. The 22 Dec 06:29 question must not be settled. Independent case: a card mixing a send go-ahead with a wording choice settles only the first.

### Brief 3 (M): merges go through Manta
- **Build:** a `git_merge` tool beside `git_publish`, using the same verified call and pinned repository (`agentGitRoute.mjs`, `agentPublish.mjs`) and the existing SHA-checked merge. Input: the number, the commit, and "when checks pass". Lead chats only. Reads the merge setting at the call *and again* just before merging. Auto / Tell me: merge. Ask: the box puts up the question card and merges on the user's yes. Never: refuse. A branch rule that isn't met refuses, except a missing approval alone: Manta then merges with the owner's login and says so (the user's choice, 22 Dec). "When checks pass" returns at once and posts one message when it merged or couldn't.
- **Changes FR-017 of the #73 spec:** any pull request of the chat's own repository, not only ones Manta opened, because leads open their own.
- **Then:** in chats Manta leads, `gh pr merge` / `glab mr merge` in the shell is refused with the tool's name, reusing `MERGE_PATTERNS` in the plugin's `execute.before` hook.
- **Out of bounds:** skipping required checks, deploying, deleting branches, other repositories.
- **Acceptance:** each level; the setting changed between request and merge; a moved commit; a restart while waiting; two calls for one pull request; another repository's number; GitHub and GitLab. Read the Leasebot and Ronda release scripts first: they merge inside a script, then deploy. List in the report what those chats must do instead.

### Brief 4 (M): writing files stays in the project
- **Build, commit 1:** in the plugin's `execute.before`, `edit` / `write` / `apply_patch` ask the box whether the real path belongs to another real project or to Manta's own folders. Refused in words. Fails closed.
- **Build, commit 2:** a small compiled launcher applied per command from the `shell.create.before` hook (where `shellEnv.ts` already runs), for project chats, their tasks and subagents. It limits writes only, granting everything except the protected folders. Start from `lock.py`: it shows the walk, the unreadable `/` case and the link handling. Handle a protected folder being created or removed between commands.
- **Shared with #73:** it is that plan's per-command launcher with a smaller rule. Build it so PR C adds rules, not a second launcher.
- **Say why:** a command that fails on a protected path gets one line added to its output naming the reason.
- **No Landlock (macOS, old kernels):** commands run as today; the box's status says so in the log, not on screen.
- **Out of bounds:** limiting reads, network, Docker or services; logins.
- **Acceptance:** the probe's list as automated tests on a real Ubuntu 24.04 runner (Freestyle's kernel has no Landlock, per the #73 spec) and one older kernel; real commands of the Leasebot, Ronda and Envie chats in a copy (test run, worktree, commit, Docker, a deploy script's dry run); median cost per command under 10 ms.

### Brief 5 (M): a question written in a reply gets the same check
- **Build:** when a lead's turn ends with no question card open, a final reply containing "?" goes to the settle model call as one more question source, with the reply as the text. Settled: the existing "Your settings let you…" message. One check per reply; never on a reply to a settled message (no loop); nothing while the user is typing or has answered. `notify` text takes the same check before it is sent.
- **Acceptance:** replay the 236 replies since 16 Dec, hand-labelled first: nothing labelled "the user's" is settled; report how many real misses it catches. Ship only if it catches at least half of them; otherwise come back with the numbers.

### Brief 6 (M): Ask and Never hold in chats, and tasks with no agent get limits
- **Build:** apply the existing per-kind command rules (`KIND_PATTERNS` and the project's actions page) to led chats through the same hook. Never: refused. Ask: refused unless the turn answers a message or a card answer from the user. Routines and plain tasks with no agent get `jobRules` and the limits text like an agent's task.
- **Acceptance:** Balanced, Cautious and this box's settings; on this box's settings, no command of the last 14 days changes outcome in a chat.

Then #73 PR B and C, after decision 5 and its own open question.

**After each merge, live check by the lead:** brief 1, name MantaUI from a scratch project's chat and see the refusal and no task; brief 2, one mixed card; brief 3, one merge and one refused; brief 4, a write to a scratch second project. Then count merges into a repository from another project's chat after 7 days: it must be 0 (7 in the three days to 22 Dec).

## 7. Unverified, and how the numbers were made

- Counts come from 428 top-level conversations active in the 14 days to 22 Dec 17:30, read-only. Command counts are text matches, so they are close, not exact.
- Whether each merge that skipped checks would have been refused without it: not checked.
- I did not read the settings file (this task may not); levels come from the task records and match the limits given to this task.
- Token cost per check is an estimate, not measured. Landlock behaviour on older kernels comes from the #73 reviews.
- Assumption: a chat in a folder that belongs to no project counts like Manta's own conversation.

## 8. Where it stands, and what is left (24 Dec, checked on `origin/main` @ a8e522d5)

**Intent, in one line:** your settings decide what Manta asks, shows and does, wherever it acts, and a project's chat changes only its own project.

| Brief | What the user sees | State |
|---|---|---|
| 1. Own project only | A project chat can't start work in, or change items of, another project. It tells you and says where to ask | Merged, #2151 |
| 2. Every question checked | Go-aheads your settings already give leave a card with several questions; the rest stay | Built, draft #2149, signed off by the Tech Lead **pending your run of the 65-card test**. Now conflicts with main in 5 files |
| 3. Merges | Merges from a chat follow your merge setting; on Ask you get a card | Merged, #2153, follow-ups in #2160 |
| 4, file tools | A project chat's file edits stay in its project | Merged, #2160 (with #426) |
| 4, shell lock | The same for shell commands | Built on `settings-and-scope-brief-4-a`, **left out on purpose**: it also stops new folders anywhere above a protected one, which breaks ordinary work |
| 5. Questions in a reply | "Want me to…?" is answered from your settings when they already say yes | Not started. After #2149: same check |
| 6. Ask and Never in chats | See below | **Not started, nothing blocks it. Next build** |

**Shell lock: don't revive it as its own change.** Build it as part of the per-command layer of #73 (PR C), which needs the same launcher. Until then a chat's shell can still write in another project: accepted, because the box's own tools and the file tools already refuse.

### Brief 6, made testable

**Problem.** Someone on the default settings has "Ask" for deleting, sending and publishing. An agent's task is stopped when it tries. A chat is only told not to, and so is a routine or plain task that runs without an agent.

**In:** the command and tool rules agent tasks already have, applied to chats Manta leads, and to routines and plain tasks with no agent. **Out:** new commands to recognise, any new control, card or setting, "Spend" and "Manta's settings" in chats (no command list exists), merges (brief 3).

"A turn you started" below = it answers a message the user typed or an answer they gave on a card. A task's result, a schedule, a wake-up by Manta or another chat's message doesn't count.

- **AC-1.** Given Delete on Ask, when a chat runs a listed delete command in a turn you didn't start, then it doesn't run and the chat is told why. Nothing is deleted.
- **AC-2.** Given the same, when you answer yes and the chat runs it in that turn, then it runs, with no second question from the box.
- **AC-3.** Given Never, when a chat runs it in any turn, then it doesn't run, even if you asked for it in that message.
- **AC-4.** Given Auto or Tell me, then every command and tool behaves as today.
- **AC-5.** Given the setting changes mid-conversation, then the next command follows the new one, with no restart.
- **AC-6.** Given a routine or plain task with no agent and the kind on Ask or Never, then the command is refused and its result says what it needed, like an agent's task.
- **AC-7.** A project's own listed commands follow the same rules, in that project only.
- **AC-8.** Given the settings can't be read, then a command on Manta's built-in list is refused with "try again"; every other command runs.
- **AC-9.** Replay 14 days of this box's chat commands under its own settings: none changes outcome. Under the default settings: report how many would be refused, by kind, and read them for harmless ones.
- **AC-10.** Before the build, list this box's routines and plain tasks with no agent that merge or touch protected files. Agent rules refuse both at every level, so these would stop working. If there is one, stop and bring it to the lead; don't break it silently.

Refusal on Ask: "Your settings say to ask before this (<action>). Ask the user, then run it in the turn that answers them." On Never: "Your settings don't allow this (<action>). Tell the user; only they can change it in Settings."

**Accepted limits**
- On Ask, any message you typed opens that turn, not only a yes to that command. Matching a yes to a command would need a new step; the chat's instructions still tell it to ask first.
- Deploys are recognised only when the project's "Actions in this project" page lists them. Manta keeps no deploy list of its own, by an earlier decision.
- A script or an unusual spelling slips past, as it does for tasks today.

**Update path:** arrives with the normal server update and the chat engine's restart; nothing to do by hand. **Checks:** related tests while building, one full run on a remote VM. Then @tech-lead signs off, then @reviewer. **Libraries:** none needed; it reuses the existing rule matcher.

### For the user

1. **Run the 65-card test for #2149** (blocks briefs 2 and 5). Pass = no question labelled yours is settled, and the 22 Dec question isn't either.
2. **Deploys once logins leave the chats** (decision 5) is still open. It blocks #73, not this.
