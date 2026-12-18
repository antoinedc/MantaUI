# Work modes: how Manta classifies a project's work, and how it shows it

Date: 2026-12-18 · Status: **proposal for the founder to approve, no code** · Author: @product-designer
Branch `design-work-modes` · Mockups: `docs/superpowers/specs/work-modes/index.html` (work-mode, chat-mode, home-inbox, sidebar-and-switch; light and dark; real Envie data from 18 Dec, Manta reply wording illustrative; item numbers marked `*` are what the box would file for runs that have no item today)

Every control drawn in the mockups that the product does not have today carries a magenta **New** marker (annotation colour, not product UI). Nothing here is approved scope.

---

## 0. The ask, in the founder's words

> "I'm also not satisfied with how the manta topic system works. I'm currently not using it because it doesn't let me see easily what is going on in each project. […] still way too many to be relevant […] bad classification. We need to rethink this at two level: work classification + how to properly show it. I'm open to have different "modes" in the UI: chat mode & agent work mode […] chat mode could also be very bare by default: acknowledgement, questions, status update with an "advanced" mode that displays more details which would be what we have today."

**Problem in one line.** The founder runs several projects through Manta and wants to see, per project, what is being worked on, where each piece stands, what comes next and what needs him; today's topics split the same work into dozens of message-sized pieces, so he has stopped looking.

**How we'd know it worked.** He opens a project and can answer "what happened overnight / what's running / what needs me" from one screen, without typing the question; per project the screen holds ≤ 10 rows above the fold; zero new units are created for questions and status asks.

---

## 1. What the data says (Manta itself, read-only, 18 Dec 2026)

Read with `sqlite3 -readonly` on `~/.manta/topics/state.sqlite`, `~/.manta/requests/state.sqlite`, `~/.manta/delegate-jobs.json` and a time-bounded slice of `opencode-v2.db`.

| Fact (Envie unless said) | Value |
|---|---|
| Topics created in the last 7 days | **124** (Leasebot 78, Ethernal 39, Ronda 36) |
| …created in the last 24 h | **24**, all still open |
| Open topics now | **60** (Leasebot 48) |
| Who created them (all time, all projects) | 284 by a background launch ("handoff"), 264 by the history sort, **19** by Manta deciding to |
| Topics holding ≤ 1 message of the founder's | **121 of 124** — a topic is in practice "the message that caused a launch" |
| Topics titled by a filler message ("keep going", "try again", "Yes that's fine", "retry 5 handoffs"…) | **22 of 124** |
| Same work split over several topics | "Owner review: Fix 1 (850º…)" ×3, "Model routing…" ×2, "Share sheet redesign…" ×2, "Envie: weekly duplicate-merge…" ×2, "Mockups: reel processing…" ×2 |
| Background runs attached to Envie topics in 7 days | **486**; only **123 (25 %)** are also linked to a tracker item |
| Tracker items, Envie | 33 active + 23 open; 129 done |
| Units the box keeps for the same Envie work | requests 117 / 7 days, topics 124 / 7 days, items 56 open, runs 486 / 7 days |
| Today in the Envie chat (00:00–10:00 UTC) | founder typed **4** messages + 1 answer; the chat received **47** run reports and **10** program prompts; Manta wrote **246** assistant steps |

### The worked example: "summarize what was built overnight"

1. 09:26 the founder asks *"summarize what was built overnight and decisions taken"* — a status ask, one reply.
2. While Manta answers, finished runs report into the same turn. Manta reacts to them and launches follow-ups (B-202 merge round, the D-72 review, an Instagram timeout check).
3. The box attaches every launch to **the message the turn answers** → a new topic titled *"Summarize overnight builds and decisions"* that now holds **8 runs**, none of which is about the overnight summary.
4. 09:41 *"ok lets keep it running, is that a routine? can we also log those measurement in posthog"* → another launch → another topic, *"Design: duplicate-merge and announced-count measurements to PostHog"* (4 runs). The same subject already had two topics for its weekly routine and the question about it ("what's that?") had none: **one piece of work, four places.**
5. Later runs that *continue* those runs inherit the wrong topic, so the error spreads.

### Root causes

