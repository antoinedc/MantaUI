# Work modes, round 7: artifacts, agent updates, a simpler card

Date: 2026-12-18 · Status: **proposal, design only** · Follows round 6
Mockup: **`docs/superpowers/specs/work-modes/r7/app.html`**, one file with hash routing. New route this round: **`#artifacts`** (Envie's Artifacts tab). Data is Envie's real state; the artifacts themselves are illustrative.

## 1. What changed

- **Decision card:** back to the round-5 layout. All answers are shown, the recommended one is preselected and marked, and "Something else" takes free text.
  - The "Why now" line and the tracker number are gone.
  - The meta line is just "Asked 2 days ago by tech lead" (on Home it is prefixed with the project).
  - The Context link and panel stay.
- **Sidebar:** Search removed (⌘K keeps working as a shortcut).
- **Team:** subheader removed. Each agent row has an **Update** link.
- **Agents:** you no longer chat with a specific agent (§2).
- **Artifacts:** a new model, plus a "Ready for you" section, an Artifacts tab and a context panel (§3).

## 2. Updating an agent instead of chatting with it

- **Removed:** "Chat with …" on agent pages, starting a new conversation with an agent, and per-agent conversations as a place to talk. You talk to Manta; Manta briefs the agent.
- **New:**
  - **Update Dev…** on each agent's page, and **Update** on each row of Team. Either opens **your Manta conversation** with the composer prefilled with `Update dev to `, cursor at the end. You finish the sentence ("Update dev to run targeted tests while iterating").
  - Manta passes the change to the Architect as today. The Architect researches, trials and proposes it, and the proposal shows under Team → "Waiting for your click" and the agent's History tab.
- **Existing agent conversations:** they stay readable as history in the agent's **Past conversations** tab (today's Conversations tab, renamed and read-only). You can't start new ones from the app. Their sessions remain on the box as they are; nothing is deleted.

## 3. Artifacts

### 3.1 What counts as an artifact, and what you do with it

An artifact is something an agent made **for you to use**, tied to a task and to the request that asked for it.

| Kind | Examples | Primary action | Also |
|---|---|---|---|
| **Text to paste** | Email draft, post, TestFlight notes, a reply | **Copy** (shows "Copied") | Preview of the first lines inline |
| **Link** | Pull request, hosted page or mockup (`serve_page`), preview deploy, dashboard | **Open** (in the browser) | Expiry ("expires in 6 h"; an expired page keeps a saved copy) |
| **File** | CSV, PDF, image, design export, zip | **Download** (or Reveal in Finder) | Size and type |
| **Report** | Findings, analysis, a doc | **Read** (opens in a side panel) | Link to its task |

- Every artifact shows a title, its kind, size or preview, its project and task, the agent and model that made it, and when.
- It has **one obvious primary action** and a **Context** link.
- Images, plan files and links *you* pasted are not artifacts. They stay in the conversation's existing Artifacts panel.

### 3.2 Delivery: you see it's ready, without noise

- **Ready** means an artifact you haven't opened yet.
  - The project's sidebar row shows a small **green count** next to the blue Needs-you count.
  - Its Home card shows a "**2 ready**" chip.
  - Home and the project Overview show a **Ready for you** section (after Needs you). Like Needs you, it **disappears when empty**.
- Pressing the primary action (Copy, Open, Download, Read) marks it **seen**. **Dismiss** clears it from Ready without opening it. A seen artifact leaves Ready after 3 s and stays in the Artifacts tab.
- **Notifications:** at most one quiet desktop notification per request, when its artifact is delivered, and only for artifacts tied to a request you made. Intermediate files (logs, review screenshots) never notify and never count as Ready; they live only in the Artifacts tab.
- **In the conversation:** when the reply that delivers it arrives, the artifact also shows as a compact card under that reply ("TestFlight notes · Copy · Context").

### 3.3 Where they live

- **Project tab "Artifacts"** (Overview · Conversation · **Artifacts** · Sessions · File explorer): everything made for you in the project, newest first, with kind filters (All · Text · Links · Files · Reports). Each row links to its task panel. The task panel can list its artifacts too.
- **Home:** only **Ready for you**, across projects. There is no separate global list: Home is for what's new; the project tab is for finding. A cross-project search can come from ⌘K later (open question 2).

