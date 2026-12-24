# Starting work: a new project or one you already have — spec

Status: draft for @product-designer (one screen), then @dev, checked by @reviewer. Item #503. Written from main at `7b8f97c0`.
Decided by the user (24 Dec 2026): when starting work, people can also **choose from existing** projects, not only create a fresh one.
Builds on: `2026-12-18-work-modes-round-6.md` §4 (the "+" next to Projects) and `2026-12-19-work-modes-ui-build.md` row 23 (New project).

## 1. Problem

**Story.** You press "+" next to Projects (or ⌘N) to get something done in a project Manta already has. The screen only knows how to make a
new one. Your project's repository is in its list, looking like any other, so you tick it, or browse to its folder. Manta then opens a
second workspace for the same project ("webapp-2"). The sidebar still shows one project, and its Sessions page lists only one of the two
workspaces, so your earlier chats seem to have gone. The way that works today is to leave, open the project, go to Sessions and press New chat.

**Who has it.** Anyone with at least one project who starts from "+" or ⌘N on desktop or web. The iPhone app already asks "which project,
or a new one". How often it happens is not known: nothing measures it, and this comes from reading the code, not from a user report.

**How we'll know it worked.** One check: from "+", starting work in a project you have, by picking it or its folder, adds a conversation to
that project and never a second workspace (AC-1.2, AC-2.1). Must not get worse: creating a new project takes no more clicks than today.

## 2. Appetite

Small: one PR, one screen adapted, one new read on the box. That rules out a new start flow, a project search, any guessing of the project
from the message, and cleaning up workspaces that are already doubled.

## 3. Scope

**In (desktop and web)**
- The "+" / ⌘N screen offers your projects as well as today's ways to make a new one.
- Picking a folder or repository that already belongs to one of your projects uses that project.

**Out**
- **iPhone:** its sheet already offers existing projects. It can still double a project when you browse to its folder; do it later if it shows up.
- **Sending the message into the project's current conversation:** see question 1.
- **"Always ask me":** the user chose otherwise.
- **Sessions → New chat, ⌘T, Clone from GitHub, Start from scratch:** unchanged.
- **Merging workspaces that are already doubled:** moving live conversations is a bigger, riskier job.

**Accepted limits**
- You can't make a second workspace for one project from this screen. It only hides chats; separate work belongs in a branch copy (worktree).
- Cloning a repository you already have as a project behaves as today. Rare, and nothing is lost.
- A folder with no git repository inside a project's folder counts as its own project, as everywhere else in Manta.
- The new conversation becomes the project's most recent, so the Conversation tab opens it next. Sessions → New chat already does this.
- If a project's chats live only in Manta's shared space, its first conversation started here gets its own workspace. Sessions then lists that
  one; earlier chats are still found with ⌘K.

## 4. Options

| Option | Verdict |
|---|---|
| A. Offer existing projects on the "+" screen | **Chosen.** What the user picked; the choice sits where work starts |
| B. Only stop the doubling when a known folder is picked | Not enough alone: you must know the folder. Included as US-2 |
| C. A separate "New chat in…" button in the sidebar | A second entry point nobody asked for |

## 5. User stories

"Your projects" means the projects in the sidebar, with the same names and order.

### US-1 (P1) — Start work in a project you have
Given two projects, Webapp and Docs, and the "+" screen open,
- **AC-1.1** Both projects and today's new-project choices are visible without another click. Nothing is preselected.
- **AC-1.2** When I choose Webapp, write "fix the login error" and send, then one new conversation opens in Webapp's workspace and folder with
  that message as its first. No workspace is added, and the sidebar still shows one Webapp.
- **AC-1.3** Before sending, the screen names the project. Folder, branch, separate copy, model, plan mode and attachments start and behave
  as in Sessions → New chat.
- **AC-1.4** I can change my mind (Webapp → Docs, or → a new project) and my message, attachments, model and plan mode stay. Folder and branch
  follow the new choice.