1. **A topic is born from every launch, not from every piece of work.** The rule "work that starts in a project chat always belongs to a topic" (`src/server/topics/floor.mjs`) makes a topic for the launching message whenever that message has none. 284 of 567 topics come from this path; Manta itself chose only 19.
2. **Runs are attributed by *which message the turn answers*, not by *what they are for*.** Run reports arrive inside whatever turn is open, so follow-up launches inherit an unrelated question ("overnight summary" → B-202 merge). Continuations then copy the error.
3. **The lead's guidance says "When in doubt, start one"** (`src/server/agents.mjs`, the `topic_start` rule) and treats any hand-off as topic-worthy; the rule "a one-reply answer stays plain chat" loses as soon as Manta launches anything while answering.
4. **Four classifications of the same work run in parallel** (request, topic, tracker item, run) and only the run is reliable. The tracker item — the one with a number, an owner, a priority and a done state — is linked to only a quarter of the runs, so it can't serve as the view either.
5. **"Open" means "something ran recently".** A topic stays open while any run of it is alive or for 3 quiet days, so 60 stay open at once; nothing ever says "this is what's next".
6. **The chat is the only status channel.** With 47 run reports and 246 assistant steps around 4 typed messages, the founder's own words and the answers to them are a few percent of what he scrolls.

---

## 2. Research summary

Research tools of the Manta research layer (`research_search`, `research_fetch`, the library) were refused inside this task ("Only Manta and its agents can use this tool"), so nothing was saved to the research library; sources are listed here instead. The X channel of the local `agent-reach` skill failed ("the Agent Reach browser did not open"), a `site:x.com` web search was refused by the privacy check, and the Hacker News API did not answer. X evidence is therefore second-hand (S3b). **Treat X sentiment as unverified.**

### 2.1 What each harness does

| Harness | Unit of work | Needs-you / inbox | "What's happening now" | Chat vs progress | Update density |
|---|---|---|---|---|---|
| **qm** (YC) [S1] | A *loop*: purpose + success condition + playbook; items flow through it (queued → in progress → ready → shipped / failed / skipped) | Inbox filters *Everything / People / Needs a reply*; outputs held behind a `hold` gate (Send, Open PR) for approval; similar items consolidated ("N similar") | Per-loop counts, health (healthy / degraded / failing / quarantined) and a governor that pauses a loop that fails or gets returned too often | Slack thread or web chat for talk; one status message per thread edited in place, plus an emoji ack on the asking message | Ack = reaction; status = one edited message; morning digest "if nothing changed, it says so and stops" |
| **Claude Code — agent view** [S2] | A session per task | Groups: *Ready for review, Needs input, Working, Completed*; "Needs input" only for what only you can provide; tab title shows "2 awaiting input" | One row per session: name, current activity, age, PR link | Attach to a row to enter the full conversation | One line per row |
| **Claude Code — Projects** (public beta) [S4] | One coordinating conversation; **a thread per piece of work**, new work goes "to a new thread or to a thread already working in that area"; **a quick question gets an answer in place** | *Waiting on you* (reply, approval, or failed); dot on the side-panel button | **Overview pane** by state: Ready for review, Waiting on you, Working, Landing, Idle, Resolved (auto after a week with no activity) | Conversation for steering, thread for control | "Claude doesn't post each step a thread takes"; the user can say "Post shorter updates" or "Only post when something finishes or is blocked" |
| **Claude Code desktop** [S3] | Sessions, nested under the session that started them | Sidebar sorted Needs input / Working / Completed; recap card when Claude needs input | Background tasks pane inside a session | Side chat (`/btw`) that adds nothing back to the main thread | Sessions archive themselves when their PR merges |
| **Codex app** [S5] | Threads organised by projects | Automation results land in a *Triage* section: inbox items, "all / unread"; **runs with no findings are archived automatically** | Thread list per project | Review the diff in the thread | Review comments limited to P0/P1 by design |
| **Cursor / Grok Build** [S6] | Agents in a sidebar across workspaces | Group by Status → *Needs Attention*: blocked on you (approvals, questions, plans) **plus finished work you haven't looked at**; mobile Inbox: in progress / needs attention / PRs in review | Sidebar | Agents window vs editor are two modes you switch between | Demos (video, screenshots) instead of diffs |
| **GitHub Agent HQ / mission control** [S7] | Task → session → PR | — | One place to assign, watch session logs, steer, open the PR | Session log vs PR | Logs are for spotting drift; steering applies after the current tool call |
| **Linear agents** [S8] | The **issue**; agents are *delegates*, the human stays assignee ("an agent cannot be held accountable") | Agent session states pending / active / awaitingInput / error / complete / stale feed the Inbox | Issue status moves to *started* when the agent begins | Activities: thought, action, elicitation, response, error | Acknowledge within 10 s with one "thought" |
| **Devin** [S9] | Session (Slack thread or a dedicated code channel per session) | Session monitor labels *Needs you, Working, Unread, Open, Idle, Done*; notifications inbox All / Unread | Code channel: status chip working / blocked / done + live worklog | "When a thread conversation turns into real work, Devin can move the session into a code channel" | `mute`, `sleep`, `(aside)` controls |
| **Google Jules** [S10] | Task with a plan | Plan approval, auto-approved on a timer | Activity feed of steps | Feed + chat | Final summary: files, runtime, lines, branch. *Winding down 31 Dec 2026* |
| **Factory Workstreams** [S11] | **Workstream = a goal**; the orchestrator records **one task per deliverable before handing it to an agent**; agents link to tasks | "Waiting on you **isn't a status**": a task shows under it while one of its agents needs you, whatever its status | **Tasks tab**: Waiting on you, In review, In progress, To do, Done, Canceled (folded); each row = task + agent badges + PRs | Orchestrator chat in the centre, Tasks/Agents tabs on the right | Orchestrator "reports progress at meaningful points" |
| **Amp** [S12] | Thread = unit of work, one per task | Waiting group (threads waiting on a schedule or event) | Sidebar grouped by project; threads move to *Inactive* after 24 h / 72 h / 7 d | — | Activity feed with saved filters |
| **Conductor / Sculptor / Warp** [S13–S15] | Workspace = worktree + branch per task | Warp: attention indicator on the tab + notification | Vertical tabs / Agent Management Panel with active / waiting / idle | One workspace, many chats | — |
| **LangChain Agent Inbox** [S16] | Interrupt | Three human-in-the-loop kinds: **notify, question, review** | — | Inbox, not chat: "a standalone UI … easy to add panels, buttons" | — |

