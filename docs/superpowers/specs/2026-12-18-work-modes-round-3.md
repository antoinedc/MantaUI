# Work modes, round 3: calm and clear

Date: 2026-12-18 · Status: **proposal, design only** · Follows rounds 1 and 2 (same folder)
Mockups: `docs/superpowers/specs/work-modes/r3/` — `home.html`, `project.html`, `chat.html` (linked first from `work-modes/index.html`)

> "the UI should not make me stressed out when I open it, it should make me feel like things are under control and moving according to plan, keeping me up to date. […] search for references in this area, like Stripe, polished but professional, the AI does the messy complexity in the backend, and i just see a calm & clear front, with simple inputs"

**What carries over:** the classification fix (one unit of work is the task, i.e. the tracker item; every run belongs to one; questions create nothing). From round 2, only the Rundown's idea carries over: past, now, next, replay. It is now a plain vertical activity list.

## 1. References and what each teaches

| Reference | What makes it feel in control | Taken into the design |
|---|---|---|
| **Stripe Dashboard** | The home "surfaces important notifications, like unresolved disputes" next to the numbers ([Stripe docs](https://docs.stripe.com/dashboard/basics)). Colour is reserved for status, so "a red indicator always means attention required" ([925 Studios](https://www.925studios.co/blog/stripe-dashboard-design-breakdown)). Hierarchy comes from "making unimportant things quieter rather than making important things louder" ([ColorSift](https://colorsift.com/articles/stripe-color-system-functional-hierarchy-design)). A detail page leads with amount and status, and the timeline is the body of the record ([LlamaPress](https://llamapress.ai/patterns/exemplar-stripe.md)). Microcopy says what happened and what to do next. | Status first, in one sentence. A grey structure layer with one clear layer on top. The task side sheet opens with status, *Now* and *Next*, then its history. Decisions written as "what happened, the trade-off, the choice". |
| **Stripe Workbench** | Developer detail lives in a panel you can resize, minimise to a bar, and reopen, so the main screen stays calm ([Stripe docs](https://docs.stripe.com/workbench/overview.md)). | Chat's **Details** switch: tool steps and run reports exist but stay out of the way. |
| **Linear project updates and Pulse** | One health word (On track, At risk, Off track) plus a short plain-text update, "almost like a tweet", covering the recent past and "an educated guess about the future" ([Linear](https://linear.app/now/how-we-built-project-updates), [docs](https://linear.app/docs/initiative-and-project-updates)). Pulse sends a daily summary around 6:00 ([docs](https://linear.app/docs/pulse)). The Inbox's Priority tab "separates notifications that need your attention from other updates" ([docs](https://linear.app/docs/inbox.md)). | A status pill plus one sentence per project (past + what waits). "Since you last looked". *Needs you* kept apart from everything else. |
| **Vercel deployments** | Monochrome UI where "tiny bits of color [are] reserved for status: green Ready, amber Building, red Error"; status dot first, relative time on the right ([brands.md summary of Geist](https://brands.nickharty.com/vercel)). A deployment reads as a short timeline: Queued, Building, Ready ([Vercel blog](https://vercel.com/blog/dashboard-redesign)). | Dot-first rows, times right-aligned in tabular figures; each task's history is a short timeline. |
| **GitHub Actions run view** | Each job shows a status icon; "failed steps are automatically expanded" while passing ones stay closed ([GitHub docs](https://docs.github.com/en/actions/how-tos/monitor-workflows/use-workflow-run-logs)). | Disclosure follows severity: *Earlier* folds into one summary line when nothing failed, and a failure would open itself. |
| **Calm Technology** (Amber Case) | "Technology should require the smallest possible amount of attention"; "inform and create calm"; "make use of the periphery"; "give people what they need to solve their problem, and nothing more" ([calmtech.com](https://calmtech.com/)). | No pulsing alarms. The sidebar dots are the periphery. The screen stops at what you need. |
| **Agent tools** (round 1 research) | Claude Code's "Needs input" is only "something only you can provide"; Claude Projects "doesn't post each step a thread takes" ([agent view](https://code.claude.com/docs/en/agent-view), [Projects](https://code.claude.com/docs/en/projects)). | *Needs you* holds real decisions only. The chat shows status lines, not steps. |

Not researched this round: Mercury, Ramp, Height and Notion. The web search refused those queries (privacy check error), so nothing from them is used.

### The principles that make it feel under control
1. **Answer first.** The first line says whether things are on plan, in words, before anything else.
2. **Colour only means state.** Everything is grey except: blue = waiting for you (an invitation, not an alarm), green = done or on track, amber = waiting on something outside, red = failed. There is no red on a normal day.
3. **Quiet by default, detail on demand.** The night folds into one line; a task opens in a side sheet; the chat's steps sit behind Details.
4. **Show the future, not just the past.** Every running task says what happens next; *Next* lists what's queued, with times. Seeing the plan is what makes it feel like there is one.
5. **A done state.** With nothing to answer, the page says so ("Nothing needs you") and the pill reads "On track".

## 2. Design system

- **Shell:** a standard desktop window. Sidebar (Home, Search, Projects with a state dot, Agents, Schedules, Settings), a 52 px top bar with breadcrumbs and an *Overview / Conversation* switch, and one content column of 860 px max.
- **Type:**
  - the app's existing Inter Variable, falling back to the system UI face;
  - sizes 26 (page title) / 16 (status sentence) / 15 (decision) / 14 (body) / 13 (secondary) / 12 (labels and times);
  - weights 450 / 550 / 600;
  - tabular figures for every time and count.
- **Colour:**
  - neutral greys on an off-white canvas (`#F6F7F9`) with white cards and 1 px `#E6E9EE` borders;
  - accent `#2E5BEA`;
  - status colours green `#18794E`, amber `#8A5A00`, red `#C2352B`, each with a tinted background for pills;
  - the dark variant uses the same roles via `light-dark()` and is just as quiet.
- **Spacing:** an 8-pt grid; 36 px between sections; rows of 44–56 px; cards with a 10 px radius and a one-pixel shadow.
- **Status vocabulary (one name per state everywhere):**
  - Project: **On track** · **N decisions need you** · **Blocked** · **Quiet** ("nothing running, nothing waiting; not a warning").
  - Task: **Shipped** · **Running** · **Next** · **Scheduled** · **Waiting** (on something outside, with its time) · **Failed**.
  - Sentences follow one pattern: state, then what is running, then what waits and until when. "Work is moving as planned. 5 tasks are running and 9 finished since you last looked. 16 tasks are waiting for the Codex plan to reset on Monday at 23:02; nothing else is blocked."
- **Motion:** only the running ring and the Replay highlight; both are off under reduced motion.
- **New controls** (magenta marker in the mockups):
  - Home;
  - the status pill and sentence;
  - the Overview / Conversation switch;
  - the activity range select and Replay;
  - the Details switch.

## 3. The screens

1. **Home** (`home.html`) replaces Needs you and Fleet.
   - Greeting and one sentence for the whole box.
   - *Needs you*, answerable in place.
   - One row per project: dot, name, status sentence, "2 need you" chip, running count.
   - A second state shows the all-clear home.
2. **Project overview, Envie** (`project.html`).
   - Pill and sentence.
   - *Needs you* (answering turns the pill to *On track*).
   - *Activity*: **Earlier** (one summary line, "Show all 10"), **Now** (5 running tasks, each with who is on it and what's next), **Next** (queued and scheduled, with times; the Codex wait as one line).
   - A range select ("Since you last looked", Today, 7 days) and **Replay**, which steps through the night one event at a time.
   - Clicking a running task opens a side sheet with its status, now, next and history.
   - One input at the bottom to instruct Manta; the acknowledgement appears above it.
3. **Conversation** (`chat.html`): bare by default, with your messages, one reply per turn, answered questions and thin status lines. The **Details** switch shows tool steps, run reports and program messages inline.

## 4. What the backend must provide

| Need | State |
|---|---|
| Every run linked to a task (item); task title, number, owner | Round 1, phase 1 |
| Per running task: who is on it, a plain current-activity line, and **what's next** | The activity line exists on jobs; "next" can come from the task's next step in the tracker (labels), else from the lead's last note. A small new read. |
| Needs you: real decisions only, with options, a recommendation and asked-at time | After the 17 Dec Needs-you fix |
| Next: queued tasks by priority, scheduled routines with their next run, waits with their end time (plan limits) | Exists in three stores; one read joins them per project |
| Since you last looked: a per-project seen mark, and finished events since then | The seen mark exists for topics; move it to the project |
| Activity read for Earlier and Replay: task events, run starts and ends, routine runs, capability jobs, in time order | Facts exist; one merged, bounded read is new |
| **Status sentence** per project and for the box | New. Recommended: built from a template over the counts above, with no model call, so it is never wrong and costs nothing |
| Instruct box and Conversation | Exists (project chat); the bare view is a rendering filter (round 1) |

## 5. Open questions

1. **Status sentence:** built from a template over facts (recommended: never wrong, free), or written by a model (warmer, but costs a call per project and can be wrong)?
2. **Home as the start screen:** should Home replace both Needs you and Fleet? (Recommended.)
3. **Theme:** light first; should dark follow the system setting? (Recommended.)

## Modern Web Guidance

Guides used, with telemetry off: `dialog` (the task side sheet is a native `<dialog>` opened with `showModal()`, `closedby="any"`, labelled by its heading, with the backdrop not scrolling the page), `motion`, `tabs`, `dark-mode`. Overview / Conversation is a tablist with `aria-selected`; Details is a native checkbox with `role="switch"`; colours are `light-dark()` tokens; motion is off under reduced motion.