- **AC-1.5** Choosing a project creates nothing. Leaving without sending leaves no conversation, workspace or branch.
- **AC-1.6** Given Webapp has no workspace of its own (closed, or its chats live in Manta's shared space), sending creates one in Webapp's
  folder. The conversation never lands in the shared space or in another folder.

### US-2 (P1) — Picking a known folder uses its project
- **AC-2.1** Given Webapp is one of my projects, when I browse to its folder, a subfolder of its repository or another checkout of it, then the
  screen names Webapp as the project, and sending starts the conversation in the folder I picked, in Webapp's workspace.
- **AC-2.2** When I browse to a folder that belongs to none of my projects, a new project is made, as today.
- **AC-2.3** Repositories that are already one of my projects are not offered under the repositories to set up, and are not counted in "Found N
  repositories". Right after I create a project, reopening the screen already reflects it.
- **AC-2.4** Given every repository found is already a project, the screen shows my projects and Browse, Clone and Start from scratch. It does
  not say "No repositories found".
- **AC-2.5** Given I browse to a project's folder with several git copies and choose "One per worktree", the conversations open in the
  project's existing workspace, not a second one.

### US-3 (P1) — When it can't
- **AC-3.1** Given Webapp's folder is gone, when I choose it, then I read "Webapp has no folder on this box" and can choose something else.
  My message stays and nothing is created.
- **AC-3.2** Given the project list can't be read, I see "Couldn't load your projects" with Retry, and the new-project choices still work.
- **AC-3.3** Given the box can't tell which project a picked folder belongs to, I read why and can try again. It never falls back to making a
  new project.
- **AC-3.4** Given creating the conversation fails, I see the reason, my message stays, and sending again works.
- **AC-3.5** Given an older box that lacks this, the project choice isn't shown and the screen works as today.

### US-4 (P1) — First project
- **AC-4.1** Given no projects, the screen is exactly today's: no empty "your projects" area.

## 6. Requirements

- **FR-001** The box decides which project a folder belongs to and which workspace a conversation goes to. The app never matches by name.
- **FR-002** Asking those questions changes nothing: no project registered, no chat or window opened. (Today's "open project chat" call makes a
  chat when there is none, so it can't be used here.)
- **FR-003** The project's workspace is the one holding its most recent chat with Manta; else any workspace open on the project; else none, and
  one is created on send. Manta's shared agents space never counts.
- **FR-004** Existing boxes and apps get this through their normal updates. No setting, no data change, no manual step.

## 7. Technical approach

Existing parts stay: the screen (`NewSessionScreen`), the draft that keeps the message, the folder picker, the sidebar's project read
(`work:home`) for the list, and the two create calls (`tmux:new-window` in a workspace, `tmux:new-session` when there is none).

**Contract (app ↔ box)**, announced by the capability `project-start-1`:

```
projects:start-target   { project: "<slug>" }  |  { directory: "<path>" }
  → { project: { slug, name } | null,   // null: none of the sidebar's projects
      folder: "<absolute path>",        // the project's folder, or the directory asked about
      tmuxSession: "<name>" | null }    // null: create a workspace on send
  throws a sentence shown to the user as is; the raw cause goes to the server log
    unknown project      "That project isn't on this box any more"
    folder gone          "<Name> has no folder on this box"
    could not be checked "Couldn't check which project this folder belongs to. Try again."

forge:probe   each repository gains   project: "<slug>" | null   (same rule)
```

`forge:probe` keeps its answer for 60 s; the `project` field must not be that old (AC-2.3). The registry's read-only lookup already answers
"which project is this folder", including for other checkouts. It may run git per folder and the scan finds up to 50 repositories, so @dev
checks the cost and keeps it off the main thread's hot path.

## 8. Libraries considered

| Need | Chosen | Considered | Why rejected |
|---|---|---|---|
| Choosing a project | The app's own list rows and buttons, as on this screen today | cmdk 1.1.1 (MIT, 52.0M downloads/week), downshift 9.6.0 (MIT, 5.4M), @headlessui/react 2.2.10 (MIT, 9.9M), react-aria-components 1.23.0 (Apache-2.0, 8.8M) | They add search-as-you-type, which is out of scope: the sidebar shows the same list without search |
| Folder → project | The box's project registry | None | Manta's own data; no library can know it |

Figures: research library entry of 24 Dec 2026 (downloads 16–22 Dec). Release dates, stars, last push and dependencies were not fetched, since
no library is needed.

## 9. Design

@product-designer draws the "+" screen, adapting the existing one:
1. Projects and new-project choices together (2 projects, 15 projects, long names, phone width).
2. After choosing a project: the composer with the project named, and how to change it.
3. Browsed folder recognised as one of your projects.
4. States: no projects, projects loading, projects failed, folder gone, every repository already a project.

Also decide whether the title and the "+" tooltip "New project" still fit; any new wording is a proposal for the user. No other new control.
Web guides (modern-web-guidance): `forms`; `viewport-aware-dropdowns` if the change control is a dropdown.

## 10. Risks

1. **The screen gets busier for people who want a new project.** The design must keep that path at today's number of clicks.
2. **A wrong folder match sends work to the wrong project.** The project is named before sending (AC-1.3), and a failed check stops (AC-3.3).
3. **Chats that live in Manta's shared space.** Easy to miss in tests, so AC-1.6 needs its own.

## 11. Open questions (none blocks design)

1. **New conversation, or the project's current one?** Recommended: a new one, as Sessions → New chat and the iPhone app do. It keeps the
   running conversation undisturbed. The spec assumes this.
2. **The designer's earlier proposal for this item** could not be found on main or among the branches available here. [NEEDS CLARIFICATION:
   if it promised more than the user's answer covers, the lead should compare it with §3 before design starts.]

## 12. Hand-off

- **Goal:** from "+" or ⌘N, start work in a new project or one you have, without ever doubling a project.
- **Must keep:** today's new-project paths and click count, the unsent message, Sessions → New chat and ⌘T, behaviour on older boxes.
- **Acceptance:** AC-1.1 to AC-4.1. **Accepted limits:** §3; don't build around them.
- **Check it:** box tests for `projects:start-target` (main folder, subfolder, second checkout, unknown folder, missing folder, shared space only,
  no workspace, and that nothing is written); screen tests for each AC; one run on a real box counting workspaces before and after AC-1.2 and
  AC-2.1. Full checks run on the remote VMs, not on the box.