### 2.2 Patterns that work

1. **One coordinating conversation + one visible unit per deliverable.** Claude Code Projects, Factory Workstreams and qm all separate *the place you talk* from *the units of work* the lead creates. The lead routes: "a quick question usually gets an answer in the conversation", "new work goes to a new thread or to a thread already working in that area" [S4]; "the orchestrator creates one task for each deliverable before it hands the work to an agent" [S11].
2. **The unit is the deliverable, never the message and never the run.** Linear's unit is the issue, agents are delegates [S8]; Factory links agents *to* tasks [S11]; Claude agent view lists "subagents and teammates a session spawns aren't listed as separate rows" [S2].
3. **A fixed, small set of state groups, with "needs you" first.** Every harness converges on ~5 groups: needs you / ready for review / working / idle-to-do / done (folded) [S2][S4][S6][S11]. Factory makes "waiting on you" an overlay, not a status [S11].
4. **Needs-you means only what you alone can answer.** "Waiting on something only you can provide" [S2]; LangChain's notify / question / review split [S16]. Cursor adds "finished work you haven't looked at" [S6], Codex archives automation runs with no findings [S5].
5. **Things leave by themselves.** Resolved after a week idle [S4], archive on PR merge [S3], Inactive after 72 h [S12], archived empty runs [S5].
6. **Quiet updates, written for a manager.** "Doesn't post each step" [S4]; one status message edited in place and an emoji ack [S1]; ack within 10 s, then activities [S8]; a digest that "replaces scanning, not thinking. If nothing changed, it says so and stops" [S1].
7. **Two modes, one switch.** Cursor's Agents window vs editor [S6]; Claude's conversation vs Overview pane [S4]; Devin moves a thread to a code channel when talk becomes work [S9].

### 2.3 Patterns to avoid