### 3.4 Context panel

**Context** opens a side panel, written at runtime like the Needs-you context:
- **what it is and why it was made;**
- **the request it answers**, quoted, with "Show in conversation";
- **what to do with it** (e.g. "Paste it into App Store Connect → TestFlight → build 0.9.14 → What to Test. Nothing else waits on it.");
- the sources and a link to the task.

**How it's generated:**
- **Sources:** the artifact record, its task's events, the request and source message, and the producing agent's report.
- **When and where it's stored:** written once when the artifact is recorded, on a hidden session, and stored with it.
- **Cost:** one short call per artifact, charged to the background budget. If the budget refuses, the panel falls back to the agent's own description.

### 3.5 What exists today, and where it goes

| Today | What it is | In the new model |
|---|---|---|
| **`send_file`** → outbox mailbox, Artifacts panel "Files" tab (7-day TTL) | A file the agent pushed to you | **File** artifact (Download). The mailbox keeps the bytes. |
| **`serve_page`** → page registry, "Links" tab, expiry | A hosted page or mockup | **Link** artifact (Open), with expiry |
| **Deliverable receipts** (`deliverableCapture.mjs` / `deliverableRoutes.mjs`): captured bytes of `send_file` / `serve_page` calls bound to a request, private viewer tickets | Request-bound proof of what was delivered | **The backbone:** each receipt becomes, or backs, an artifact record, already bound to its request |
| **PRs** (forge lookups by branch) and **code versions** (`code-version` evidence on items) | Code the agents shipped | PR: a **Link** artifact when a PR is opened for the founder to review or merge. Code versions stay task history, not artifacts. |
| **Agents' reports** (evidence `report`) | Findings | **Report** artifact only when the agent marks it for you (§3.6). Otherwise it stays task history. |
| **Text in chat** ("here's the draft…") | Text to paste, lost in the transcript | **Text** artifact, via an explicit tool (§3.6) |
| Links you pasted, images, plan files | Conversation material | Stay in the conversation's Artifacts panel, unchanged |

### 3.6 What the backend must add

1. **An `artifact` record** in the request store:
   - `id`, `project`, `item_id`, `request_id`, `kind` (text | link | file | report), `title`, `summary`;
   - a payload ref: the text body, URL, mailbox path or receipt id;
   - `size`, `produced_by` (agent, run, model), `created_at`, `expires_at`;
   - `for_user` (counts as Ready), `seen_at`, `dismissed_at`, `superseded_by` (a new version of the same artifact replaces the old one in Ready);
   - `context_text`, plus the event sequence it was written from.
2. **Writers at existing chokepoints:** `send_file` (file), `serve_page` (link), a PR opened for review (link). Each writes the record with the item and request the run belongs to. After round 1's fix, every run has an item.
3. **An explicit tool for text and reports**, `deliver` (**New**):
   - arguments: `{ kind: "text" | "report" | "link" | "file", title, body | url | path, for_user: true }`;
   - agents call it when the founder asked for something to paste or read, so the text no longer lives only in chat;
   - Manta's guidance gets one line: "When the founder asks for text to paste or a document to read, deliver it with `deliver`; mention it in one sentence."
4. **Reads:**
   - a Ready read (unseen and for the user, per project and box);
   - an Artifacts read per project with a kind filter;
   - `seen` and `dismiss` writes.
5. **Migration:** a one-time back-fill from outbox files and the page registry of the last 7 days (their own retention) and from deliverable receipts, bound to items where the receipt's request has one. Back-filled artifacts start as **seen**, so Ready begins empty. Chat text is not back-filled.

## 7b. Polish

- **Artifact subline:** only agent, model and time, e.g. "dev with Sonnet 5.5 today at 9:58 AM" or "product designer with GPT-6.2 Astra on 12/17 at 10:36 AM".
  - Date and time are formatted with `Intl.DateTimeFormat` in the system locale.
  - The same line is used in Ready for you, the Artifacts tab, the chat card and the Context panel.
  - On Home the line is prefixed with the project ("Envie · ").
  - Kind, size and task number left the subline: the kind shows as the icon (with a tooltip), and the task is in the Context panel.
