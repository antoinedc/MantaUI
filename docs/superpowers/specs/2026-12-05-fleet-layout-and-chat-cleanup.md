# Fleet layout (decisions first, one block per project) and chat tracking cleanup

Status: build contract for the approved Fleet redesign. Visual source: the approved "Fleet Juice preview" page (a static HTML mockup served from the box; no new generation was made for this work). Where this spec and the mockup differ, the mockup wins on looks and this spec wins on data.

## 1. Problem (measured)

On the live box, Fleet showed **what people asked for** before **what needs you**. At the time of the check the box tracked 50 requests over 4 scopes; Fleet drew the 20 newest as cards above the project overview, and 12 of those 20 belonged to the personal "Box" scope. 10 project summaries existed and sat below the cards. Every request was a block of its own (title, revision, work facts, answer, buttons), so the page grew with the number of asks and a pending decision could be pushed off screen. The same request cards were also drawn inside every chat under the user's message.

The structural rule this spec adds: **no part of Fleet's size depends on how many requests exist.** The number of blocks on the page is bounded by the number of projects, and a decision never sits below anything that scales with history.

## 2. Scope

In:
1. Fleet (Projects view): a decisions card first, then each project once as a two-column block (summary | working now), Quiet last.
2. At most one request outcome per project, folded into the project's summary as a second plain paragraph.
3. Remove the top-level request list from Fleet and the automatic request cards, status banner and annotations from chat.
4. Stop hiding request-linked jobs from Fleet and chat (the hiding existed only because the request cards showed them).

Out: server-side tracking, the request read channels and the request store (all unchanged: tracking keeps recording in the background), the Agents grouping of Fleet, Needs you, Details panel, the native iOS client, any new control. **No control, setting or step is added** (repo rule: nothing the user did not approve). Every control on the new page is an existing one: Review →, Refresh summary, More details, Open session, row Details, Open mockup / Download.

## 3. Page contract (Projects view)

Order, top to bottom: header (title, Group by, counts) → read banner (existing, only on a stale or failed Fleet read) → **Decisions card** (only when a decision waits) → **project blocks** → **Quiet**.

### 3.1 Decisions card

Data: `decisionsOf(needs, agentName)` (`src/shared/fleetProjects.mjs`), i.e. exactly what the sidebar's Needs you number counts. It reads the Needs you read and **nothing from requests**, so it is independent of request pagination and of how many requests exist.

- Heading: "1 decision is waiting for you" / "N decisions are waiting for you".
- One row per decision, newest first, at most `DECISIONS_VISIBLE` = 5: the decision's own title; a meta line `Who · 12 minutes ago · Project name` (project omitted when the decision is not tied to a project); a **Review →** button (existing action: opens Needs you).
- More than 5: a last row "and N more" with a **Review all →** button (same action).
- The card is a `<section aria-labelledby>`; not drawn when there is no decision.

The "Not tied to a project" section of the previous overview is gone: its content is a row of this card. A project that has a decision still shows its newest decision inside its own block (right column), as in the mockup.

### 3.2 Project block

Each project with something current (a decision or work running) appears **once**, in the existing order (waiting first, then more running tasks, then name).

