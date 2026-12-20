# Pages, research and feedback inside Manta — one proposal

Status: version 3, after the user's second review (decisions in §0) · 20 Dec 2026 · product designer · mockups: `docs/superpowers/specs/work-modes/html-artifacts/index.html`

The ask, reconciled: agents and routines make HTML (mockups, charts, research). Today it lives on public links in a browser, or as files nobody finds. It should open **inside Manta** by default, with no browsing. A public link happens only when you choose it. Research should become something you can read and find. And you should be able to leave feedback on a page: on spots the agent marked, anywhere else, or on the whole page, typed or spoken.

**The one model:** a new artifact kind, **page**: an HTML document an agent delivers, stored on the box with its versions. It opens fully expanded over the main section (collapsible to the side panel). The same **inline HTML component** shows pages inside routine reports and small HTML snippets inside chats. It runs in a locked sandbox: no network, no navigation, no access to Manta. A **research** result is a report (or a page) that the box ties to the research-library entry its task saved. **Feedback** on a page is pins plus a whole-page note. They are drafted locally and sent as **one message** to the task that made the page. **Share link** copies one version to today's hosted pages.

## 0. Your decisions (review of version 1)

| # | Your words | What the proposal now says |
|---|---|---|
| 1 | "Feedback should be sent as one bundle." | One Send: pinned notes plus the whole-page note go as one message (§D). |
| 2 | "Can we make the notes section take less space? It shrinks a lot the actual [page]." | The notes list is now a popover from a **Notes** button with a count, in the panel bar. The page keeps the full width (§D, mockup 4). |
| 3 | "Link inside a page should open in the browser." | Settled: on a click, in the system browser; nothing else navigates (§2). |
| 4 | "Existing public pages, let's not touch them." | The hosted-pages lockdown is dropped. `serve_page` and `/pages/<sub>` stay exactly as they are. |
| 5 | Version picker, Pages filter, "numbers as of" line: approved. | Built into the design (§A, §C). |
| 6 | "I don't want the line below about sandbox, no network… put the 'numbers as of' in the header." | The row under embedded pages is gone. "numbers as of 09:02" is in the embed's header. No "sandboxed" label is shown anywhere; the lock is enforced, not labelled (§C, §I). |
| 7 | "Yes to not placed, and no to the shortcut for now." | **Not placed** group: approved, built with pinned feedback (step 4). "C" shortcut: not built. |
| 8 | "Is this a chart component or just an HTML component? Could we expand it… in the transcript as well?" | Answered in §I: it is an HTML component. One inline HTML component for reports and chats, replacing today's fixed-size widget card (mockup 6). |
| 9 | "Show all [should] keep it in the transcript and expand there." | Show all expands a snippet in place; the transcript grows (§I, mockup 6). |
| 10 | "The expand button should open the view over the full section directly, not the small sidebar. Same in routines." | ⤢ on a chat snippet or a report's embedded page opens it over the whole main section. That view has only ×; it never shows in the side panel (§C, §I, mockups 2 and 6). |
| 11 | "The notes button should always be here, not just when comment mode is activated." | The Notes button and its count are always in the page bar (§D, mockup 4). |
| 12 | "Mockups should always open fully expanded." | A page always opens expanded over the main section. Collapse (the existing Expand / Collapse control) can still shrink it to the side panel (§A, mockup 1). |

---
## 1. What exists today (read from the code)

