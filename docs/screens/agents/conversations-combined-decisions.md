# Agent conversations: combined design — notes

Mockup: `docs/screens/agents/conversations-combined.html`, a throwaway, self-contained file. The four-option comparison it grew out of stays unchanged in `conversations-options.html`.

**Controls:**
- Moment, which covers these states:
  - talking to Manta
  - a new conversation
  - after a handoff
  - a conversation with no project
  - correcting the workspace
  - the agent's Conversations tab
  - the Conversations page
  - the page with nothing ongoing
- Project in sidebar: Label, Tile or Group.
- Team: 5 or 8 agents.
- Theme.

URL: `?m=…&tr=label|tile|group&team=5|8&theme=light|dark`.

The user's feedback this answers: "I like A, need a way to show which project it's about on the sidebar… I also like B's idea of the conversation tab on the agent profile… I like also C's new hub with all the ongoing agents (no need for pinning yet). I'd just put the workspace name (not folder) in a column so that they are aligned."

## The three parts

1. **Sidebar (from A).**
   - Each agent row is chevron · avatar · name · roll-up dot.
   - The row opens the agent's newest conversation and opens its list.
   - The list shows the three newest conversations, then "All N conversations", then "New conversation".
   - The bottom Team block is gone.
2. **The agent profile's Conversations tab (from B).**
   - It lists every conversation, newest first, in aligned columns: status · conversation (title and last line) · workspace · updated.
   - A Current / Archived switch sits above it.
   - "All N conversations" in the sidebar lands here.
3. **The Conversations page (from C).**
   - A "Conversations" row under Fleet opens it. Its number counts what's ongoing.
   - The page has an Ongoing / All switch (Ongoing is the default), agent filter chips, and a search over titles and workspaces.
   - The table columns are agent · conversation · workspace · status · updated. The workspace is its own column and shows the workspace's display name, never the folder.
   - There's no pinning.
   - "Ongoing" means working, asking you, or finished and not yet opened. That's the same meaning the sidebar dots already carry (blue, red, green).

## Showing the project in the sidebar: recommended **Label**

| Treatment | What it is | Cost |
|---|---|---|
| **Label** (recommended) | The workspace name, muted, in the right-hand column where the age was. A conversation with no project shows nothing there. | No extra rows and no new symbol. The age moves to the tooltip, the page and the profile; the list is newest first, and the dots still show what's live. Titles lose about 30 px. |
| Tile | A two-letter workspace tile (MU, RO) before the title. | Keeps the age, but it's a code to learn and it takes title width on every row. |
| Group | A small workspace heading inside the agent's list, only when the shown three span more than one workspace. | Titles keep full width, but with newest-first order the headings repeat and can double the rows. The mockup shows this happening. |

A conversation whose tasks span two workspaces shows the newest one plus a count, like "Ronda +1". The tooltip names both.

## Where a conversation's workspace comes from

1. **Automatic, from its tasks (the source).**
   - When the agent starts work in a project from this conversation, that project is the conversation's workspace.
   - This comes from the agent-chat-tasks feature, where each task record carries its project and the conversation it came from.
   - When tasks span several projects, the newest task's project is shown first.
   - The other ways a task gets started from a conversation (Manta's handoffs) carry the same project field.
2. **Set by you (a correction).**
   - The workspace chip in the conversation header opens a small menu. It says where the value comes from ("Automatic: from the tasks started here", or "no task started here yet"), and offers Automatic, each workspace, or "No project".
   - What you set wins over the automatic value, and the profile and the page mark it "set by you".
   - It only labels the conversation; it doesn't change where tasks run.
3. **Neither: no project.** Nothing shows in the sidebar, "No project" (muted) shows on the page and the profile, and the header chip is dashed.

**Not done:** guessing the project from what was said, and a project picker in the composer. The conversation stays global, as v5 decided. The header chip is a label you can correct after the fact, not a choice you must make before writing.

## Other rules kept or added

- **Three conversations under an agent. Archive only, no delete.** The Team block is removed.
- **Archive:** a native `<dialog>` confirms it, followed by a toast with Undo. An archived conversation leaves the sidebar and the page and stays on the profile under Archived. Archive is disabled while the agent is working in that conversation, and the menu item says why.
- **A handed-off conversation is one entry.** The earlier part is folded at the top of the transcript, and the workspace carries over.
- **A new conversation isn't listed until the first message,** then it gets a title. It has "No project" until a task starts or you set one.
- **Reused parts:** `SessionRow` dots and rows, the `SessionHeader` shape, the composer (its model picker starts on the agent's model and can be changed), the profile tabs, and `Segmented`. The menus are `popover` with implicit anchoring (`position-area`, `position-try-fallbacks`), and the confirmation is `<dialog>`. Modern-web-guidance guides used: `html`, `viewport-aware-dropdowns`, `accordion`.

## On iPhone

- The raw "manta-agents" project becomes one group per agent.
- A phone row has room for a second line, so each conversation shows its workspace under the title instead of a trailing label.
- The Conversations page becomes a list with the agent and workspace on each row.

## Open decisions

1. **The sidebar treatment.** Recommended: Label.
2. **Ship the "set by you" correction, or automatic only?** Recommended: ship it. Talk-only conversations, like "Explain the session graph", otherwise can never show a project.
3. **What "Ongoing" means on the page.** Recommended: working, asking you, or finished and not yet opened. Alternative: anything touched today.
4. **Archive while the agent is working.** Recommended: not allowed, as drawn.