1. **Classifying by message or by time proximity** (Manta's topics today; spec `consolidated-work` already notes "a message that merely follows a request points nowhere, because that is time proximity, not evidence").
2. **A row per run.** Runs are an implementation detail; 486 a week in one project is unreadable.
3. **Sorting history after the fact with a model.** The topic re-sort needed copies, journals, waiting units and a 7-day give-up rule (`src/server/topics/AGENTS.md`) and the result is still the list the founder won't read.
4. **More concurrent work than the reviewer can absorb.** "Scale fleet to review rate, not the UI … For most of us this is a low single digit" [S17]. The screen should show the review queue honestly, not hide it.
5. **Hiding questions or failures in a calm view.** Every harness keeps failed / blocked in the needs-you group [S2][S4].

### Sources
- [S1] qm: README https://github.com/yc-software/qm ; code read 18 Dec 2026: `src/loops/types.ts`, `src/loops/inbox-loop.ts`, `plugins/web-ui/src/inbox.ts`, `plugins/web-ui/src/inbox-coalesce.ts`, `src/slack/session-status.ts`, `src/slack/task-ack.ts`, `skills-seed/morning-digest/SKILL.md`, `docs/swarms.md`.
- [S2] Claude Code agent view: https://code.claude.com/docs/en/agent-view
- [S3] Claude Code desktop: https://code.claude.com/docs/en/desktop ; redesign: https://claude.com/resources/articles/claude-code-desktop-redesign ; [S3b] second-hand report of the ClaudeDevs X thread (15 Oct 2026, sidebar "Needs input / Working / Completed", recap card): https://www.linkedin.com/posts/benny-yao_claudecode-aiagents-developertools-activity-7516245054336720896-PQ6Y
- [S4] Claude Code Projects: https://code.claude.com/docs/en/projects
- [S5] Codex app: https://openai.com/index/introducing-the-codex-app/ ; review queue and Triage (third-party guide): https://codex.danielvaughan.com/2026/04/08/codex-desktop-automations/
- [S6] Cursor Agents window: https://cursor.com/docs/agent/agents-window ; Needs Attention: https://forum.cursor.com/t/agents-approval-window/170388 ; Inbox on iPad/iPhone: https://cursor.com/changelog/ipad
- [S7] GitHub mission control: https://github.blog/ai-and-ml/github-copilot/how-to-orchestrate-agents-using-mission-control/
- [S8] Linear: https://linear.app/developers/agent-interaction ; https://linear.app/developers/agent-best-practices ; https://linear.app/docs/assigning-issues
- [S9] Devin: https://docs.devin.ai/integrations/slack ; release notes mirror (session monitor labels, Nov 2026): https://updatefeed.de/updates/devin
- [S10] Jules: https://jules.google/docs/code/ ; https://jules.google/docs/review-plan/ ; turndown: https://jules.google/docs/changelog/
- [S11] Factory Workstreams: https://docs.factory.com/workstreams/overview ; https://docs.factory.com/workstreams/steer ; https://docs.factory.com/workstreams/tasks
- [S12] Amp threads: https://ampcode.com/docs/threads
- [S13] Conductor: https://www.conductor.build/docs/guides/parallel-agents/run-multiple-claude-code-sessions
- [S14] Sculptor: https://github.com/imbue-ai/sculptor ; https://imbue.com/product/sculptor/
- [S15] Warp: https://docs.warp.dev/guides/agent-workflows/how-to-run-multiple-ai-coding-agents
- [S16] LangChain ambient agents and Agent Inbox: https://www.langchain.com/blog/introducing-ambient-agents
- [S17] Addy Osmani, "The Orchestration Tax": https://addyosmani.com/blog/orchestration-tax/ ; "Your AI coding agents need a manager": https://addyosmani.com/blog/coding-agents-manager/

---

## 3. Work classification proposal

### 3.1 Four words, one each

| Word (as the founder sees it) | What it is | Exists? |
|---|---|---|
| **Chat** | Everything he types and Manta answers. **Not work.** Never classified, never turned into a unit. | Exists (the project chat) |
| **Work item** — shown as "#203 Menu refresh keeps the fuller menu" | One deliverable with an outcome: a fix, a feature, a design, a check, a release. **The only unit shown in Work mode.** | Exists: the tracker item (number, owner, priority, open/active/done/dropped, holds). *Changed*: becomes required for every run. |
| **Run** | One execution for an item: an agent task, a background job, a routine run, a capability job. Always shown *inside* its item, never as a row of its own. | Exists (jobs, routine runs). *Changed*: a run must name its item. |
| **Area** (phase 4, optional) | 4–8 long-lived themes per project ("Menu reader", "Reels", "Place page", "Release") that group items. | Data exists (`item.parent_id`); as a UI grouping it is **New**. |

**Topics are retired.** They are replaced by work items, not merged with them: a topic's job was to group work, and the item already does that with a number, an owner, a priority and a done state that the founder and the team share.

### 3.2 Who classifies, and when

| Moment | Rule | Who |
|---|---|---|
| The founder sends a message | Nothing is created. Manta answers. If the answer starts work, the work goes to an item (below). | — |
| Manta launches a run (hand-off, delegate, capability job) | The run names its item. Resolution order, deterministic, no model: **(1)** the item the launch names; **(2)** the item of the run it continues; **(3)** the item of a run on the same branch; **(4)** otherwise the box files an item from the run's own title (tracker dedupe key), never from the launching message. | Manta names it; the box enforces it |
| A run reports, or a program prompt arrives (schedule, webhook, peer, capability job) | It updates its item. It never makes an item. | Box |
| A routine is created | It is attached to the item (or area) it checks; its runs appear under it, and "Scheduled" shows its next run. | Manta, at creation |
| Duplicates | The sorter (exists, daily batch) merges items that are the same work (`mergeInto` exists). | Sorter |
| The founder disagrees | "Move to item…" on a run, or tells Manta in chat. | Founder |

What changes for attribution: **"which message was the turn answering" stops being evidence of anything.** That single rule produced the overnight-summary topic.

### 3.3 When something is *not* work

A message is plain chat, and creates nothing, when it is:
- a question about the state of things ("what happened overnight?", "what's that weekly check?"),
- an acknowledgement or a go-ahead ("ok", "keep going", "Yes that's fine"),
- an instruction about how Manta behaves ("shorter answers", "use Opus for review"),
- an answer to a question card (it goes to the item the question belongs to).

"Keep going" / "try again" / "retry 5 handoffs" continue existing items' runs; they never name anything. (22 of Envie's 124 topics this week were exactly these.)