- Header row: name · status · right end `Updated 4 minutes ago` + Refresh summary icon. Status is words: red "Waiting on you" label, or the blue pulsing dot (`SessionDot status="run"`, same as the sidebar) + "In progress". No "by Manta" attribution anywhere (user preference); only the relative freshness.
- Body: CSS grid with two columns when the page column is at least 720 px wide (container query on the page column, never the window), one column below. Wide: **left** = summary, **right** = the project's decision (if any), open question line, **Working now**. Narrow: summary, then the same right-column content stacked under it.
- Left column, in order: title (outcome headline) → short summary → **outcome paragraph** (§4, optional) → More details (native `<details>`, bullets).
- Right column: Working now keeps its content (agent name once, one line per task, how long, Open session). Working lines wrap inside the column (the line's own container, not the page).
- Summary text that is unusable (raw Markdown) falls back to the factual line (§4.3); nothing raw is drawn.

### 3.3 Quiet, empty, unassigned

Unchanged: Quiet is last, one line per idle project; the empty state and the "Not in a project" block (work that has no project) stay. Unassigned work gets no outcome.

### 3.4 Other modes

Agents grouping and a box that sends no `projects` (older box) keep today's rows and today's single decision card (`needsTop`). Only the request section and request-linked job hiding are removed there.

## 4. Request outcome (data contract)

Input: ONE read, `requests:list {projectSlug:null, limit:50}` (the 50 newest requests box-wide, the most the box allows in a page; no paging, no "load more"), made only while the Projects view is showing (the Agents view makes none). Loading, unsupported, failed or stale reads draw nothing extra and add no banner; Fleet itself is complete without them. Because only the newest 50 are read, a project whose latest answer is older than 49 other requests shows no outcome: accepted, and the page never pages to find one.

Pure function `selectProjectOutcomes({ rows, now, slugs, summaries })` in `src/renderer/agents/fleetOutcomes.ts` returns `Map<projectSlug, Outcome>`, at most one per project:

```
Outcome = { text: string, at: number, kind: "text" | "facts", link: { row, answer, artifact } | null }
```

Which rows qualify (all must hold):
1. Scope: `row.request.projectSlug` is the slug of a project that **has a block** on the page. A scope with no block (the personal "Box" scope when it has no active work, a Quiet project, an unknown scope) gets nothing: the page never creates a block from a request.
2. Evidence: `row.state === "answer_available"`, `row.currentAnswer` exists for the **current** request revision and carries at least one source; or, failing that, the row's `work.latestReport` (a report an agent filed, shown as its own first line). "Failing that" is strict: a qualifying answer (usable sentence) is never replaced by a later report on the same request, and its file link stays. The report names no revision, so it is used only when it can only belong to the current one: a request still at revision 1. A revised request's report is left out (the box can't place it; no timestamp comparison stands in for that). The time is the answer's `sourceCompletedAt`, else `observedAt`; the report's `recordedAt`. A missing or non-finite time disqualifies it (no timestamp, no claim), as does a time in the future (> 5 minutes ahead).
3. Recency: not older than 7 days (the window Fleet already uses for "active"). No historical asks.
4. Text: the first sentence of the text, whitespace-collapsed, must be **usable plain text**: 1–240 characters, one paragraph, no Markdown structure (headings, list markers, fences, backticks, bold/italic markers, links, tables, block quotes), no retry or error chatter (`retry`, `try again`, `couldn't confirm`, `START_UNKNOWN`, `OPERATION_PENDING`, `error:`, `failed to`). Otherwise the row falls back to **facts** (§4.3).
5. Distinct: after normalisation (lowercase, punctuation and stop words removed) the text is not contained in, and does not overlap by 70% or more of its words with, the project's own title, short summary, summary text or any detail bullet; and it is not the text already chosen for another row.

Pick: rows with usable text beat fact fallbacks; inside each group the newest time wins. Never more than one per project, never a list, never the request's title, quote, revision, state or delivery words.

### 4.1 Rendering

A second plain paragraph, same type as the short summary (no card, tint, badge or title), directly under the short summary and before More details:

`<sentence> <link> (reported 3 minutes ago)`

The timestamp is relative and comes from the evidence. The link is the answer's first available file: **Open mockup** for an HTML page (the existing private viewer, `PrivateViewer`), **Download <name>** for any other file (the existing receipt-scoped save with its destination toast and Reveal). The link is drawn only when it can work on this device: an expired or missing artifact has none; a page needs the desktop viewer guard and a box that supports the viewer; a download needs the desktop download bridge. When it is not drawn the sentence still stands. A press reports both outcomes (saved / the reason it failed), as the existing artifact action does.

### 4.2 No raw material by default

Not on the page unless the user opens a project's own existing controls: historical asks, retries, raw reports, Markdown source, request titles, revisions. The request Details timeline that used to open from a request card had no entry point left in the approved layout and is removed with the cards; the box keeps all of it.

### 4.3 Factual fallback

When the evidence has no usable sentence: an available artifact gives `<label> is ready.`; else the newest recorded code version gives `A code version (abc1234) was recorded.`; else no outcome at all. When a project has no usable stored summary (none, or its title / short text is raw Markdown) the block shows the existing factual line (`projectFactualLine`).

## 5. Chat contract

Removed from chat: the per-message request annotation (quote + card), the status/banner block above the composer (retained requests, tracking-partial notices, Retry tracking), the per-conversation request read, and the suppression that hid a job's card when a request was linked to it.

Kept and verified: replies, deliverables (files and pages through the Artifacts panel and the chat's own tool results), questions and permission cards, background run cards and result cards with Open session / Details / Stop, task cards from an agent's own conversation, and background tracking on the box.

Consequences, stated: (a) a conversation's request tracking state is no longer visible in chat; the box still retries on its 60-second sweep, at boot and on the next ask; (b) the Retry tracking button is gone with its banner (a control with no host in the approved layout).

## 6. Libraries considered

| Need | Considered | Chosen |
|---|---|---|
| Two columns that stack when narrow | media queries; CSS grid + container query; a layout library | **CSS grid + `@container`** on the page column (guide `size-aware-styling`, `css-layout`: Baseline widely available since 2023-02). The Details panel narrows the column, so the window width is the wrong input |
| More details | JS accordion; native `<details>` | **native `<details>`** (guide `html`, disclosures), already used |
| Is this text raw Markdown? | `marked`/`remark` parse; regex | **a small regex** over structural markers; parsing a document to ask a yes/no is a dependency for nothing |
| Duplicate detection | embeddings; string-distance package; word-set overlap | **normalised word-set containment/overlap** (spec 2026-11-28 learned the same about topic similarity: only equal-kind matching is reliable at this size, and here "same sentence" is the case) |
| Result link | new viewer/download | **existing `ArtifactAction` / `PrivateViewer`** |
| Blue running dot | new indicator | **existing `SessionDot`** |

No new dependency.

## 7. Acceptance

A1. Decisions card is the first block after the header/banner whenever a decision exists, for any number of requests.
A2. Each project appears once; the count of project blocks equals the count of sections; the page has no request list, request title, request card, badge or tinted panel.
A3. At most one outcome paragraph per project; absent for projects without a block, for evidence older than 7 days, without a timestamp, in the future, in the wrong revision, duplicated by the summary, or unusable and without facts.
A4. Raw Markdown / retry chatter is never drawn; the factual fallback is.
A5. A working link is drawn only when it works; its failure is reported.
A6. Wide: summary left, Working now right. Narrow: stacked. Light and dark, native tokens.
A7. Audit fixture (synthetic, §8): with 50 and with 500 historical asks, the number of blocks on the page is the same, no request text appears, the decision is discoverable without any request read succeeding.
A8. Chat: no request card/status; background cards, results, questions, replies unchanged and no job card hidden because of a request.

## 8. Audit fixture (no live data)

`src/renderer/agents/fleetAudit.fixture.mjs` (plain ESM, so the Vitest test, the demo state and the capture script share it) generates a synthetic box matching the measured shape: 10 projects with stored summaries (3 with a decision or running work get blocks, the rest are Quiet), N requests (50, or 500) over 4 scopes (Box + 3 projects) with 12 of the first 20 in the Box scope, mixed states and text quality (plain, Markdown, retry chatter, stale, duplicated by summary), and 2 pending decisions. All names and text are invented; nothing is read from the live box. The same fixture drives the Vitest acceptance test and the before/after captures (`scripts/visual/fleet-audit.mjs`, wide 1280 and narrow 640, light and dark).
