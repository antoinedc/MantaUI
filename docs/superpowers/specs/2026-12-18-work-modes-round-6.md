# Work modes, round 6: status rule, Now first, navigation, the real composer

Date: 2026-12-18 · Status: **proposal, design only** · Follows round 5
Mockup: **`docs/superpowers/specs/work-modes/r6/app.html`**, one file with hash routing:
`#home`, `#project`, `#sessions`, `#chat`, `#chat/m0941`, `#manta`, `#new`, `#team`, `#agent`, `#routines`, `#settings`, plus the studies `#needs` (decision card) and `#composer` (every composer state). Controls for things not drawn (other projects, Files, All tasks) are visibly inert.

> "what determines "on track"? · earlier section should default to 1-2 lines … goal is to see "now" first · i don't like how the additional info is displayed and this toggle · where do agents live? how do I create a new project? how do I talk to manta? · composer: can you make it higher fidelity"

## 1. The project status rule

The rule is computed from counts, with no model. The **first row that matches wins**. Clicking the pill on the project page shows this table with the project's own counts.

| Status | Rule | Data it reads (exists today) |
|---|---|---|
| **Needs you** (blue) | At least one open real question for the founder in this project. | The Needs-you read, after the 17 Dec fix (real questions only; bookkeeping holds go to Manta). |
| **Failed** (red) | A run of this project ended `failed` / "didn't finish" in the last 24 h, and nothing has picked it up since: no newer run on the same item, no hold, no retry queued. | Delegate job status and finish time, plus `item_event` (`work-started` after the failure counts as "picked up"). Routine run status and capability job status count too. |
| **Blocked** (amber) | Nothing is running and at least one task waits on an outside limit (plan or provider reset, background budget, no free slot). | `tracker_limit` (provider, `resets_at`), the usage-stopped record, `tracker_wait` (`slots`, `other`), background-budget refusals. |
| **On track** (green) | At least one run is running or queued. Waits are allowed while something else still runs. | Delegate jobs `running` / `queued`, tracker dispatches waiting to launch. |
| **Quiet** (grey) | None of the above. | — |

- **Why Needs you sits above Failed.** An unhandled failure is meant to be short-lived: the lead either retries it (On track) or turns it into a question (Needs you). Showing the founder's own pending decision first keeps one clear call to action. Failed still shows its red logo on the task row and in the sentence. This is open question 1.
- **Envie today:** 2 questions, 0 unhandled failures, 16 waiting and 5 running, so **Needs you**. Once both are answered, **On track**: the 16 waiting tasks don't make it Blocked, because work still runs.
- **The status sentence** follows the same facts in a fixed template: state, then running, then finished since last look, then what waits and until when.

## 2. Earlier = one summary row, so Now comes first

- By default Earlier is **one row of two lines**, then Now follows immediately:
  - line 1, counts: `Since 21:40 · 4 shipped · 2 checks ran · 2 decisions · 1 build didn't run, then passed`
  - line 2, names: `Shipped #205 split words in PDFs, #148 “waiting” label, #82 and #84 Google matching`
- **Show all N** expands the individual events in place. **Hide** collapses them again.

**How the summary is built (template, no model).**
1. Take the events since the project's `last_seen_at`, from the merged activity read (round 4).
2. Count them by kind:
   - **shipped:** an item reached done with a code version;
   - **checks ran:** routine or scheduled-check runs that ended ok;
   - **decisions:** the founder's answers;
   - **failed:** runs that failed. "then passed" is added when a later run of the same item or job succeeded.

   Kinds with zero are left out.
3. Line 2 names up to four items of the largest kind, by title, and ends with "and N more".
4. When nothing happened since the last look, the Earlier row is not drawn.

## 3. Conversation: the extra information, without a toggle