- **Artifact title is the Context link.** The separate "Context" link is removed. The title is a button: hovering it colours and underlines it, and it has a focus ring.
- **Decision cards follow the same pattern.** The question opens its Context panel, and the separate "Context" link is removed.
- **"Files" tab renamed "File explorer"**: it is today's Explorer, unchanged.

## 7c. Global Artifacts screen

- **Where:** **Artifacts** under Workspace in the sidebar, at `#artifacts-all`. It lists artifacts from every project; each project's own Artifacts tab is unchanged.
- **Filters:**
  - project chips (Envie, Ronda, MantaUI) and type chips (Text, Links, Files, Reports);
  - chips within a group combine as "any of", and the two groups combine as "and";
  - **Clear filters** appears only when a filter is on.
- **Order and grouping:** newest first, with day headers Today, Yesterday, then the date in the system locale (`Intl.DateTimeFormat`, `dateStyle: "medium"`).
- **Rows:** the same row as elsewhere (clickable title opens Context, agent/model/time line, one primary action), plus a small project label.
  - Unopened artifacts keep their green "new" dot, as on Home.
  - Dismiss stays in the Ready sections only.
- **Empty state:** one quiet line, "No artifacts match these filters."
- **Layout:** the filters sit in one bordered panel with two labelled rows, **Project** and **Type**, each with an "All" chip and live counts per chip; the project Artifacts tab's type filter uses the same row. Each day (Today, Yesterday, then locale dates) is its own card, with its header inside and space between cards.
- **Backend read (New):** `artifacts:list` across projects.
  - **Filters:** `projects[]` and `kinds[]`, both optional.
  - **Order:** newest first by `created_at`.
  - **Paging:** a cursor (`before` = `created_at` + `id`) with a page of about 50.
  - **Returns:** the row fields (title, kind, project, agent, model, `created_at`, `seen_at`, primary action) and the counts per project and kind, for the chips.
  - It is the same record as §3.6; the per-project tab is this read with one project.

## 7e. Artifact card polish

The impeccable launcher was refused again (permission denied), so I followed its written polish and craft-floor guidance.

**What it flagged:**
- the project, which matters most on Home and the global screen, was the quietest element (a grey tag);
- primary buttons had different widths (Copy, Open, Download, Read), so stacked rows didn't line up;
- Dismiss was a text button whose position moved with the primary's width;
- selected chips used near-black, not the brand accent.

**What changed:**
- **Project first:** on Home and the global screen each row starts with the project name (semibold, with its colour square) and a 3 px band in the project's colour on the left edge. Inside a project's own screens the project is implied, so neither is shown.
- **Fixed action column:** the primary action is an icon plus label at a fixed 116 px width, with icons for Copy, Open, Download and Read. On Home and the project Ready section, Dismiss is an icon-only × in a fixed 32 px slot after it; rows without Dismiss keep the empty slot, so every primary lines up.
- **Rhythm:** each row is a three-column grid (kind tile, body, actions) with the same padding throughout. Previews are capped at 60 characters per line, and the newdot sits before the title.
- **Selected chips** (filters and the study switchers) use the Manta blue with white text in light mode and dark text on the lighter blue in dark mode. Both pass AA contrast.

## 7f. Project and "unopened"

- **Project band removed.** Where cards mix projects (Home, the global screen), a compact pill (colour square + name, medium weight) sits on the same line as the clickable title. The title truncates with an ellipsis; the pill never does.
- **The green dot is replaced** by a bolder title plus a small "**New**" in Manta blue just before the action button. Opening, copying or downloading clears both; opened titles drop to regular weight.

## 4. Open questions

1. **What counts as "for you":** only artifacts tied to a request you made (recommended), or everything agents deliver?
2. ~~A cross-project artifacts list~~: settled in 7c (the Workspace → Artifacts screen).
3. **Removing agent chat:** confirm that "Past conversations" read-only is enough, with no "continue this conversation".

## Modern Web Guidance

Guides used, with telemetry off: `dialog`, `popover`, `forms`, `tabs`, `motion`, `dark-mode`.
- Kind filters are toggle buttons with `aria-pressed`.
- Panels are native `<dialog>`.
- Copy uses the async Clipboard API, with a visible "Copied" status line.
- Ready rows fade over 3 s; the fade is off under reduced motion.