| Area | What it does now | Where |
|---|---|---|
| Hosted pages | `serve_page` copies an HTML file to `~/.manta/pages/<sub>/index.html` and serves it **publicly** at `https://<box>/pages/<sub>` (auth-exempt), 24 h TTL by default. CSP is `sandbox allow-scripts allow-forms allow-popups allow-modals`: an opaque origin, but **with no `connect-src` limit**, so a hosted page can call any server. The recorder files a **link** artifact for it. | `src/server/servePage.mjs`, `docs/repo-notes/tool-serve-page.md`, `src/server/work/artifactRecorder.mjs` |
| Inline widgets | `widget_show` stores model-written HTML under `~/.manta/widgets/<id>` (a 256-bit id, auth-exempt `GET /widgets/<id>`). The CSP is `sandbox allow-scripts; default-src 'none'; script-src/style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; form-action 'none'; frame-src 'none'`. Desktop: `<iframe src sandbox="allow-scripts">` (**never `srcdoc`**: it would inherit the renderer's `script-src 'self'`). iOS: a hardened `WKWebView` with a `manta-widget://` scheme handler that keeps the box's CSP. Fixed size, in the transcript, 24 h. | `src/server/widgets.mjs`, `src/renderer/WidgetBody.tsx`, `mobile/native/MantaUI/WidgetWebView.swift` |
| Artifacts store | One `artifact` table (kinds `text`, `report`, `link`, `file`; source `deliver`, `send_file`, `serve_page`, routine). A report body lives in its own file. **Versions already exist:** the same title (normalised) in the same scope supersedes the older row (`version_key`, `superseded_by`). | `src/server/work/artifactSchema.mjs`, `deliver.mjs`, `artifactBook.mjs` |
| `deliver` tool | Text, report (markdown ≤ 256 KB), https link, or a file in the session's folder. The call is verified as the running call, bound to its project / task / run / agent, and is "for you" by default. | `src/server/work/deliver.mjs` |
| Artifacts UI | Ready for you (Home, project), the Artifacts screens (kind chips), the Context panel and the **Read panel**, which shows a report body as **plain pre-wrapped text**. The side panel is a native modal `<dialog>` (`Sheet`); an Expand / Collapse control (main area width, 44 rem reading measure) is on branch `better-ui-tab-expand`. | `src/renderer/work/ArtifactPanels.tsx`, `Sheet.tsx`, `ArtifactsScreen.tsx`, `ReadySection.tsx` |
| In-app preview | A preview overlay for images, video, PDF, text (no HTML). | `src/renderer/ArtifactPreview.tsx` |
| Routine reports | `routine_report` files summary, markdown body and items. A `findings` report becomes one `report` artifact per routine (the newest supersedes). The report page renders markdown with `MarkdownBody` (sanitised: no raw HTML) and docks `RoutineComposer` (text, voice, attachments), which posts to the project chat. | `src/server/routines.mjs`, `src/server/work/routineReports.mjs`, `src/renderer/work/RoutineReportPage.tsx`, `src/renderer/RoutineComposer.tsx` |
| Ronda pulse | A read-only script prints TOTALS, FUNNEL, FUNNEL BY SOURCE…. The report is markdown. The funnel is a line of text ("signed up → GitHub → … biggest drop: …"). | the `ronda-pulse` skill |
| Research | `research_search` / `research_fetch` store sources. `research_library_save` keeps per-topic findings with quotes checked against fetched text (`~/.manta/research-library/library.json`). Entries are visible on the agent's **Research tab** and the task panel (`ResearchRows`: sources, age, fresh / stale / thin). The write-up itself ends up in the chat, a `deliver` report, or a `.md` file in a worktree. | `src/server/researchLibrary.mjs`, `src/renderer/ResearchRows.tsx` |
| Voice | Dictation in every composer, and stored voice notes (the transcript is kept, the audio is playable, 7-day audio TTL). | `src/server/voiceNotes.mjs`, `src/renderer/VoiceNote.tsx`, `hooks/useVoice` |
| Feedback today | Always a chat message: the composer, the project page's Tell-Manta box (`instruct.ts`), the composer under a report, Needs-you answers, and a follow-up round on a finished job (`delegate_send`). There is no feedback on a spot of a page. | — |
| Window security | The main window blocks top-level navigation and sends only http(s) to the OS browser (`windowSecurity.ts`). The renderer CSP allows `frame-src https:`. Electron 31 (Chromium 126). | `src/main/index.ts`, `src/renderer/index.html` |
| iOS | Decodes unknown artifact kinds as `.unknown` and skips them, so a new kind can't crash it. It already has the hardened widget webview. | `mobile/native/MantaUI/ArtifactModels.swift`, `WidgetWebView.swift` |

## 2. Rendering generated HTML safely, with no browsing

Options compared against Electron 31 / Chromium 126, the web client and iOS.

| Option | Isolation | Navigation / URLs | Works on | Cost | Verdict |
|---|---|---|---|---|---|
| **A. `<iframe src>` to a box URL, `sandbox="allow-scripts"`, the box sends the CSP** (today's widget path) | Opaque origin: no cookies, no localStorage of the app, no box token. `connect-src 'none'` stops every fetch / XHR / WebSocket / beacon, so nothing can leave. Each page is its own document. | No address bar. No popups, no top navigation (not granted). **A link inside the frame can still navigate the frame itself**: blocked in Electron with `will-frame-navigate` (main process; documented in Electron 31). Elsewhere a small script the box adds to the page hands link clicks to the app. | Desktop, web client (same code), iOS through the scheme handler | Smallest: reuses `widgets.mjs`, `WidgetBody`, `WidgetWebView` | **Recommended** |
| B. `<iframe srcdoc>` with a CSP `<meta>` | Same sandbox, but a srcdoc document **inherits the renderer's CSP** (`script-src 'self'`), so inline scripts break. Open WebUI uses srcdoc + injected meta CSP. | as A | Desktop / web | Needs the renderer CSP loosened | No: `WidgetBody` already rejects it for this reason |
| C. Custom protocol (`manta-page://`) in a dedicated session partition (`protocol.handle`) | Strong: the box token never touches a URL, and per-partition storage. Claude Desktop's Cowork renders artifacts this way (`cowork-artifact://local/…`, an isolated partition). | Same frame-navigation issue | **Desktop only.** The web client has no main process. | Medium: main-process code and a second fetch path | Later hardening, desktop only |
| D. `<webview>` / `WebContentsView` with `will-navigate` + `setWindowOpenHandler` deny | A separate renderer process. | Full navigation control | Desktop only | High: a browser surface, which you said you don't want. Electron's own guide: *"If your goal is to display a website, a browser will be a more secure option."* | No |
| E. Sanitise the HTML into the app (`MarkdownBody`-style) | Strongest: no scripts at all | n/a | All | Low | No: kills charts and interactive mockups |

**How others isolate generated HTML:** Claude.ai uses *"iFrame sandboxes with full-site process isolation… strict Content Security Policies"* (Pragmatic Engineer, Aug 2024). Each artifact gets its own origin `<uuid>.frame.claudeusercontent.com` with `connect-src 'self'` (Pluto Security, Aug 2026). Open WebUI renders a sandboxed `srcdoc` iframe and recommends `connect-src 'none'`. It warns that `allow-same-origin` lets *"script inside a preview… reach your session"*. LibreChat's MCP Apps use a two-layer iframe with an inner `sandbox="allow-scripts"` frame, and a review there flagged a fallback to a same-origin URL as critical. OpenAI canvas: not verified, so not relied on.

**Charts:** the frame has no network, so a library can't be fetched (the widget CSP forbids a "just for charts" exception on purpose). Recommended: **inline SVG / CSS, no library** (enough for funnels, bars, lines). If agents keep hand-rolling the same chart, the next step is a small box-provided library that the box **inlines at store time**. That is **proposed, needs your OK**, not in phase 1.

### The security model (recommended option A, spelled out)

1. **No URL entry.** The panel has no address field. A page is opened only by its artifact id, from a row, a card or a report.
2. **Served by the box with the widget CSP** (`connect-src 'none'`, `default-src 'none'`, `form-action 'none'`, `frame-src 'none'`, `sandbox allow-scripts`). The frame has `sandbox="allow-scripts"` only and `referrerpolicy="no-referrer"`. Never `allow-same-origin`, popups, top navigation, forms, modals or downloads.
3. **No navigation away.** Electron main adds a `will-frame-navigate` handler: a sub-frame may load only its own page URL. Inside the page, a small script added by the box intercepts link clicks and sends `{open: url}` to the app. The app passes http(s) to the system browser through today's `openExternalChecked` (on a click; everything else is dropped). iOS: the widget webview's navigation gate already does this.
4. **No access to the token or the app.** The token never goes into a page URL. The page's origin is opaque, so it can't read the app's storage. The app accepts messages only from that frame's window (`event.source === frame.contentWindow`, since a sandboxed frame's origin reads `"null"`), with a fixed message shape (height, a click on a spot, a link). It accepts nothing else.
5. **The in-app URL is not a share link.** It uses a 256-bit id, like widgets, and the box answers it only to a frame request (`Sec-Fetch-Dest: iframe`) or to an authenticated client (iOS fetches natively with its token). A pasted in-app URL in a browser tab gets 403. (This is defence in depth: the id is the real secret.)
6. **Sharing is a separate, public copy** on `/pages/<sub>` (see §E). Hosted pages keep today's policy, unchanged (your decision): existing public pages keep working.
7. **Nothing in the UI labels the lock.** The frame is locked whether or not a line says so. Today's widget card always shows "sandboxed · no network" (a rule in `WidgetBody.tsx`); that label goes away with the unified component (your decision 6).

**Trade-offs:** pages can't load web fonts, remote images or live data (data is baked in when the page is made). Each frame is a renderer frame, so a report with many pages costs memory; one page per report section is the norm. The added script lives in the page's own realm, so a page could fake pin positions. That only misleads its own feedback; it can't reach Manta.

## 3. Feedback anchors: prior art

- **Vercel preview comments** and **BugHerd** pin a comment to the DOM element under the click, and record the CSS selector, URL, viewport and a screenshot. BugHerd also takes text-edit suggestions. **Marker.io** files a screenshot ticket with no pin on the page. Agent-facing tools (PinDrop, BugHerd's agent mode) hand the agent the selector, the text and a screenshot per pin.
- **impeccable live mode** sends the agent the element's id, classes, tag and the first ~80 characters of its text ("it disambiguates repeated sibling components"), plus comments with element-local `{x, y}`.
- **Re-attaching after edits:** Hypothesis stores a DOM path, the text position and a **TextQuoteSelector** (exact + 32 characters of prefix and suffix), and tries them in order with fuzzy matching. A 2026 study of Hypothesis's matcher found that 13 of 30 notes on deleted sentences landed on *other* text. The recommended fix: refuse weak matches and show the note as **"not placed"** with its saved words.

**What we take from it:**
- **Marked spots:** the agent tags elements with `data-feedback="<stable id>"` and the question in `data-feedback-ask="…"`. The id is the agent's own, so it survives a regeneration when the agent keeps it. The box reads the tags when it stores the page, which gives the list of asks without running the page.
- **Each pin stores** the version, the marked id (if any), a short CSS path, a text quote (exact, prefix, suffix, ≤ 32 each), and the click offset inside the element.
- **On a new version:**
  1. Match by marked id.
  2. Else match the text quote, exact text with ≥ 0.8 context similarity.
  3. Else the pin is **Not placed**, with its words kept.

## 4. The proposal

### A. One artifact type: page

- **Made by** `deliver` with `kind: "page"`, `path` = an HTML file inside the conversation's folder, `title`. Routines do the same within their run. The box copies the file into its own store (`~/.manta/artifacts/…`, like report bodies) and reads the `data-feedback` tags. The size cap is proposed at 5 MB, so inline data and SVG fit.
- **Opens in Manta, fully expanded:** Open on an Artifacts row, a Ready row or the chat's artifact card opens the page **expanded over the main section** (the expanded state of the side panel, `Sheet`), never in the small side panel first. Its Collapse control, which @dev is building for every side panel, can still shrink it to the side panel; as for other panels, that choice lasts for the session. Expanded, a page is **not** held to the 44 rem text measure. In a routine's report it appears in the card.
- **Versions:** delivering the same title again supersedes the older row, as today. The panel shows `v3` with a small menu of earlier versions (approved). A band says when you are looking at an older one.
- **Ready for you:** a page is "for you" by the same rule as other deliveries. Its row action is **Open**.
- **Share link:** an explicit action. It copies the current version to a hosted page (§E).
- Kind chips on Artifacts gain **Pages** (approved).

### B. Research artifacts

- **No new kind.** A research result is delivered as a **report** (markdown, or a **page** when a table or chart says it better). When the producing task saved a research-library entry, the box links the two (the task id is on both). The row says "Research · N sources".
- **The Read panel renders markdown** (`MarkdownBody`, as the report page already does) instead of plain text. Findings show with their checked quotes and source links. A **Research library** block shows the entry (topic, sources, age, fresh / stale / thin, who used it) and links to where entries live today: the agent's Research tab.
- **No more loose files:** agent guidance says to deliver research write-ups as a report, not to leave a `.md` file. Files remain deliverable as **File** for real files.
- **Findable** in Artifacts (project and global), under Reports, with the task link (`Open #214`) the Context panel already has.

### C. Charts and data in reports

- The routine makes the chart as a **page in the same run**: numbers inline, drawn with inline SVG / CSS. The box ties a page delivered during a run to that run's report. `routine_report` does not change.
- The report page draws the run's pages **inside the card**, after the summary, with the **inline HTML component** (§I): a header with the title, **"numbers as of 09:02"** and ⤢, over the page, sized to its content (capped). No row under it. Past the cap, **Show all** expands it in place in the card. **⤢ opens it over the whole main section** directly (only ×, no collapse to the side panel). A page that fails to load says so; the report text is complete without it.
- **Where the data comes from:** the routine's own read-only collection step (for the Ronda pulse, the FUNNEL section its script prints). The page can fetch nothing, so a chart is a **snapshot of that run**, and old runs keep their numbers. The box writes "numbers as of <time>" in the header from when the run collected them (approved).
- Ready for you stays one row per routine (the report); the page is part of it.

### D. Feedback

- **Turned on by Comment** in the panel bar (aria-pressed). Marked spots show dashed, with a hollow number. A click on a spot, or **anywhere** else (a free pin), opens a small note popover (`<dialog popover>`: you keep working in the page). It shows the agent's question for a marked spot, a text box, a mic (a stored voice note: transcript plus audio), and Add note.
- **The global note** is the composer docked under the page (as under a routine report). It is always there, Comment on or off.
- **Notes list, taking no width:** a **Notes** button with a count is **always** in the page bar, Comment on or off, next to Comment. It opens the list as a popover over the page (`<dialog popover="auto">`). It shows your notes in order, then "Asked for feedback": the marked spots still waiting. A click jumps to the spot and closes the list. It opens on its own after Send and on a new version, so you see what happened. The page keeps the full width, in the side panel as well as expanded.
  - *Why not a rail or a bottom drawer:* a rail still costs width while you read. A drawer hides the bottom of the page and competes with the composer. The list is visited, not watched: the pins and the count already show your notes.
- **Where it goes: one bundled message (your decision).** Pins are drafts until **Send** ("Send 3 notes"). Then the whole set plus the global note goes as **one message to the task that made the page**: a new round on that job if it finished, a steer if it is running. A routine's page goes to the project chat, like the report composer. A page from Manta's chat goes to that chat. The "Sent to @x · task #n" line says where.
  - *Why not each note as it's added:* every message starts or steers a round. Five notes would mean five rounds and five regenerations of a page you haven't finished reading. Reviewers in Figma, Vercel and BugHerd also batch before handing off.
- **What the agent sees, per note:** number; marked id and question, or "free pin"; the element (tag, short CSS path, visible text ≤ 120 characters); the note (text, or transcript plus audio link); on desktop, a **cropped screenshot** of the spot. Then the page title, version and artifact id, so it can deliver v4 under the same title.
  - The crop needs a new, narrow desktop bridge: the window captures a rectangle. The web client sends no crop.
- **After a new version:** pins re-attach by marked id, then by text quote. Notes from the sent bundle show **resolved** (green check) on their spot and under "Earlier notes" (hideable). A note whose element is gone is **Not placed** (**proposed, needs your OK**) with its words and "Attach to a spot". New notes start a fresh draft.
- Accessibility: spots and pins are buttons in tab order, Enter opens a note, Esc closes. A free pin needs a pointer; the global note covers the keyboard case.

### E. Tool changes for agents (minimal, backwards compatible)

| Change | Why | Compatibility |
|---|---|---|
| `deliver` gains `kind: "page"` with `path` (an `.html` file in the folder) | One tool for "hand the person something". Versions, project, task and Ready binding already exist there. | Additive. Old kinds untouched. Clients that don't know `page` skip it (iOS does already). |
| Guidance: mockups, charts and research write-ups → `deliver` (`page` / `report`). `serve_page` only when the person asks for a public link. Mark feedback spots with `data-feedback` / `data-feedback-ask`. | Makes "inside Manta" the default. | `serve_page` stays as it is for agents and scripts. |
| Share link (app) → the box copies the page version into `~/.manta/pages/<sub>` through `registerPage` | Reuses hosted pages, their URL shape, TTL and `stop_page`. The existing link artifact is recorded as today. | Links people already have keep working. |
| `widget_show`: width / height become a starting size; the card grows to its content up to a cap, with ⤢; kept with the conversation instead of 24 h (§I) | One inline HTML component for chats and reports | Same tool, same arguments. A call that passes `ttlHours` still gets it. An old app keeps drawing the fixed box. |
| `routine_report` unchanged | Pages from a run attach by run id. | — |

### F. iOS

- **Phase 1 (must not break):** `kind: "page"` decodes as unknown and is skipped, as today. Nothing changes on the phone.
- **Phase 2:** a page row opens a full-screen sheet with the existing hardened widget webview, using a `manta-page://` scheme that fetches with the box token natively and keeps the CSP. Routine reports show their pages the same way. Chat snippets keep showing in the same web view as today's widgets; the phone gains auto-height (the app reads the content height itself; the page gets no message channel) Show all in place, and ⤢ to full screen. An app that hasn't updated keeps drawing today's fixed box, which the box still sends. **Feedback on the phone: the global note only** (the existing composer with voice). Pins stay desktop-only until there is demand.

### G. Phasing

| Step | What you see | Built from |
|---|---|---|
| **1. Pages in Manta** | Agents' mockups open fully expanded over the main section (collapsible to the side panel), not in a browser. Pages show in Ready and Artifacts with versions. **Share link** makes a public copy. A global feedback composer under the page sends to the agent. | `deliver` + `page`, the widget CSP and frame, `will-frame-navigate`, the link hand-off, the Sheet, the composer pattern, hosted pages. Guidance edit. |
| **2. Inline HTML: charts in reports, snippets in chats** | The Ronda pulse report shows its funnel chart in the card, with "numbers as of" in its header. Chat snippets (a small chart, a small mockup) grow to their content and cap; Show all expands them in place; ⤢ opens them over the main section. They no longer expire after 24 h. The phone opens pages read-only and shows snippets as today, auto-height once updated. | One inline HTML component (today's widget card plus auto-height, cap, ⤢) used by the report page and the transcript. Run-to-page link, widget retention change, iOS scheme handler. The Ronda pulse skill writes the page. |
| **3. Research artifacts** | Research arrives as a readable report with quotes, sources and the library entry; findable in Artifacts. The Read panel renders markdown. | Task-to-library link, `MarkdownBody` in the Read panel, a research block, guidance. |
| **4. Pinned feedback** | Comment mode: marked spots, free pins, typed or voice notes, the Notes popover, one Send. The next version shows what was resolved. | The in-page script (spots, clicks, rects), pins store, voice notes, bundle message, crop bridge, re-anchoring. |

Step 1 alone covers "by default mockups open inside Manta" and keeps sharing. Each later step stands alone.

### H. Open questions for you

1. **Share expiry:** keep today's 24 h for shared pages (recommended, no new control), or longer (7 days / never)?
2. **Chat snippets' retention:** kept as long as the conversation (recommended), or a fixed time such as 30 days?
3. **Not placed** group (notes whose element is gone) and the **C** key to drop a pin: yes or no? Neither is in the build unless you say so.

### I. Chart component or HTML component? One inline HTML component for reports and chats

**What the report's chart is:** not a chart component. It is a **page**: plain HTML (here, bars drawn with CSS / SVG) that the routine wrote. It is shown in the same locked frame as any page. Anything HTML can draw shows the same way: a chart, a table, a small mockup.

**What exists in chats today:** `widget_show` puts HTML in the transcript as a **fixed-size** card (the agent picks width / height). It always shows a "sandboxed · no network" line and **expires after 24 h**, after which old chats show "This widget expired". Its lock (`connect-src 'none'`, `sandbox="allow-scripts"`, `src` not `srcdoc`) is exactly the page's.

**Recommendation: unify into one inline HTML component**, used by the transcript and the routine report (mockups 2 and 6):

| | Recommended |
|---|---|
| **Look** | Today's widget card shell: a header (title, a short meta such as "numbers as of 10:40", ⤢) over the locked frame. No row under it. |
| **Height** | Grows to its content (the box's small in-page script reports the height; the app accepts only that message from that frame). The agent's width / height become a starting size, so the transcript doesn't jump while it loads. **Capped** (about 300 px in a chat, more in a report); past the cap it fades out with **Show all**, which expands it **in place**: the transcript or report grows, and Show less folds it back. |
| **Open large** | ⤢ opens it **over the whole main section** directly: the page viewer, without versions, Comment or Share, and without a collapse to the side panel. × returns to the chat or report. |
| **Storage** | Two weights on one renderer: a **chat snippet stays a lightweight snippet** (today's widget store), not an artifact. It gets no Ready row and doesn't appear in Artifacts, so a chat full of small charts doesn't flood them. A **page** is an artifact (versions, Ready, Artifacts, pins, Share). A snippet worth reviewing becomes a page when the agent delivers it. |
| **Expiry** | Snippets are kept with the conversation instead of 24 h (HTML is a few KB; an expired chart in an old chat is lost context). `ttlHours` is still honoured when an agent passes it. |
| **The tool** | `widget_show` stays, with the same arguments, so agents and old prompts keep working. Guidance: a small inline chart or quick visual → `widget_show`; something to keep, review or share → `deliver` kind `page`. |
| **Feedback on a snippet** | None in place: you answer in the chat, which is where the snippet is. Pins are for pages. |
| **iOS** | As §F: today's widget web view; auto-height, Show all in place and ⤢ to full screen once updated; an older app keeps the fixed box. |

The transcript's scroll-to-bottom relies on a widget's reserved box today. With auto-height the card first reserves the agent's starting size. The one later resize is applied while the transcript is pinned to the bottom, so it doesn't jump. @dev must keep that pin behaviour; it is the reason the old design was fixed-size.

## 5. New concepts

| New concept | Asked for, or my proposal | Value | What it takes | Decision |
|---|---|---|---|---|
| Artifact kind **page** (stored HTML, versions, opens in panel) | Asked | Mockups and charts stay in Manta | `deliver` kind, store, served route, frame, panel body | — |
| **Version picker** on a page | Proposal, approved | Reach v1/v2 | Reads superseded rows | Approved |
| **Pages** chip in Artifacts | Proposal, approved | Filter by kind, as for other kinds | One more chip | Approved |
| **Share link** action in the app | Asked | Opt-in public link | Box copies the version via `registerPage` | — |
| Embedded page in a **routine report** | Asked | Charts inside the report | Run-to-page link, embed | — |
| **"numbers as of"** in an embedded page's header | Proposal, approved (moved into the header) | Says how fresh the numbers are | Time from the run | Approved |
| **Research** marker on a report + **library link** | Asked | Research is readable and findable | Task-to-entry link, block in Read panel | — |
| **Marked spots** (`data-feedback`) and **free pins** | Asked | Feedback on the exact element | In-page script, pin store | — |
| **Note popover** (type or voice) | Asked | Fast notes in place | Popover, voice notes | — |
| **Notes list** as a popover from a **Notes** button with a count | Asked ("the pin list"); popover form after your review | See and jump to notes without losing width | A popover in the panel bar | — |
| **Inline HTML component** (auto-height, cap, ⤢) for chats and reports | Asked ("in the report and in the transcript") | One way to show HTML in place | Widget card changes, height message, report embed | — |
| Chat snippets **kept with the conversation** | Proposal | Old chats keep their charts | Widget retention default | Open question 2 |
| **Resolved** pins after a new version | Asked | See what was addressed | Re-anchoring | — |
| **Not placed** group | Proposal | No note silently lands on the wrong text | Re-anchoring threshold | Needs your OK |
| "**C** to pin" keyboard shortcut | Proposal | Speed | One key handler | Needs your OK |
| Crop **screenshot bridge** (desktop) | Asked (screenshot crop) | Agent sees the spot | A narrow preload / main capture | — |

Removed or changed:
- The Read panel stops showing reports as plain text (changed: rendered as markdown).
- The inline widget card changes: auto-height, a cap, ⤢, and its "sandboxed · no network" line removed (your decision 6).
- The hosted-pages lockdown from version 1 is dropped.

## 6. Hand-off notes for @dev (when approved)

- **Must keep:**
  - the frame is `sandbox="allow-scripts"` only, `src` never `srcdoc` (`WidgetBody.tsx` rules);
  - `connect-src 'none'`;
  - no address field;
  - no "sandboxed · no network" label under inline HTML (the user's decision; it replaces the `WidgetBody.tsx` rule that the label is always shown);
  - the transcript stays pinned to the bottom when an inline snippet grows to its height;
  - every control acts or isn't drawn (root `AGENTS.md`);
  - no control or step beyond what is approved here.
- **Platform features:**
  - the side panel stays the native modal `<dialog>` (guide `dialog`, Rule 1); a page opens it in its expanded state;
  - the note popover is `<dialog popover="auto">` (guide `dialog`, Rule 2: "The page stays interactive and is not made inert");
  - the version and share menus are `popover` elements (Rule 3);
  - `command` / `commandfor` invokers are newer than Chromium 126, so open from script there.
- **Messages from the frame:** accept them only when `event.source` is that frame's window. Its origin is the literal `"null"` (guide `validate-origins`, opaque / sandboxed fallback; guide `security` §1.5).
- **Electron main:** add `will-frame-navigate` to the main window (deny any sub-frame navigation other than the page's own URL), alongside the existing `will-navigate` and `setWindowOpenHandler`.
- **Heavy checks** run on Freestyle VMs (box rule).

## Sources

- Electron, *Security* checklist (items 13, 14, 15; "If your goal is to display a website, a browser will be a more secure option"): https://www.electronjs.org/docs/latest/tutorial/security
- Electron 31 `webContents` events (`will-frame-navigate` for iframes; `will-navigate` main frame only): https://github.com/electron/electron/blob/v31.0.0/docs/api/web-contents.md
- G. Orosz, *How Anthropic built Artifacts* (Aug 2024): https://newsletter.pragmaticengineer.com/p/how-anthropic-built-artifacts
- Pluto Security, *Inside Claude Artifacts* (Aug 2026): https://pluto.security/blog/inside-claude-artifacts-how-your-agent-publishes-to-the-web/
- Open WebUI, *Code execution & artifacts* and *Hardening* (iframe CSP, `connect-src 'none'`, allow-same-origin warning): https://docs.openwebui.com/features/chat/code-execution/ · https://docs.openwebui.com/getting-started/advanced-topics/hardening/
- LibreChat, MCP Apps PR #11799 (two-layer sandbox, fail-closed review): https://github.com/danny-avila/LibreChat/pull/11799
- Vercel, *Comments* (pins on preview deployments): https://vercel.com/docs/comments
- BugHerd, *Easy website annotations* (element pins, selector, screenshot): https://bugherd.com/feature/easy-website-annotations
- Marker.io, *What is Marker.io?* (screenshot reports, no on-page pins): https://help.marker.io/en/articles/7046812-what-is-marker-io
- Hypothesis, *Fuzzy anchoring* (selectors and strategies): https://web.hypothes.is/blog/fuzzy-anchoring/
- A. Barrientos, *Keeping text annotations attached when a document changes* (2026; "not placed" over weak matches): https://agustinbarrientos.com/writing/senior-eye/text-annotations
- impeccable skill, `reference/live.md` (element id, classes, tag, first ~80 characters of text; element-local comment coordinates).
- Modern Web Guidance guides: `dialog`, `security`, `validate-origins`.

Not verified: how OpenAI canvas isolates generated HTML.