The Details switch and its monospace dump are gone. The mockup offers two options (switch them in the conversation's top bar):

- **A · Inline steps (chosen).**
  - Under each Manta reply, one quiet line: "23 steps · read 4 sources · 3 tasks started".
  - Clicking it opens a short, readable list *in place*: grouped steps with an icon, a plain sentence, the agent and model of any task started, and the time.
  - Each status line ("3 tasks started…") also expands on its own to show which tasks and models.
  - Task numbers open the task panel.
- **B · Side panel.** The same lists open in a panel to the right of the chat, and the reply is outlined while its steps show.

**Why A:**
- It keeps the detail next to the reply it explains.
- It costs no width.
- It needs no mode, and nothing is hidden globally.
- Each disclosure is independent, so you open only what you're curious about.

B duplicates the project's Activity and halves the chat on a laptop screen.

## 4. Where everything lives (nothing lost)

**Sidebar, top to bottom:**
- Search (⌘K)
- Home
- **Manta**: your own conversation
- Projects, with **+ New project**
- Team
- Schedules
- Settings, at the bottom

Project tabs: **Overview · Conversation · Artifacts · Sessions · File explorer** (renamed in round 7b).

| Today | Where it goes | Note |
|---|---|---|
| Search sessions (⌘K) | Sidebar **Search** | Unchanged |
| Fleet (Agents section) | **Home** (project cards) and each project's **Overview** | Folded (round 5) |
| Needs you (Agents section) | **Home** "Needs you", the project's "Needs you", and the sidebar badges | Folded; the section is gone when empty |
| Manta row (the lead's conversations: newest, the three newest, New conversation) | Sidebar **Manta** → your Manta conversation, with **Conversations ▾** (the three newest) and **New conversation** in its header | Same behaviour, one row |
| Agents list → agent profile (Overview, Conversations, Skills, Seats, Learned, History, Research, Settings) | **Team** → the agent's page with the same tabs, plus a **Chat with …** button | Renamed "Team"; tabs unchanged |
| New agent (opens a Manta draft, "Create an agent that ") | **Team → New agent**: same behaviour, opens Manta with the words typed | Unchanged |
| Architect proposals and trials ("Waiting for your click", applied / undone) | **Team → "Waiting for your click"** section (only while one waits), and each agent's **History** tab | Today they are chat cards and the History tab; the Team section is **New** |
| Projects (workspaces) and their sessions in the sidebar | Sidebar **Projects** (one row each, with status logo and badge) → project **Overview**; the sessions move to the project's **Sessions** tab | **Changed**: chats, agent sessions and terminals per project leave the sidebar |
| New workspace (⌘N): "Start something new" (folder, branch/worktree, name, first message; worktree fan-out question) | **+** next to Projects (⌘N) → the same screen, renamed "New project" | Same flow |
| New session / new terminal in a project | Project **Sessions** tab | Moved |
| Explorer (file tree), Artifacts panel | Project **File explorer** tab; Artifacts stays the right panel of a conversation | Unchanged panels |
| Routines (scheduled work, needs-you and unread badges) | Sidebar **Schedules** | Renamed; same page |
| Settings (General · Box, Accounts, Models, Background work · Sessions, Knowledge, Research sources, Files, Extensions, Secrets, Voice) | Sidebar **Settings**, same sections | Unchanged; usage windows stay under Accounts |
| Update available (sidebar footer) | Badge on **Settings** | Unchanged meaning |
| Topic chips, All topics panel, topic rows | **Removed** (round 1: topics are retired) | |
| Tracker items | Rows of the project's Activity and Needs you; "All tasks" opens a backlog list | A task list screen is **New** (open question 3) |

**The user's three questions:**
- **Where agents live:** **Team** in the sidebar. Each agent has a page (today's profile tabs). The Architect's proposals and trials sit on Team while one waits, and on the agent's History tab.
- **How to create a project:** the **+** next to "Projects" (or ⌘N) opens "Start something new": choose a folder from the repositories found on your box (or a new empty folder), confirm branch/worktree, name it, and type the first message. Manta creates the project and its first conversation.
- **How to talk to Manta itself:** **Manta** in the sidebar, right under Home. It is your own conversation across projects, not tied to one, with its conversation list and "New conversation" in the header. A project's Conversation tab is the project lead's chat.

## 5. Composer: today's features versus the mockup

Read from `InputArea.tsx`, `ComposerParts.tsx`, `Composer.tsx`, `SlashComposerParts.tsx`, `ModelPicker.tsx`, `inboxState.ts`, `HandoffParts.tsx`, `UsageDial.tsx` and the chat-inbox note.

| Feature today | In the mockup |
|---|---|
| Text box, "Reply, or describe the next task…"; while running "Message the agent…" | Yes |
| Send (Enter) | Yes |
| **While a turn runs:** Enter = send now (steer), ⌥Enter = after this turn (queue); the hint "⏎ send now · ⌥⏎ after this turn"; the "Pending · N messages" card until delivered | Yes (Turn running state) |
| Stop (Esc) | Yes |
| @ typeahead: agents (colour, description, "seated here / adds to …" pill), files; footer hint | Yes (Typing state) |
| / typeahead: commands (box commands, `/init`, local `/compact` `/fork` `/clear` `/help`) with highlight; **Run in background** box | Yes (/ command state) |
| Model picker: Auto with the routing reason, models by provider, effort / fast, deprecated opt-ins | Yes (the chip opens the menu; deprecated opt-ins not drawn) |
| Plan chip; "Plan mode — edits blocked" line | Yes (Plan mode state) |
| Attach button, drag-drop, paste; attachment chips inside the box with upload state, error and remove | Yes (Attachment added; upload bar, remove) |
| Pending screenshot strip above the box ("Add to chat", discard) | Yes (Screenshot detected) |
| Voice: mic, recording row (timer to 5:00, waveform, pause, discard with confirm, send) | Yes (Recording) |
| Usage dial (plan usage) | Yes, redrawn as a small bar so it can't be mistaken for a loader (**Changed**: look only) |
| Optimizer savings pill | Yes ("−18%") |
| Toolbar: schedules, secrets, webhooks | Yes (icons) |
| Handoff mode (auto / suggest / off) | Yes, under the box |
| Ambient "refreshing" tint on the box border | Not drawn (no visible change in the new look) |
| Lite composer under routine reports; agent-conversation variant without plan, secrets or trust | Lite variant shown in New project; agent variant not drawn |
| Topic chips above the composer | **Removed** |

No new composer control is added.

## 6. Open questions

1. **Status precedence:** Needs you above Failed (recommended, one call to action), or Failed first?
2. **Conversation detail:** A, inline steps (recommended), or B, side panel?
3. **A task list screen** behind "All tasks": the tracker has no list or board today, by an earlier decision. Add a plain backlog list, or keep only Activity and Needs you?

## Modern Web Guidance

Guides used, with telemetry off: `dialog`, `popover` (status rule, model menu, conversations menu use the native Popover API), `motion`, `tabs`, `forms`, `dark-mode`.
- Expanders are native buttons with `aria-expanded`.
- The task and context panels are native `<dialog>` with `closedby="any"`.
- The breathing logo is off under `prefers-reduced-motion`.
