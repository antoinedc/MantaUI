# Work modes, round 5: calmer motion, one-file mockup, context panel

Date: 2026-12-18 · Status: **proposal, design only** · Follows round 4
Mockup: **`docs/superpowers/specs/work-modes/r5/app.html`**, one self-contained file. Screens switch inside it with `#home`, `#project`, `#chat`, `#chat/m0941` and `#needs`, so no link leaves the file. Controls for projects other than Envie and for "All tasks" are visibly inert.

## 1. Motion rules

| Signal | Where | How it looks |
|---|---|---|
| **Running / working** | Sidebar project glyph, Activity "Now" rows, chat status lines | The static Manta logo in **blue**, breathing gently: opacity 1 → 0.45 and scale 1 → 0.92 over **2.6 s**, ease-in-out. It never spins. |
| Done / shipped | Activity, panel history | Logo in **green**, still |
| Your decision / your ask | Activity | Logo in **blue**, still |
| Waiting on something outside (plan limit, a schedule) | Activity "Next" | Logo in **amber**, still |
| Queued / scheduled | Activity "Next" | Pale grey logo, still |
| Failed | Anywhere | Logo in **red**, still. Red appears nowhere else. |
| Quiet project | Sidebar | Grey logo at low opacity, still |
| **Short loads only** (app boot, a screen or session loading) | Full-screen wait | The circling `MantaLoader` (two counter-rotating arcs). It shows on the mockup's boot for 0.7 s and is never used for ongoing work. |

- **Home cards don't animate at all.** A running project shows a still blue logo and "5 running".
- Under `prefers-reduced-motion` the breathing stops and the logo stays at full opacity. The boot loader is skipped. No information lives in the motion.
- The logo is drawn as a CSS mask of the shipped mark (`manta-mark-128.png`), coloured by state. It is not redrawn.

## 2. Show nothing when there is nothing to report

- **Needs you:**
  - With no open decision, the section is gone: no heading, no "nothing needs you" line.
  - The same goes for the sidebar badges (Home, Envie), the Home lede clause, and the card chip.
  - The project pill switches to "On track".
  - After the last answer, the "Answer sent" rows stay visible for about 3.5 s, then the section folds away.
  - The mockup's **All answered** button shows this state.
- **Home cards:**
  - No "nothing running" line: a quiet project's card shows its sentence and its 24-hour strip only.
  - No permanent loader on any card.
- **General rule:** a status that only says "nothing is happening" isn't shown. Absence is the calm state.

## 3. What a task number links to

**Everywhere** (a `#203` in chat, an Activity row, the History in a panel, a Context panel), a task number **opens that task's side panel in place**: the same panel as in Activity. You stay on the screen you were reading; Esc or a click outside closes it.

From the panel:
- **"Open Envie overview"** (shown when you're not already there) goes to the project's Activity.
- **"Show where it started"** goes to `#chat` and scrolls to and highlights the source message.

In the product, chat references would come from the item numbers Manta writes. The renderer turns `#\d+` into a link only when that number is a task of this project.

## 4. The task side panel, for every row

Every Activity row opens it: Earlier (done, decided), Now (running), Next (queued, scheduled, waiting).

| Part | Contents |
|---|---|
| Header | State pill (Running / Done / Next / Waiting / Needs you), number and title, "Started from …" when there is a source message |
| Now / Result | Current activity line (running), or the result and time (done) |
| Who | The agent (dev, tech lead, reviewer, product designer, a scheduled check) |
| **Model** | The model of the current run (running), the model it ran on (done), or the model it will run on (next), e.g. "Sonnet 5.5", "Opus 5.5 (ran on)", "GPT-6.2 Sol (Codex plan) (will run on)". Read from the run record (jobs already store `model`); for queued work, from the agent's configured model. |
| Running for | Elapsed time (running only) |
| History | The task's steps on the same rail, each with who and which model: e.g. "Design · product designer · GPT-6.2 Astra", "Build and tests · dev · Sonnet 5.5" |
| Actions | **Open <agent>'s session**: live for running work, read-only for finished work while its record is kept. **Show where it started**, when there is a source message. **Open Envie overview**, from chat or Home. |

**On the timeline row itself** the model shows quietly under the time, as "dev · Sonnet 5.5" in small muted text.

## 5. Needs you: summary and Context panel

- **The card's short summary** is now a "**Why now:**" line in a tinted box: one sentence on why it is being asked now. The options still say what each leads to.
- **Context** (a link on each card) opens a side panel:
  - **What led here:** dated steps;
  - **What the rule or constraint says**, when there is one;
  - **The options for this project:** cost, effect, the recommended one;
  - **If it waits:** what is blocked and what isn't;
  - a footer naming the sources, the time it was written, and a link to open the task's panel.

**How the context is generated.**
- **Sources** (all exist today):
  - the item's events (created, work started/ended, the asking step's report, earlier answers);
  - the asking agent's question with its options and recommendation;
  - the request and source message the item came from, plus the founder's messages that mention the item;
  - linked items (here, #168 sharing step 2).

  It doesn't read transcripts beyond the asking step's final report.
- **When:** written once when the question is raised (the box already handles the hold at that moment), on a hidden session, per the repo's one-shot rule. It is refreshed only when the item gets a new event before it is answered. Opening the panel reads the stored text; nothing is generated on click.
- **Caching:** stored with the hold and keyed by the item's last event sequence, so a stale text is detectable and regenerated. It is never shown for a settled question.
- **Cost:** one short model call per question, a few hundred output tokens, at most a few per day per project at today's volume (the whole box had 13 open real questions on 17 Dec). It is booked through the background budget. If the budget refuses, the panel shows the asking agent's own report instead, labelled as such.
- **Guardrails:** every dated step and number in the text must come from the sources. The footer lists them, so the founder can check.

## 6. Other changes

- **Home:** option B (24-hour strip) is chosen. The loader and every "nothing running" line are removed; a running project shows "N running" in plain blue text.
- **Chat:** task numbers are buttons that open the panel. The 09:41 message has an anchor, so "Show where it started" lands there and highlights it for 2.4 s.
- **Fixed links:** the whole mockup is one file with hash routing. The only links are in-page hashes; inert items say so on hover.

## 7. Open questions

1. **Context panel timing:** write it when the question is raised (recommended: instant to open, about one call per question), or only when Context is first clicked (cheaper, a short wait)?
2. **Model on the row:** keep the small "agent · model" line on every Activity row, or show it only in the panel?

## Modern Web Guidance

Guides used, with telemetry off: `dialog`, `motion`, `tabs`, `dark-mode`, `forms`.
- **Panels:** native `<dialog>` with `showModal()` and `closedby="any"`, labelled by their titles.
- **Choices:** a radio `fieldset`, with `:has()` for the selected row.
- **Status logo:** a CSS `mask` with a `background-color` per state. The breathing animates `opacity` and `transform` only, and is off under `prefers-reduced-motion`.
- **Colours:** `light-dark()` tokens, with a Dark toggle in the mock bar.