A status ask is answered in chat **and** is no longer needed: Work mode's *Since you last looked* section answers "what happened overnight" without asking.

### 3.4 Mapping to what exists

| Today | Proposal | Why |
|---|---|---|
| Topics (store, chips, All topics panel, outcome cards, Move to topic) | **Replace.** Stop creating them (phase 0). Remove chips and the All topics panel from the UI (phase 3). Keep the store read-only 30 days, then drop it from reads. | Their unit (a launching message) is wrong; fixing attribution still leaves a second list beside the tracker. |
| Tracker items | **Keep and promote** to the visible unit. Required link on every run. | Already the team's shared record of work, with numbers the founder already uses ("#13", "#203"). |
| Requests | **Keep, invisible.** Bookkeeping for asks and answers, as since the Fleet clean-up. | No user-facing role. |
| Runs | **Keep**, always nested under an item. | |
| Needs you | **Keep**, scoped to real questions (`2026-12-17-needs-you-signal.md`), each entry opening its item in Work mode. | |
| Fleet (Projects view) | **Fold** into Home (§4.4). | Same data as Work mode, one line per project. |

### 3.5 Migration, honestly

- **No back-fill by model.** Old topics are not re-sorted into items. The last re-sort needed store copies, a journal, waiting units and a give-up rule, and still produced a list nobody reads.
- **What carries over:** runs already linked to an item (25 % of Envie's last week) show under that item at once. Open tracker items carry over as they are.
- **What doesn't:** the other 75 % of last week's runs stay in their sessions and in the old topics, reachable for 30 days from a read-only "Earlier (topics)" link at the bottom of Work mode, then gone from the UI. Nothing is deleted from disk.
- **From day one of phase 1** every new run has an item, so Work mode fills up correctly within about a day of activity.
- **What it will look like on day one for Envie:** 2 needs-you, 5 running, 56 open items: the 5 running ones, the top 5 by priority as *Up next*, and the other 46 folded into *Backlog (46)*. The backlog is honest: it is the real size of the open work. Areas (phase 4) and the sorter's merges are how it shrinks, not hiding.

---

## 4. Display proposal

### 4.1 Work mode (per project) — mockup `work-mode.html`

One screen answering five questions, in this order (the squint test shows the red count first):

1. **Needs you** — real questions and decisions only, answered inline (the inline answer exists, `2026-12-14-needs-you-answer-inline.md`). Overlay, not a status: an item that needs you shows here whatever its state [S11].
2. **Running** — items with a run in progress: title, who is on it, the run's current line, elapsed, and **Next** (what happens when this run ends: review, merge, live check — from the item's labels, which exist). Runs nest under the item; a second run on the same item is a badge, not a row.
3. **Since you last looked** — items that finished or moved since the founder last opened the project (the "seen" mark exists for topics; reused per project). This replaces "summarize what was built overnight".
4. **Up next** — top 5 open items by priority, with what blocks them ("waits for Codex plan until Mon 21 Dec 23:02"). The rest folds into **Backlog (n)**.
5. **Scheduled** — routines with their next run (exists in the routines store).

Bottom: a one-line composer **Tell Manta…** (**New**) that sends to the project chat and shows Manta's acknowledgement inline, so steering doesn't need a mode switch. Every item has **Ask about this** (**New**), which opens Chat with the item referenced.

Options drawn: **A. By state** (recommended first; no new concept) · **B. By area** (needs Areas, phase 4) · **C. Board columns** (Factory-style; good wide, poor narrow; not recommended).

### 4.2 Chat mode — mockup `chat-mode.html`

**Bare by default** (**New** as a default; today's view stays as *Details*):
- the founder's messages;
- **one** final reply per turn from Manta (intermediate assistant steps, tool calls and reasoning hidden);
- question cards (never hidden);
- **status lines**: run reports and program prompts collapsed into one line per batch — "3 runs finished · #203 back with tech lead · 1 needs you" — that links to Work mode. Failures are never collapsed away.

**Details** toggle (**New** control; it reveals what exists today: tool groups, run report cards, program prompts, reasoning via the existing Ctrl+O). Options: **A. one toggle in the chat header, remembered per project** (recommended) · **B. a per-turn "4 steps · 2 runs" disclosure** under each reply, no global toggle.

The UI can hide, but it can't make Manta's prose short. A guidance change goes with it: *acknowledge in one line; ask one question at a time; report status as "what changed / what's next / what needs you", at most three lines; link items by number.* Claude Code Projects exposes the same lever as "Post shorter updates" [S4].

### 4.3 How the modes switch — mockup `sidebar-and-switch.html`

- A **Chat · Work** segmented switch (**New**) in the project header; `Ctrl+1 / Ctrl+2` (**New**). Same project, same composer target.
- A notification or a Needs-you entry opens **Work** with that item expanded. Typing a reply in a question card answers in place; nothing forces a switch.
- Default when opening a project: **Work** (recommended) — open question below.

### 4.4 Needs you, Fleet and the sidebar, folded — mockup `home-inbox.html`

- **Sidebar:** one row per project with a red count (needs you) and the existing blue running dot; topic rows under projects go away. Conversations of other agents stay where they are.
- **Home** (Option A, recommended): the cross-project **Needs you** list on top (each entry: project, item, the question, inline answer), then one **project line** per project — *running n · done since you looked n · next: …* — that opens its Work mode. This is Fleet reduced to what Fleet's own spec asked for ("no part of Fleet's size depends on how many requests exist").
- Option B: keep Needs you and Fleet as two pages, both opening Work mode.

---

## 5. New concepts

| New concept | Asked for, or my proposal | Value | What it takes | Decision needed |
|---|---|---|---|---|
| Work mode screen | Asked ("agent work mode") | One screen per project for "what's going on" | Renderer screen over items + runs + routines + needs-you reads | Approve layout A |
| Chat · Work switch (+ shortcuts) | Asked ("different modes") | One click between steering and watching | Header control, per-project memory | Default mode |
| Bare chat default | Asked ("very bare by default") | His own words and Manta's answers are visible again | Transcript filter; run reports collapsed into status lines | — |
| Details toggle | Asked ("advanced mode") | Today's full view on demand | One toggle; existing views | A or B |
| Status line (batched run reports) | My proposal | 47 run reports/day become a few lines | Coalesce reports per turn window | — |
| Item required on every run | My proposal | Fixes classification at the source | Lead guard + box filing with dedupe | Approve |
| Since you last looked | My proposal | Answers "what happened overnight" without asking | Per-project seen mark (exists for topics) | — |
| Tell Manta… composer in Work mode | My proposal | Steer without switching | Sends to the project chat | Approve or drop |
| Ask about this (on an item) | My proposal | Jump to chat with context | Prefills composer with the item | Approve or drop |
| Areas | My proposal (phase 4) | Turns 56 items into ~6 groups | `parent_id` exists; UI grouping + Manta maintenance | Who defines areas |
| Home = Needs you + project lines | My proposal | One page instead of Needs you + Fleet | Re-layout of existing reads | A or B |
| Topics removed | Implied ("not satisfied", "not using it") | One classification instead of four | Stop floor; remove chips/panel | History kept 30 days? |

---

## 6. Build plan (smallest, highest value first)

| Phase | What | Where | Effect |
|---|---|---|---|
| **0. Stop the bleeding** (~1–2 days) | Stop making topics from launches; stop attributing runs by the message the turn answered; drop "When in doubt, start one" from the lead guidance; quiet-close every topic with no running run. | Box + guidance | Envie's 24 new topics/day → near 0; open topics 60 → ~5 |
| **1. Item on every run** (~3–4 days) | Lead guard requires `item` on a project-chat launch, else the box files one from the run's title with dedupe; continuations and same-branch runs inherit their item; routines name their item. Ship the Needs-you signal fix already specified (`2026-12-17-needs-you-signal.md`). | Box + guidance | Every new run is classified by what it is for |
| **2. Work mode** (~4–5 days) | Layout A, the switch, Since you last looked, Scheduled, Backlog fold, Tell Manta… | Renderer (+ one read) | The founder's "what's going on" screen |
| **3. Bare chat** (~3 days) | Bare default, status lines, Details toggle; status-update guidance; remove topic chips and All topics panel | Renderer + guidance | Chat shows his words and the answers |
| **4. Home + sidebar** (~2–3 days) | Needs you + project lines on one page; sidebar project rows with counts | Renderer | One place across projects |
| **5. Areas** (later, only if Backlog stays > ~20) | Manta proposes areas, sorter keeps items in them; layout B | Box + renderer | Long lists become a few groups |

Each phase ships alone and is measured: phase 0 by topics created per day; phase 1 by the share of runs with an item (target ≥ 95 % vs 25 % today); phase 2 by whether the founder still asks status questions in chat (today: the overnight one).

## 7. Open questions for the founder

1. **Default mode when you open a project:** Work (recommended) or whichever you used last?
2. **Areas:** Manta proposes and maintains them (recommended), you name them, or skip them?
3. **Old topics:** read-only for 30 days then hidden (recommended), or keep them reachable forever?
4. **Home:** fold Needs you and Fleet into one page (recommended), or keep two pages?

## 8. Risks

- **Wrong item.** Deterministic rules can still pick badly (a launch that names the wrong item). Mitigation: Move to item… on any run; the sorter's daily merge; never infer from the message.
- **Item explosion.** Auto-filed items could multiply like topics did. Mitigation: dedupe key on the run title, continuations inherit, Up next capped at 5, Backlog folded; measure items created/day in phase 1.
- **Bare chat hides something that mattered.** Mitigation: questions and failures are never collapsed; status lines always link to the item.
- **Needs you loses trust again.** It depends on the 17 Dec fix; Work mode shows the same entries, so a false entry shows twice.
- **Undoing the topics work.** Phases 0–3 retire a large, recent piece of the product. The store stays on disk; the change is reversible until phase 3 removes the UI.
- **Review capacity, not display, may be the real limit** [S17]: 486 runs/week on one project. Work mode makes the queue visible; it doesn't make it shorter.

---

## Modern Web Guidance (for the mockups)

Guides retrieved with `npx -y modern-web-guidance@latest` (telemetry off): `tabs`, `dark-mode`, `content-first-noise-reduction`.
- Mode switch and option tabs: buttons in a `role="tablist"` with `aria-selected`, selected state shown by an underline/fill shape, not colour alone (`tabs`); arrow-key movement added in script because `focusgroup` is not widely available.
- Light/dark: `color-scheme: light dark` on `:root` and `light-dark()` tokens (`dark-mode`); a theme switch sets `color-scheme` on `:root`.
- Details/advanced content behind native `<details>` disclosure, persistent chrome kept compact (`content-first-noise-reduction`).
