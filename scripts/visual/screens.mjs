/**
 * scripts/visual/screens.mjs — THE screen registry.
 *
 * This file is data. It is the only thing you edit to put a screen under
 * visual verification; no test file, no CI step and no script changes.
 * Everything downstream loops over this list:
 *
 *   tests/visual/screens.visual.ts   structure snapshot + pixel baseline
 *   scripts/visual/compare.mjs       app-vs-mockup side-by-side for review
 *
 * Adding a screen:
 *   1. Write docs/screens/<id>/mockup.html (see docs/visual-verification.md).
 *   2. Add a row here.
 *   3. `npm run visual:update` to record the baseline, and commit it.
 *
 * Field notes:
 *   url       Demo-mode URL, relative to the served app. `?demo` boots the
 *             fixture-backed transport — no box, no network, no clock skew.
 *             `&desktop` forces the desktop shell in a browser.
 *   ready     Selector proving boot finished. Gate on something structural.
 *   final     Selector proving the target state is on screen (defaults to
 *             `ready`). Required when `actions` navigates somewhere.
 *   snapshot  Element whose accessibility tree IS the structure contract.
 *             Defaults to `ready`, which is correct whenever `ready` is the
 *             screen's container. It is NOT correct when `ready` merely gates
 *             boot — a text selector snapshots that one text node, producing a
 *             one-line "contract" that would accept any regression. Set this
 *             whenever the captured state lives in a container that does not
 *             exist yet at boot (a dialog opened by `actions`).
 *   actions   Optional async (page) => {} to reach a state that is not a URL.
 *             Keep these to real user gestures — a click a person could make.
 *             If reaching a state needs internal poking, that is a signal the
 *             state should be URL-addressable instead.
 *   viewport  Fixed. Baselines are per-viewport; changing it invalidates them.
 *   mockup    Path (repo-relative) to the design. `null` means "no design
 *             filed yet" — the screen still gets a structure snapshot and a
 *             pixel baseline, but conformance review will report it as
 *             unspecified. Prefer filing the mockup.
 *
 *   phases    Optional string[] of phase names. When present the row is
 *             captured ONCE PER PHASE, advancing the demo stream between
 *             captures, producing <id>-<phase>.{aria.yml,png}. Requires the
 *             row's url to select a stepped demo state.
 *
 *   region    Optional CSS selector for the element to capture instead of the
 *             full page. When set, the pixel assertion captures page.locator(
 *             region) rather than the full-page render, so a component can own
 *             a small baseline that only changes when that component changes —
 *             the header, the composer, a settings card — without re-recording
 *             a whole screen every time. A region row is a SEPARATE row whose
 *             url/ready/final/actions it inherits from its screen; the screen's
 *             own full-page row stays and remains the composition gate. The
 *             region crops the REAL page — it never renders the component in
 *             isolation, because an isolated render can be perfect while the
 *             page it lives on is broken.
 *   mockupReady Optional CSS selector the mockup must show both before `mockupActions`
 *             run and after them. Defaults to `[data-screen]`, which waits on the FIRST such
 *             element — wrong for a mockup that hides all but one screen (agents: only the
 *             open one carries `.on`).
 *   mockupRegion Optional CSS selector inside the mockup HTML, used by
 *             compare.mjs to find the matching region in the design. Defaults
 *             to `region`. It exists because the mockup is a different DOM and
 *             the selector usually differs (e.g. app `nav[role="tablist"]` vs
 *             mockup `.snav`).
 *   surfacesClosed  Hook classes (see AGENTS.md "Mobile CSS hook-class
 *                   contract") of every popup trigger present in this capture
 *                   but NOT opened by it. Committed inventory: a surface that
 *                   appears in EVERY row's list is opened by no capture and is
 *                   therefore unverified. Generate it from the assertion's own
 *                   failure output — never hand-write it.
 *
 *   Structure-root precedence: `snapshot ?? region ?? ready`. Explicit
 *   `snapshot` wins (a dialog opened by actions), then `region` when the row
 *   is a region crop (the component IS the structure contract the reviewer
 *   compares), then `ready`. The comparator and the release gate only ever
 *   cite this one annotation, so the precedence is the spec.
 */

/** @typedef {{
 *   id: string,
 *   title: string,
 *   url: string,
 *   ready: string,
 *   final?: string,
 *   snapshot?: string,
 *   region?: string,
 *   mockupRegion?: string,
 *   surfacesClosed?: string[],
 *   phases?: string[],
 *   actions?: (page: any) => Promise<void>,
 *   viewport: { width: number, height: number },
 *   mockup: string | null,
 * }} Screen */

/** Desktop viewport every desktop screen is captured at. One number, one place. */
export const DESKTOP_VIEWPORT = { width: 1440, height: 900 };


/** Explorer rows: the `explorer` demo state, and the two helpers their gestures share. */
const EXPLORER_URL = "/app/index.html?demo&desktop&state=explorer";

/** Click a file path in a transcript turn (the main session's last turn by default). */
async function exOpen(page, text, scope = '[data-message-id="msg_ex_a1"]') {
  await page.locator(`${scope} .manta-file-link`, { hasText: text }).first().click();
}

/** The mockup is drawn dark; follow the capture's colour scheme like the app does. */
async function exMockupTheme(page) {
  await page.evaluate(() => {
    document.documentElement.dataset.theme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  });
}


/** Topics rows (consolidated work, phase 3): the `topics` demo state, `&variant=` picks the moment of docs/screens/consolidated-work/mockup-r4.html. */
const topicsUrl = (variant) => `/app/index.html?demo&desktop&state=topics&variant=${variant}`;
const TOPICS_MOCKUP = "docs/screens/consolidated-work/mockup-r4.html";
const TOPICS_SURFACES = ["manta-effort-picker-btn", "manta-model-picker-btn", "manta-session-menu-trigger"];
/** The ⋯ of every user message is a popup trigger the row does not open (one entry per message shown). */
const topicsSurfaces = (moreCount) => [...TOPICS_SURFACES, ...Array(moreCount).fill("manta-topic-more")];

/** The mockup shows one of its three moments; follow the capture's colour scheme like the app does. */
const topicsMockup = (moment) => async (page) => {
  await page.evaluate(() => {
    document.documentElement.dataset.theme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  });
  await page.locator(`#mSeg [data-m="${moment}"]`).click();
};

/** Hover the first user message of the chat, then press its ⋯ (a real pointer gesture). */
async function topicsOpenMoveMenu(page) {
  const row = page.locator(".manta-topic-row").filter({ has: page.locator('[data-testid="topic-move-trigger"]') }).first();
  await row.hover();
  await row.locator('[data-testid="topic-move-trigger"]').click();
  await page.locator('[data-testid="topic-move-menu"]').waitFor({ state: "visible" });
}

/** Background-message rows (docs/screens/background-messages): the `background-messages` demo state, `&variant=` picks the transcript. */
const bgMessagesUrl = (variant) => `/app/index.html?demo&desktop&state=background-messages&variant=${variant}`;
/** Taller than the desktop default so the whole chat (six rows and an open question) is in view without scrolling. */
const BGMSG_VIEWPORT = { width: DESKTOP_VIEWPORT.width, height: 1300 };
const BGMSG_TALL_VIEWPORT = { width: DESKTOP_VIEWPORT.width, height: 1450 };
const BGMSG_MOCKUP = "docs/screens/background-messages/proposals.html";
const BGMSG_SURFACES = ["manta-effort-picker-btn", "manta-model-picker-btn", "manta-session-menu-trigger"];
/** The mockup page: pick the proposal tab and the capture's colour scheme (same pairing the app follows). */
const bgMessagesMockup = (tab, data = "full") => async (page) => {
  await page.evaluate(() => {
    document.documentElement.dataset.theme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  });
  await page.locator(`#tabs [data-tab="${tab}"]`).click();
  if (data !== "full") await page.locator(`#data [data-data="${data}"]`).click();
};

/** Background-job card rows: the `background` demo state (six running jobs, one per card state). */
const BACKGROUND_URL = "/app/index.html?demo&desktop&state=background";
// Taller than the desktop default: six cards plus an open Details panel must sit in view without the
// capture scrolling the transcript, or a header overlay lands on the card depending on scroll timing.
/** Agent pages: taller than the desktop default so a whole page is in view (the page scrolls inside its pane). */
const AGENTS_VIEWPORT = { width: DESKTOP_VIEWPORT.width, height: 1500 };
const BACKGROUND_VIEWPORT = { width: DESKTOP_VIEWPORT.width, height: 1600 };
const bgCard = (jobId) => `[data-testid="background-card"][data-job-id="${jobId}"]`;

/** Open a job card's Details disclosure with a real click, then park the pointer. */
async function bgOpenDetails(page, jobId) {
  await page.locator(`${bgCard(jobId)} [data-testid="background-details-toggle"]`).click();
  await page.locator(`${bgCard(jobId)} [data-testid="background-details"]`).waitFor();
  await page.mouse.move(0, 0);
}

/** @type {Screen[]} */
const BASE_SCREENS = [
  {
    id: "welcome",
    title: "Welcome / new session composer (zero projects)",
    // The zero-project state IS this screen: App renders the new-session
    // composer full-panel when the box has no projects yet.
    url: "/app/index.html?demo&desktop&state=empty",
    ready: '[data-screen="welcome"]',
    viewport: DESKTOP_VIEWPORT,
    mockup: "docs/screens/welcome/mockup.html",
    surfacesClosed: [],
  },
  {
    id: "session",
    title: "Session view — rail, header, transcript, ask card, composer",
    // The product's main screen, and the one the marketing hero shows. The
    // fixture's transcript-bearing session is the state the mockup is drawn
    // against: a permission card open, a tool call above it.
    url: "/app/index.html?demo&desktop",
    // The shell root exists from first paint, and it is also the structure
    // contract — the mockup covers rail + header + transcript + composer.
    ready: '[data-screen="session"]',
    // The permission card's heading proves the transcript rendered AND the
    // blocking ask is on screen — the state the design is specified for.
    final: "text=Run a shell command?",
    viewport: DESKTOP_VIEWPORT,
    mockup: "docs/screens/session/mockup.html",
    surfacesClosed: [
      "manta-ctx-pill",
      "manta-effort-picker-btn",
      "manta-model-picker-btn",
      "manta-session-menu-trigger",
    ],
  },
  {
    // The version-skew banner is a blocking, non-dismissible bar that no
    // capture has ever rendered. Same screen, same fixture, one URL param.
    id: "session-version-skew",
    title: "Session view with the version-skew banner (state)",
    url: "/app/index.html?demo&desktop&state=version-skew",
    ready: '[data-screen="session"]',
    final: '[data-screen="session"]',
    viewport: DESKTOP_VIEWPORT,
    // No mockup draws the banner; `null` is the registry's documented way to
    // say "no design filed" and the row still gets structure + pixels.
    mockup: null,
    // Same session shell as the `session` row, rendered without the click
    // action, so it closes the model/effort picker and session-menu triggers
    // (but not the click-only ctx pill). From the coverage gate's failure
    // output — BET-486 requires every non-opening row to declare this.
    surfacesClosed: [
      "manta-ctx-pill",
      "manta-effort-picker-btn",
      "manta-model-picker-btn",
      "manta-session-menu-trigger",
    ],
  },
  {
    // The reconnecting banner (top-severity bar) — driven by the demo state
    // selector reporting a degraded events-WebSocket connection. No design
    // exists; `null` is the registry's documented way to say so.
    id: "session-reconnecting",
    title: "Session view with the reconnecting banner (state)",
    url: "/app/index.html?demo&desktop&state=reconnecting",
    ready: '[data-screen="session"]',
    final: '[data-screen="session"]',
    viewport: DESKTOP_VIEWPORT,
    mockup: null,
    surfacesClosed: [
      "manta-ctx-pill",
      "manta-effort-picker-btn",
      "manta-model-picker-btn",
      "manta-session-menu-trigger",
    ],
  },
  {
    // The incompatible (wire-contract) card — driven by the box being on a
    // different major than the desktop. No design exists.
    id: "session-incompatible",
    title: "Session view with the incompatible banner (state)",
    url: "/app/index.html?demo&desktop&state=incompatible",
    ready: '[data-screen="session"]',
    final: '[data-screen="session"]',
    viewport: DESKTOP_VIEWPORT,
    mockup: null,
    surfacesClosed: [
      "manta-ctx-pill",
      "manta-effort-picker-btn",
      "manta-model-picker-btn",
      "manta-session-menu-trigger",
    ],
  },
  {
    // The update-failed banner — driven by the fake transport reporting an
    // auto-update integrity failure. No design exists.
    id: "session-update-failed",
    title: "Session view with the update-failed banner (state)",
    url: "/app/index.html?demo&desktop&state=update-failed",
    ready: '[data-screen="session"]',
    final: '[data-screen="session"]',
    viewport: DESKTOP_VIEWPORT,
    mockup: null,
    surfacesClosed: [
      "manta-ctx-pill",
      "manta-effort-picker-btn",
      "manta-model-picker-btn",
      "manta-session-menu-trigger",
    ],
  },
  {
    // The server-update "Box needs an upgrade" card — driven by the box being
    // older than the desktop on the same major. No design exists.
    id: "session-server-update",
    title: "Session view with the server-update banner (state)",
    url: "/app/index.html?demo&desktop&state=server-update",
    ready: '[data-screen="session"]',
    final: '[data-screen="session"]',
    viewport: DESKTOP_VIEWPORT,
    mockup: null,
    surfacesClosed: [
      "manta-ctx-pill",
      "manta-effort-picker-btn",
      "manta-model-picker-btn",
      "manta-session-menu-trigger",
    ],
  },
  {
    // The blocking box-upgrade screen (OpenCode V2 cutover C4) in its failed
    // state — the box's migration stopped at pre-flight for lack of disk, so the
    // screen shows "needs 31 GB free, has 3 GB" with Check again. Driven by the
    // demo transport answering GET /api/upgrade with a failed K3 object. The
    // session shell is mounted underneath (the gate is an overlay), so its popup
    // triggers are present in the capture but not opened by it. No design exists.
    //
    // PIXELS ARE A REGION CROP on purpose: a demo panel
    // that fires reads the demo transport doesn't stub, and the resulting error
    // toasts (z-60, top-right) land in a full-page capture at a timing-dependent
    // moment. The gate's own column never overlaps them; the structure contract
    // stays the whole dialog (`snapshot`).
    id: "upgrade-failed",
    title: "Blocking box-upgrade screen — failed on disk space (state)",
    url: "/app/index.html?demo&desktop&state=upgrade-failed",
    ready: '[data-screen="upgrade"]',
    final: '[data-screen="upgrade"]',
    snapshot: '[data-screen="upgrade"]',
    region: "[data-upgrade-body]",
    viewport: DESKTOP_VIEWPORT,
    mockup: null,
    surfacesClosed: [
      "manta-ctx-pill",
      "manta-effort-picker-btn",
      "manta-model-picker-btn",
      "manta-session-menu-trigger",
    ],
  },
  {
    // PHRASED ROW (BET-560) — the mid-stream capture harness. This row's url
    // selects the stepped `stream` demo state, which serves the transcript a
    // few parts at a time and exposes window.__mantaDemoStream. The capture
    // loop advances that stream between phases and produces ONE structure +
    // pixel baseline PER PHASE (`session-stream-{early,mid,late}.{aria.yml,png}`),
    // so a transcript-interpretation migration that flushes at the wrong
    // boundary, jitters markdown mid-stream or half-renders a code fence can
    // no longer ship a byte-identical settled baseline undetected.
    id: "session-stream",
    title: "Session view — mid-stream transcript, early/mid/late phases",
    url: "/app/index.html?demo&desktop&state=stream",
    ready: '[data-screen="session"]',
    // Same default view as the `session` row — the demo opens straight on the
    // transcript-bearing session.
    final: "text=Run a shell command?",
    phases: ["early", "mid", "late"],
    viewport: DESKTOP_VIEWPORT,
    // No design exists for a mid-stream frame — `null` is the registry's
    // documented way to say so; the row still gets structure + pixels.
    mockup: null,
    // Same navigated session shell as the `session` row (ctx-pill, pickers,
    // session menu all present but closed).
    surfacesClosed: [
      "manta-ctx-pill",
      "manta-effort-picker-btn",
      "manta-model-picker-btn",
      "manta-session-menu-trigger",
    ],
  },
  {
    // REGION ROWS for the session view (BET-468). The header strip and the
    // composer each own a small baseline, so two issues touching different
    // session components land in parallel instead of contending over
    // `session-visual-linux.png`. They reuse the `session` row's url/ready/
    // final/actions; only what gets cropped changes. The full-page `session`
    // row stays and remains the composition gate.
    id: "session-header",
    title: "Session — header strip (region)",
    url: "/app/index.html?demo&desktop",
    ready: '[data-screen="session"]',
    final: "text=Run a shell command?",
    // Each chat window stays mounted with its pane hidden (display:none),
    // so scope to the visible pane's header — only the active one is shown.
    region: ".manta-session-header:visible",
    mockupRegion: ".topb",
    viewport: DESKTOP_VIEWPORT,
    mockup: "docs/screens/session/mockup.html",
    surfacesClosed: [
      "manta-ctx-pill",
      "manta-effort-picker-btn",
      "manta-model-picker-btn",
      "manta-session-menu-trigger",
    ],
  },
  {
    id: "session-composer",
    title: "Session — composer (region)",
    url: "/app/index.html?demo&desktop",
    ready: '[data-screen="session"]',
    final: "text=Run a shell command?",
    // See session-header: only the active chat pane's composer is visible.
    region: ".manta-composer:visible",
    mockupRegion: ".composer",
    viewport: DESKTOP_VIEWPORT,
    mockup: "docs/screens/session/mockup.html",
    surfacesClosed: [
      "manta-ctx-pill",
      "manta-effort-picker-btn",
      "manta-model-picker-btn",
      "manta-session-menu-trigger",
    ],
  },
  {
    // Folder picker — the LAST designed screen with no mockup and no gate
    // (BET-562). Opened by the same click a person makes: the folder chip on
    // the new-session welcome screen. The zero-project demo state reaches it
    // with one click and no session setup. The picker is local component
    // state, not a route, so `snapshot` (not `ready`) is the structure root —
    // `ready` only gates boot and would otherwise record the welcome text
    // node, a one-line "contract" that would accept any regression.
    id: "folder-picker",
    title: "Folder picker modal (opened from the new-session folder chip)",
    url: "/app/index.html?demo&desktop&state=empty",
    ready: '[data-screen="welcome"]',
    final: ".manta-folder-picker",
    snapshot: ".manta-folder-picker",
    actions: async (page) => {
      // Open the picker via the zero-state "Browse for a folder…" button.
      // The old "Home" folder chip only renders in the composer (existing-
      // project) branch; ?state=empty has zero projects so the screen is in
      // new-project zero-state, whose opener is this button (BET-663 reorder
      // put the demo on that path). See NewSessionScreen.tsx setPickerOpen.
      await page
        .locator('[data-screen="welcome"]')
        .getByRole("button", { name: "Browse for a folder…" })
        .click();
      await page.waitForSelector(".manta-folder-picker", { state: "visible" });
      // …then click one folder row. The empty-state path is literally "~",
      // which Playwright serialises as `textbox: ~` — YAML's null literal,
      // which its aria snapshot rejects with "Node value should be a string
      // or a sequence". Descending a level (a real user gesture) puts a real
      // path in the field so the structure contract rooted at the modal
      // round-trips (BET-562).
      await page
        .locator(".manta-folder-picker")
        .getByRole("button", { name: "projects" })
        .click();
    },
    viewport: DESKTOP_VIEWPORT,
    mockup: "docs/screens/folder-picker/mockup.html",
    // ?state=empty has zero projects, so the composer (which holds the model
    // and effort picker triggers) never renders — same root cause as the Home
    // chip re-point above. There are no popup triggers in this captured state,
    // so the closed-surface set is empty.
    surfacesClosed: [],
  },
  {
    // The ⋯ session menu is the only entry point for AI-CLI launcher modes
    // (BET-467). It is closed in every other captured state, so without this
    // row the launcher entries appear in no capture at all — the gap that let
    // BET-459 drop them.
    id: "session-menu",
    title: "Session menu — mode switch + session actions (region)",
    url: "/app/index.html?demo&desktop",
    ready: '[data-screen="session"]',
    final: '[role="menu"]',
    region: ".manta-session-menu-dropdown",
    actions: async (page) => {
      await page.getByRole("button", { name: "Session actions" }).click();
    },
    viewport: DESKTOP_VIEWPORT,
    // No design exists for the OPEN menu — docs/screens/session/mockup.html
    // draws the ⋯ button (line 375) but not its dropdown. `null` is the
    // registry's documented way to say "no design filed"; the row still gets
    // a structure snapshot and a pixel baseline.
    mockup: null,
    surfacesClosed: [
      "manta-ctx-pill",
      "manta-effort-picker-btn",
      "manta-model-picker-btn",
    ],
  },
  // BET-511: the model picker's dropdown was previously opened by NO capture —
  // BET-486 recorded it as unverified with every row leaving the trigger
  // closed. This row does the real gesture a user makes (click the model
  // button) so the OPEN dropdown gets a structure snapshot + pixel baseline.
  // Once opened here, `manta-model-picker-btn` is removed from this row's
  // surfacesClosed (it appears once, for the non-active pane still closed).
  {
    id: "model-picker",
    title: "Model picker — open model dropdown (region)",
    url: "/app/index.html?demo&desktop",
    ready: '[data-screen="session"]',
    final: ".manta-model-dropdown",
    region: ".manta-model-dropdown",
    actions: async (page) => {
      await page.locator(".manta-model-picker-btn:visible").first().click();
    },
    viewport: DESKTOP_VIEWPORT,
    // No design exists for the OPEN dropdown — docs/screens/session/mockup.html
    // draws the closed model/effort pills but not their menus. `null` is the
    // registry's documented way to say "no design filed".
    mockup: null,
    surfacesClosed: [
      "manta-ctx-pill",
      "manta-effort-picker-btn",
      "manta-session-menu-trigger",
    ],
  },
  {
    // The effort picker is only openable when the active model has selectable
    // variants; the fixture's two default models have none, so the effort
    // button starts disabled ("High"). This row first selects a variant-bearing
    // model (a real user gesture through the model picker), which enables the
    // effort button, then clicks it to open the effort dropdown.
    id: "effort-picker",
    title: "Effort picker — open effort/variant dropdown (region)",
    url: "/app/index.html?demo&desktop",
    ready: '[data-screen="session"]',
    final: ".manta-effort-dropdown",
    region: ".manta-effort-dropdown",
    actions: async (page) => {
      await page.locator(".manta-model-picker-btn:visible").first().click();
      // Model rows render as listbox options now (MenuOption, BET-644) — the
      // row that enables the effort segment is an option, not a button.
      await page.getByRole("option", { name: "Claude Opus 4.7 Rationale" }).click();
      await page.locator(".manta-effort-picker-btn:visible").first().click();
    },
    viewport: DESKTOP_VIEWPORT,
    mockup: null,
    surfacesClosed: [
      "manta-ctx-pill",
      "manta-model-picker-btn",
      "manta-session-menu-trigger",
    ],
  },
  {
    // The context pill's popover was also opened by no capture (BET-511). This
    // row clicks the pill — the one real gesture that reveals the context
    // breakdown — so the OPEN popover gets structure + pixels. Once opened,
    // `manta-ctx-pill` is gone from this row's surfacesClosed; the model/effort
    // pickers and session menu remain closed here.
    id: "ctx-pill",
    title: "Context pill — open context popover (region)",
    url: "/app/index.html?demo&desktop",
    ready: '[data-screen="session"]',
    final: ".manta-ctx-popover",
    region: ".manta-ctx-popover",
    actions: async (page) => {
      await page.locator(".manta-ctx-pill:visible").first().click();
    },
    viewport: DESKTOP_VIEWPORT,
    mockup: null,
    surfacesClosed: [
      "manta-effort-picker-btn",
      "manta-model-picker-btn",
      "manta-session-menu-trigger",
    ],
  },
  {
    // BET-659 §Design conformance: the state this issue actually finishes —
    // the panel chrome with an empty Links tab. `final`/`region`/`mockupRegion`
    // crop the real page via the required `.manta-artifacts-panel` hook; the
    // row compares it against `docs/screens/artifacts/mockup.html` (`.mk-empty`).
    // Body rows for Links/Images/Files contents stay OUT (BET-660 adds them).
    id: "artifacts-empty",
    title: "Artifacts panel — empty Links tab",
    url: "/app/index.html?demo&desktop",
    ready: '[data-screen="session"]',
    final: ".manta-artifacts-panel",
    region: ".manta-artifacts-panel",
    mockupRegion: ".mk-empty",
    mockup: "docs/screens/artifacts/mockup.html",
    viewport: DESKTOP_VIEWPORT,
    actions: async (page) => {
      await page
        .locator('[aria-label="Show artifacts"]')
        .filter({ visible: true })
        .first()
        .click();
    },
    surfacesClosed: [
      "manta-ctx-pill",
      "manta-effort-picker-btn",
      "manta-model-picker-btn",
      "manta-session-menu-trigger",
    ],
  },
  {
    // BET-661: the preview overlay, opened from the Images tab's first row.
    // `snapshot`/`region` are set explicitly because the overlay does not exist
    // at boot — without `snapshot`, the structure root would fall back to
    // `ready` and snapshot the whole app shell instead of the dialog
    // (screens.mjs:26-29, 68-72). The row uses the isolated `artifacts` demo
    // state, which seeds one image artifact via a data: URL so the overlay
    // renders without a box. The mockup's `.mk-preview` shows the image
    // renderer — that is the one under pixel conformance; PDF/text renderers
    // are covered by the unit tests + manual checks.
    id: "artifacts-preview",
    title: "Artifacts panel — preview overlay",
    url: "/app/index.html?demo&state=artifacts&desktop",
    ready: '[data-screen="session"]',
    final: ".manta-artifact-preview",
    snapshot: ".manta-artifact-preview",
    region: ".manta-artifact-preview",
    mockupRegion: ".mk-preview",
    mockup: "docs/screens/artifacts/mockup.html",
    viewport: DESKTOP_VIEWPORT,
    actions: async (page) => {
      await page
        .locator('[aria-label="Show artifacts"]')
        .filter({ visible: true })
        .first()
        .click();
      await page.getByRole("tab", { name: /Images/ }).click();
      await page.getByRole("button", { name: /Screenshot/ }).first().click();
    },
    surfacesClosed: [
      "manta-ctx-pill",
      "manta-effort-picker-btn",
      "manta-model-picker-btn",
      "manta-session-menu-trigger",
    ],
  },
  {
    // BET-660 §Design conformance — one region row per real tab. All crop the
    // real `.manta-artifacts-panel` against the same mockup; they differ only
    // in the tab the `actions` gesture selects and the `mockupRegion` compared.
    id: "artifacts-links",
    title: "Artifacts panel — Links tab",
    url: "/app/index.html?demo&desktop",
    ready: '[data-screen="session"]',
    final: ".manta-artifacts-panel",
    region: ".manta-artifacts-panel",
    mockupRegion: ".mk-links",
    mockup: "docs/screens/artifacts/mockup.html",
    viewport: DESKTOP_VIEWPORT,
    actions: async (page) => {
      await page
        .locator('[aria-label="Show artifacts"]')
        .filter({ visible: true })
        .first()
        .click();
    },
    surfacesClosed: [
      "manta-ctx-pill",
      "manta-effort-picker-btn",
      "manta-model-picker-btn",
      "manta-session-menu-trigger",
    ],
  },
  {
    id: "artifacts-images",
    title: "Artifacts panel — Images tab",
    url: "/app/index.html?demo&desktop",
    ready: '[data-screen="session"]',
    final: ".manta-artifacts-panel",
    region: ".manta-artifacts-panel",
    mockupRegion: ".mk-images",
    mockup: "docs/screens/artifacts/mockup.html",
    viewport: DESKTOP_VIEWPORT,
    actions: async (page) => {
      await page
        .locator('[aria-label="Show artifacts"]')
        .filter({ visible: true })
        .first()
        .click();
      await page.getByRole("tab", { name: /Images/ }).click();
    },
    surfacesClosed: [
      "manta-ctx-pill",
      "manta-effort-picker-btn",
      "manta-model-picker-btn",
      "manta-session-menu-trigger",
    ],
  },
  {
    id: "artifacts-files",
    title: "Artifacts panel — Files tab",
    url: "/app/index.html?demo&desktop",
    ready: '[data-screen="session"]',
    final: ".manta-artifacts-panel",
    region: ".manta-artifacts-panel",
    mockupRegion: ".mk-files",
    mockup: "docs/screens/artifacts/mockup.html",
    viewport: DESKTOP_VIEWPORT,
    actions: async (page) => {
      await page
        .locator('[aria-label="Show artifacts"]')
        .filter({ visible: true })
        .first()
        .click();
      await page.getByRole("tab", { name: /Files/ }).click();
    },
    surfacesClosed: [
      "manta-ctx-pill",
      "manta-effort-picker-btn",
      "manta-model-picker-btn",
      "manta-session-menu-trigger",
    ],
  },
  // BET-1322: the inline-widget design's conformance regions. BOTH renderers
  // (desktop React, iOS Swift) are stage 2 — there is no app demo route yet,
  // so these are MOCKUP-ONLY rows: they capture the design itself (docs/screens/
  // widgets/mockup.html, served from the repo root) rather than a real screen.
  // Each row's `url`/`ready`/`region` point at the mockup's conformance region
  // declared in its header comment. When a renderer lands, a follow-up replaces
  // `url`/`ready`/`region` with the app's real demo state — do not invent an
  // app route here (BET-1322). The rows pin the mockup so the region is
  // registered, captured and reviewed; `mockupRegion` is omitted because the
  // region IS the mockup (compare.mjs has nothing separate to diff against).
  {
    id: "widgets-desktop",
    title: "Widget design — desktop transcript, two live widgets (mockup-only, stage 2)",
    url: "/docs/screens/widgets/mockup.html",
    ready: ".mk-desktop",
    region: ".mk-desktop",
    viewport: DESKTOP_VIEWPORT,
    mockup: "docs/screens/widgets/mockup.html",
    surfacesClosed: [],
  },
  {
    id: "widgets-anatomy",
    title: "Widget design — the frame, annotated (mockup-only, stage 2)",
    url: "/docs/screens/widgets/mockup.html",
    ready: ".mk-anatomy",
    region: ".mk-anatomy",
    viewport: DESKTOP_VIEWPORT,
    mockup: "docs/screens/widgets/mockup.html",
    surfacesClosed: [],
  },
  {
    id: "widgets-ios-live",
    title: "Widget design — iOS live window, live/snapshot/placeholder (mockup-only, stage 2)",
    url: "/docs/screens/widgets/mockup.html",
    ready: ".mk-ios-live",
    region: ".mk-ios-live",
    viewport: DESKTOP_VIEWPORT,
    mockup: "docs/screens/widgets/mockup.html",
    surfacesClosed: [],
  },
  {
    id: "widgets-ios-sheet",
    title: "Widget design — iOS expanded sheet (mockup-only, stage 2)",
    url: "/docs/screens/widgets/mockup.html",
    ready: ".mk-ios-sheet",
    region: ".mk-ios-sheet",
    viewport: DESKTOP_VIEWPORT,
    mockup: "docs/screens/widgets/mockup.html",
    surfacesClosed: [],
  },
  {
    id: "widgets-ios-degraded",
    title: "Widget design — iOS degraded states (mockup-only, stage 2)",
    url: "/docs/screens/widgets/mockup.html",
    ready: ".mk-ios-degraded",
    region: ".mk-ios-degraded",
    viewport: DESKTOP_VIEWPORT,
    mockup: "docs/screens/widgets/mockup.html",
    surfacesClosed: [],
  },

  // ---- Routines (docs/screens/routines) ----------------------------------
  // Every row boots the `routines` demo state (Thu 30 Oct 2025 10:01) and
  // reaches its screen with real gestures. `ready` is the app shell (the
  // Routines pane does not exist until the sidebar row opens it); `final` is
  // the pane under review. `mockupActions` clicks the mockup's own tab.
  {
    id: "routines-overview",
    title: "Routines page — needs you, unread, queue, routines",
    url: "/app/index.html?demo&state=routines&desktop",
    ready: '[data-screen="session"]',
    final: ".manta-routines-pane",
    region: ".manta-routines-pane",
    actions: async (page) => {
      await page.getByRole("button", { name: "Open Routines" }).click();
      await page.waitForSelector(".manta-routines-table", { state: "visible" });
    },
    mockup: "docs/screens/routines/mockup.html",
    mockupActions: async (page) => {
      await page.click('[data-s="overview"]');
    },
    mockupRegion: ".mainpane",
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn","manta-model-picker-btn","manta-session-menu-trigger"],
  },
  {
    id: "routines-detail",
    title: "One routine — the run list and the selected run's report (the run inbox)",
    url: "/app/index.html?demo&state=routines&desktop",
    ready: '[data-screen="session"]',
    final: ".manta-routines-detail",
    region: ".manta-routines-detail",
    actions: async (page) => {
      await page.getByRole("button", { name: "Open Routines" }).click();
      await page.locator(".manta-routines-table").getByText("Daily analytics digest").click();
      // The newest unread run is selected and reads itself: wait for its dot to go.
      await page.waitForSelector(".manta-routines-reading .manta-routines-report", { state: "visible" });
      await page.waitForSelector('.manta-routines-runlist [aria-selected="true"] .invisible', { state: "attached" });
      await page.mouse.move(0, 0);
    },
    mockup: "docs/screens/routines/run-inbox-options.html",
    mockupActions: async (page) => {
      await page.click('[data-s="b"]');
    },
    mockupRegion: ".screen.on",
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn","manta-model-picker-btn","manta-session-menu-trigger"],
  },
  {
    id: "routines-about",
    title: "One routine — About selected: hero, memory, instructions, settings",
    url: "/app/index.html?demo&state=routines&desktop",
    ready: '[data-screen="session"]',
    final: ".manta-routines-memory",
    region: ".manta-routines-detail",
    actions: async (page) => {
      await page.getByRole("button", { name: "Open Routines" }).click();
      await page.locator(".manta-routines-table").getByText("Daily analytics digest").click();
      await page.waitForSelector(".manta-routines-reading .manta-routines-report", { state: "visible" });
      await page.getByRole("option", { name: /About this routine/ }).click();
      await page.waitForSelector(".manta-routines-memory", { state: "visible" });
      await page.mouse.move(0, 0);
    },
    mockup: null,
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn","manta-model-picker-btn","manta-session-menu-trigger"],
  },
  {
    id: "routines-run",
    title: "One run — header, run bar, instructions, report card",
    url: "/app/index.html?demo&state=routines&desktop",
    ready: '[data-screen="session"]',
    final: ".manta-routines-report",
    region: ".manta-routines-run",
    actions: async (page) => {
      await page.getByRole("button", { name: "Open Routines" }).click();
      await page.locator(".manta-routines-table").getByText("Daily analytics digest").click();
      // The selected run's report is in the reading pane; the transcript is one click further.
      await page.waitForSelector(".manta-routines-reading .manta-routines-report", { state: "visible" });
      await page.getByRole("button", { name: "See transcript" }).click();
      await page.waitForSelector(".manta-routines-run", { state: "visible" });
      await page.waitForSelector(".manta-routines-report", { state: "visible" });
    },
    mockup: "docs/screens/routines/mockup.html",
    mockupActions: async (page) => {
      await page.click('[data-s="run"]');
    },
    mockupRegion: ".mainpane",
    viewport: DESKTOP_VIEWPORT,
    // (the routine's composer is the lightened one: no model / effort pickers of its own, only the header's)
    surfacesClosed: ["manta-effort-picker-btn","manta-model-picker-btn","manta-session-menu-trigger"],
  },
  {
    id: "routines-create",
    title: "New routine modal",
    url: "/app/index.html?demo&state=routines&desktop",
    ready: '[data-screen="session"]',
    final: ".manta-routines-editor",
    region: ".manta-routines-editor",
    actions: async (page) => {
      await page.getByRole("button", { name: "Open Routines" }).click();
      await page.getByRole("button", { name: "New routine" }).first().click();
      await page.waitForSelector(".manta-routines-editor", { state: "visible" });
      // The mockup draws the form filled in: type it the way a person would.
      await page.getByLabel("Name", { exact: true }).fill("Weekly bug triage — ethernal");
      await page
        .getByLabel("What should it do each time?")
        .fill(
          "Read the bug reports opened or updated in the last 7 days (GitHub issues labelled bug + Sentry new issues). De-duplicate, give each a priority P0–P3 with one line of reasoning, and list the top 5 to fix this week. Ask me before closing anything.",
        );
      await page.locator(".manta-routines-editor").getByRole("button", { name: "Weekly", exact: true }).click();
      await page.getByLabel("Time", { exact: true }).fill("10:00");
    },
    mockup: "docs/screens/routines/mockup.html",
    mockupActions: async (page) => {
      await page.click('[data-s="create"]');
    },
    mockupRegion: ".screen.on .modal",
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn","manta-model-picker-btn","manta-session-menu-trigger"],
  },
  {
    id: "routines-created-card",
    title: "Created-from-chat card in the transcript",
    url: "/app/index.html?demo&state=routines-chat&desktop",
    ready: '[data-screen="session"]',
    final: ".manta-routines-created-card",
    region: ".manta-routines-created-card",
    mockup: "docs/screens/routines/mockup.html",
    mockupActions: async (page) => {
      await page.click('[data-s="chat"]');
    },
    mockupRegion: ".screen.on .rcard",
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn","manta-model-picker-btn","manta-session-menu-trigger"],
  },
  {
    id: "routines-convert",
    title: "Follow-up → routine modal",
    url: "/app/index.html?demo&state=routines&desktop",
    ready: '[data-screen="session"]',
    final: ".manta-routines-convert",
    region: ".manta-routines-convert",
    actions: async (page) => {
      // "Make it a routine" lives on a follow-up row of the chat's ⏰ card.
      await page.getByText("Deploy new billing service").first().click();
      await page.getByRole("button", { name: "schedules" }).click();
      await page.getByRole("button", { name: "Make it a routine" }).nth(1).click();
      await page.waitForSelector(".manta-routines-convert", { state: "visible" });
      await page.getByText("Write up what changed in the billing service this week").first().waitFor();
    },
    mockup: "docs/screens/routines/mockup.html",
    mockupActions: async (page) => {
      await page.click('[data-s="toroutine"]');
    },
    mockupRegion: ".screen.on .modal",
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn","manta-effort-picker-btn","manta-model-picker-btn","manta-model-picker-btn","manta-session-menu-trigger","manta-session-menu-trigger"],
  },
  {
    id: "routines-tochat",
    title: "Routine → chat modal",
    url: "/app/index.html?demo&state=routines&desktop",
    ready: '[data-screen="session"]',
    final: ".manta-routines-tochat",
    region: ".manta-routines-tochat",
    actions: async (page) => {
      await page.getByRole("button", { name: "Open Routines" }).click();
      await page.locator(".manta-routines-table").getByText("Daily analytics digest").click();
      // The destination chip lives in the About pane.
      await page.getByRole("option", { name: /About this routine/ }).click();
      await page.waitForSelector(".manta-routines-memory", { state: "visible" });
      await page.getByRole("button", { name: /New session each run/ }).click();
      await page.getByRole("option", { name: /Inside a chat/ }).click();
      await page.waitForSelector(".manta-routines-tochat", { state: "visible" });
    },
    mockup: "docs/screens/routines/mockup.html",
    mockupActions: async (page) => {
      await page.click('[data-s="tochat"]');
    },
    mockupRegion: ".screen.on .modal",
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn","manta-model-picker-btn","manta-session-menu-trigger"],
  },

  // ---- Topics in the project chat (docs/screens/consolidated-work, phase 3) ----
  // Every row boots the `topics` demo state; a moment is a `variant`, a state inside a moment is reached with real gestures.
  // ---- Background messages in a chat (docs/screens/background-messages, proposal A) ----
  {
    id: "background-messages-rows",
    title: "Project chat — scheduled check, message from another chat, tracker question and a webhook that asks, each one source row (a person's messages stay bubbles)",
    url: bgMessagesUrl("rows"),
    ready: '[data-screen="session"]',
    final: '[data-testid="background-source-row"]',
    mockup: BGMSG_MOCKUP,
    mockupReady: "#transcript .divider",
    mockupActions: bgMessagesMockup("a"),
    mockupRegion: ".chatcol",
    viewport: BGMSG_VIEWPORT,
    surfacesClosed: BGMSG_SURFACES,
  },
  {
    id: "background-messages-grouped",
    title: "Project chat — an evening of background events: runs fold into 'N background updates' blocks (one line per source, ×N, failures listed), the question breaks out, task result keeps its card",
    url: bgMessagesUrl("grouped"),
    ready: '[data-screen="session"]',
    final: '[data-testid="background-group"]',
    mockup: BGMSG_MOCKUP,
    mockupReady: "#transcript .divider",
    mockupActions: bgMessagesMockup("b"),
    mockupRegion: ".chatcol",
    viewport: BGMSG_TALL_VIEWPORT,
    surfacesClosed: BGMSG_SURFACES,
  },
  {
    id: "background-messages-grouped-open",
    title: "Project chat — the first block opened: each event is its own source row, in order",
    url: bgMessagesUrl("grouped"),
    ready: '[data-screen="session"]',
    final: '[data-testid="background-group"]',
    actions: async (page) => {
      await page.locator('[data-testid="background-group"] > summary').first().click();
      await page.locator('[data-testid="background-group"][open] [data-testid="background-source-row"]').first().waitFor();
      await page.mouse.move(0, 0);
    },
    mockup: BGMSG_MOCKUP,
    mockupReady: "#transcript .divider",
    mockupActions: async (page) => {
      await bgMessagesMockup("b")(page);
      await page.locator("details.grp > summary").first().click();
    },
    mockupRegion: ".chatcol",
    viewport: BGMSG_TALL_VIEWPORT,
    surfacesClosed: BGMSG_SURFACES,
  },
  {
    id: "background-messages-old",
    title: "Project chat — an older box (no origin on the wire): every message drawn as typed text, exactly as before",
    url: bgMessagesUrl("old"),
    ready: '[data-screen="session"]',
    mockup: BGMSG_MOCKUP,
    mockupReady: "#transcript .divider",
    mockupActions: bgMessagesMockup("today"),
    mockupRegion: ".chatcol",
    viewport: BGMSG_TALL_VIEWPORT,
    surfacesClosed: BGMSG_SURFACES,
  },
  {
    id: "topics-new",
    title: "Project chat — a brand-new project (no topics yet: no All topics button)",
    url: topicsUrl("new"),
    ready: '[data-screen="session"]',
    mockup: TOPICS_MOCKUP,
    mockupActions: topicsMockup(1),
    mockupRegion: ".conv",
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: TOPICS_SURFACES,
  },
  {
    id: "topics-two",
    title: "Project chat — two topics going, two plain-chat rounds, a 'This became a topic' line and a card",
    url: topicsUrl("two"),
    ready: '[data-screen="session"]',
    final: '[data-testid="topic-card"]',
    mockup: TOPICS_MOCKUP,
    mockupActions: topicsMockup(2),
    mockupRegion: ".conv",
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: topicsSurfaces(4),
  },
  {
    id: "topics-back",
    title: "Project chat — back after a week (cards, Since you were here)",
    url: topicsUrl("back"),
    ready: '[data-screen="session"]',
    final: '[data-testid="topic-card"]',
    actions: async (page) => {
      await page.locator('[data-testid="topic-card"]').first().waitFor();
      await page.mouse.move(0, 0);
    },
    mockup: TOPICS_MOCKUP,
    mockupActions: topicsMockup(3),
    mockupRegion: ".conv",
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: topicsSurfaces(5),
  },
  {
    id: "topics-move",
    title: "Project chat — ⋯ → Move to topic… open on a user message",
    url: topicsUrl("move"),
    ready: '[data-screen="session"]',
    final: '[data-testid="topic-move-menu"]',
    actions: topicsOpenMoveMenu,
    mockup: TOPICS_MOCKUP,
    mockupActions: async (page) => {
      await topicsMockup(3)(page);
      await page.locator('[data-act="menu"]').first().click();
    },
    mockupRegion: ".conv",
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: topicsSurfaces(3),
  },
  {
    id: "topics-panel",
    title: "Project chat — All topics open in the right slot",
    url: topicsUrl("panel"),
    ready: '[data-screen="session"]',
    final: '[data-testid="all-topics-panel"]',
    actions: async (page) => {
      await page.locator('[data-testid="all-topics-button"]').click();
      await page.locator('[data-testid="all-topics-panel"]').waitFor({ state: "visible" });
      await page.mouse.move(0, 0);
    },
    mockup: TOPICS_MOCKUP,
    mockupActions: async (page) => {
      await topicsMockup(3)(page);
      await page.locator("#hdrR button").first().click();
    },
    mockupRegion: "#main",
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: topicsSurfaces(5),
  },
  {
    id: "topics-outcome",
    title: "Project chat — outcome cards: done with links, went quiet, dropped",
    url: topicsUrl("outcome"),
    ready: '[data-screen="session"]',
    final: '[data-testid="topic-outcome"]',
    actions: async (page) => {
      await page.locator('[data-testid="topic-outcome"]').first().waitFor();
      await page.mouse.move(0, 0);
    },
    mockup: TOPICS_MOCKUP,
    mockupActions: async (page) => {
      await topicsMockup(3)(page);
    },
    mockupRegion: ".conv",
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: topicsSurfaces(3),
  },
  // ---- The sidebar's Projects list (docs/screens/consolidated-work, live feedback phase 3) ----
  // Every row boots the `workspaces` demo state; the region is the sidebar, compared with the mockup's `#sb` (`renderSb`). `oldbox` is today's sidebar (no
  // `conversation` from the box), which the mockup does not draw.
  ...[
    ["running", "Projects list — one row per workspace: dots running / waiting / idle, the selected row solid"],
    ["waiting", "Projects list — three workspaces waiting on you"],
    ["terminal", "Projects list — a workspace with two terminal windows: ordinary rows under its row"],
    ["transient", "Projects list — an old chat on screen: the one transient row under its workspace"],
    ["manta", "Projects list — Manta's row opens the one Manta conversation (no list, no New conversation)"],
    ["mixed", "Projects list — a workspace the box sent no conversation for keeps today's group"],
    ["oldbox", "Projects list — an older box: today's sidebar, unchanged"],
  ].map(([variant, title]) => ({
    id: `workspaces-${variant}`,
    title,
    url: `/app/index.html?demo&desktop&state=workspaces&variant=${variant}`,
    ready: '[data-screen="session"]',
    region: '[data-testid="sidebar"]',
    mockup: variant === "oldbox" ? null : TOPICS_MOCKUP,
    ...(variant === "oldbox" ? {} : { mockupActions: topicsMockup(3), mockupReady: "#sb .srow", mockupRegion: "#sb" }),
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: TOPICS_SURFACES,
  })),
  {
    id: "topics-unsupported",
    title: "Project chat — a box without topics: the phase-1 chat, nothing added",
    url: topicsUrl("unsupported"),
    ready: '[data-screen="session"]',
    mockup: null,
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: TOPICS_SURFACES,
  },

  // ---- File explorer (docs/screens/explorer) -----------------------------
  // Every row boots the `explorer` demo state and reaches its screen with real
  // gestures: clicking a path in the transcript, the sidebar / tree toggles,
  // the quick-open button. `exOpen` clicks a transcript path; the file bytes
  // come from the demo's pretend file system (src/renderer/api/demoExplorerFs.ts).
  // The mockup is drawn dark, so every mockupActions sets its theme to match the
  // capture's colour scheme (compare.mjs: VISUAL_COLOR_SCHEME, default light).
  {
    id: "explorer-default",
    title: "File explorer — open on docs/peek-scope.md, tree closed",
    url: EXPLORER_URL,
    ready: '[data-screen="session"]',
    final: ".manta-explorer-md",
    actions: async (page) => {
      await exOpen(page, "docs/peek-scope.md");
      await page.waitForSelector(".manta-explorer-footer", { state: "visible" });
      await page.mouse.move(0, 0);
    },
    mockup: "docs/screens/explorer/mockup.html",
    mockupActions: exMockupTheme,
    mockupRegion: ".mk-win-default",
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn","manta-model-picker-btn","manta-session-menu-trigger"],
  },
  {
    id: "explorer-tree",
    title: "File explorer — sidebar hidden, tree open, code at a line",
    url: EXPLORER_URL,
    ready: '[data-screen="session"]',
    final: ".manta-explorer-tree",
    actions: async (page) => {
      await exOpen(page, "src/server/peek.mjs:28");
      await page.waitForSelector(".manta-explorer-code", { state: "visible" });
      await page.getByRole("button", { name: "Hide sidebar" }).click();
      await page.getByRole("button", { name: "Show file tree" }).click();
      await page.waitForSelector(".manta-explorer-tree", { state: "visible" });
      await page.locator(".manta-explorer-tree").getByRole("treeitem", { name: /docs/ }).click();
      await page.getByRole("treeitem", { name: /peek-scope\.md/ }).waitFor();
      await page.mouse.move(0, 0);
    },
    mockup: "docs/screens/explorer/mockup.html",
    mockupActions: exMockupTheme,
    mockupRegion: ".mk-win-tree",
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn","manta-model-picker-btn","manta-session-menu-trigger"],
  },
  {
    id: "explorer-expanded",
    title: "File explorer — expanded, transcript folded to the rail",
    url: EXPLORER_URL,
    ready: '[data-screen="session"]',
    final: ".manta-explorer-rail",
    actions: async (page) => {
      await exOpen(page, "src/server/peek.mjs:28");
      await page.waitForSelector(".manta-explorer-code", { state: "visible" });
      await page.getByRole("button", { name: "Expand" }).click();
      await page.waitForSelector(".manta-explorer-rail", { state: "visible" });
      await page.mouse.move(0, 0);
    },
    mockup: "docs/screens/explorer/mockup.html",
    mockupActions: exMockupTheme,
    mockupRegion: ".mk-win-expanded",
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn","manta-model-picker-btn","manta-session-menu-trigger"],
  },
  {
    id: "explorer-links",
    title: "Path links in the transcript — every link state",
    url: EXPLORER_URL,
    ready: '[data-screen="session"]',
    final: '[data-message-id="msg_ex_links"] .manta-file-link',
    region: '[data-message-id="msg_ex_links"]',
    actions: async (page) => {
      await page.getByText("routines-ui", { exact: true }).first().click();
      await page.waitForSelector('[data-message-id="msg_ex_links"] .manta-file-link', { state: "visible" });
      await page.mouse.move(0, 0);
    },
    mockup: "docs/screens/explorer/mockup.html",
    mockupActions: exMockupTheme,
    mockupRegion: ".mk-links .amsg",
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn","manta-effort-picker-btn","manta-model-picker-btn","manta-model-picker-btn","manta-session-menu-trigger","manta-session-menu-trigger"],
  },
  {
    id: "explorer-states",
    title: "File explorer — empty (nothing open yet)",
    url: EXPLORER_URL,
    ready: '[data-screen="session"]',
    final: ".manta-explorer-state",
    region: ".manta-explorer-state",
    actions: async (page) => {
      await page.getByRole("button", { name: "Show file explorer" }).click();
      await page.waitForSelector(".manta-explorer-state", { state: "visible" });
      await page.mouse.move(0, 0);
    },
    mockup: "docs/screens/explorer/mockup.html",
    mockupActions: exMockupTheme,
    mockupRegion: ".mk-states .refuse:nth-child(1)",
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn","manta-model-picker-btn","manta-session-menu-trigger"],
  },
  {
    id: "explorer-states-error",
    title: "File explorer — couldn't load (the box didn't answer)",
    url: EXPLORER_URL,
    ready: '[data-screen="session"]',
    final: ".manta-explorer-state",
    region: ".manta-explorer-state",
    actions: async (page) => {
      await page.getByText("routines-ui", { exact: true }).first().click();
      await exOpen(page, "~/notes/flaky.md", '[data-message-id="msg_ex_cant"]');
      await page.waitForSelector(".manta-explorer-state", { state: "visible" });
      await page.getByText("Couldn’t load this file").waitFor();
      await page.mouse.move(0, 0);
    },
    mockup: "docs/screens/explorer/mockup.html",
    mockupActions: exMockupTheme,
    mockupRegion: ".mk-states .refuse:nth-child(3)",
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn","manta-effort-picker-btn","manta-model-picker-btn","manta-model-picker-btn","manta-session-menu-trigger","manta-session-menu-trigger"],
  },
  {
    id: "explorer-states-loading",
    title: "File explorer — loading skeleton (slow box)",
    url: EXPLORER_URL,
    ready: '[data-screen="session"]',
    final: '.manta-explorer-state[aria-label="Loading"]',
    region: ".manta-explorer-state",
    actions: async (page) => {
      await page.getByText("routines-ui", { exact: true }).first().click();
      await exOpen(page, "~/notes/slow.md", '[data-message-id="msg_ex_cant"]');
      await page.waitForSelector('.manta-explorer-state[aria-label="Loading"]', { state: "visible" });
      await page.mouse.move(0, 0);
    },
    mockup: "docs/screens/explorer/mockup.html",
    mockupActions: exMockupTheme,
    mockupRegion: ".mk-states .refuse:nth-child(2)",
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn","manta-effort-picker-btn","manta-model-picker-btn","manta-model-picker-btn","manta-session-menu-trigger","manta-session-menu-trigger"],
  },
  {
    id: "explorer-narrow",
    title: "File explorer in a narrow window — opens Expanded",
    url: EXPLORER_URL,
    ready: '[data-screen="session"]',
    final: ".manta-explorer-rail",
    actions: async (page) => {
      await exOpen(page, "src/server/peek.mjs:28");
      await page.waitForSelector(".manta-explorer-rail", { state: "visible" });
      await page.mouse.move(0, 0);
    },
    mockup: "docs/screens/explorer/mockup.html",
    mockupActions: exMockupTheme,
    mockupRegion: ".mk-win-expanded",
    viewport: { width: 900, height: 700 },
    surfacesClosed: ["manta-effort-picker-btn","manta-model-picker-btn","manta-session-menu-trigger"],
  },
  {
    // The reported bug: macOS, sidebar hidden, a top banner. The banner is the
    // window's top-left element, so IT clears the traffic lights and the header
    // below it does not. The registry has no platform field, so the row emulates
    // macOS itself: the platform is read once at module load, hence init script
    // + reload (the same emulation tests/visual/window-controls.visual.ts uses).
    id: "explorer-banner-hidden-sidebar",
    title: "File explorer — macOS, sidebar hidden, reconnecting banner owns the traffic-light corner",
    url: "/app/index.html?demo&desktop&state=reconnecting",
    ready: '[data-screen="session"]',
    final: ".manta-explorer-top",
    actions: async (page) => {
      await page.addInitScript(() => {
        Object.defineProperty(navigator, "platform", { get: () => "MacIntel" });
        Object.defineProperty(navigator, "userAgentData", { get: () => ({ platform: "macOS" }) });
        localStorage.setItem("manta:sidebarHidden", "1");
      });
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector('[role="status"]', { state: "visible" });
      await page.getByRole("button", { name: "Show file explorer" }).click();
      await page.waitForSelector(".manta-explorer-top", { state: "visible" });
      await page.mouse.move(0, 0);
    },
    mockup: "docs/screens/explorer/mockup.html",
    mockupActions: exMockupTheme,
    mockupRegion: ".mk-win-banner",
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn","manta-model-picker-btn","manta-session-menu-trigger"],
  },
  {
    id: "explorer-md-source",
    title: "File explorer — Markdown Source view",
    url: EXPLORER_URL,
    ready: '[data-screen="session"]',
    final: ".manta-explorer-code",
    region: ".manta-explorer",
    actions: async (page) => {
      await exOpen(page, "docs/peek-scope.md");
      await page.waitForSelector(".manta-explorer-md", { state: "visible" });
      await page.getByRole("button", { name: "Source", exact: true }).click();
      await page.waitForSelector(".manta-explorer-code", { state: "visible" });
      await page.mouse.move(0, 0);
    },
    mockup: "docs/screens/explorer/mockup.html",
    mockupActions: exMockupTheme,
    mockupRegion: ".mk-source .vw",
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn","manta-model-picker-btn","manta-session-menu-trigger"],
  },
  {
    id: "explorer-refusal",
    title: "File explorer can't preview — Too large to preview",
    url: EXPLORER_URL,
    ready: '[data-screen="session"]',
    final: ".manta-explorer-refusal",
    region: ".manta-explorer-refusal",
    actions: async (page) => {
      await page.getByText("routines-ui", { exact: true }).first().click();
      await exOpen(page, "~/downloads/video.mov", '[data-message-id="msg_ex_cant"]');
      await page.locator(".manta-explorer-refusal", { hasText: "Too large to preview" }).waitFor();
      await page.mouse.move(0, 0);
    },
    mockup: "docs/screens/explorer/mockup.html",
    mockupActions: exMockupTheme,
    mockupRegion: ".mk-refusals .refuse:nth-child(1)",
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn","manta-effort-picker-btn","manta-model-picker-btn","manta-model-picker-btn","manta-session-menu-trigger","manta-session-menu-trigger"],
  },
  {
    id: "explorer-refusal-binary",
    title: "File explorer can't preview — Binary file",
    url: EXPLORER_URL,
    ready: '[data-screen="session"]',
    final: ".manta-explorer-refusal",
    region: ".manta-explorer-refusal",
    actions: async (page) => {
      await page.getByText("routines-ui", { exact: true }).first().click();
      await exOpen(page, "~/downloads/app.sqlite", '[data-message-id="msg_ex_cant"]');
      await page.locator(".manta-explorer-refusal", { hasText: "Binary file" }).waitFor();
      await page.mouse.move(0, 0);
    },
    mockup: "docs/screens/explorer/mockup.html",
    mockupActions: exMockupTheme,
    mockupRegion: ".mk-refusals .refuse:nth-child(2)",
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn","manta-effort-picker-btn","manta-model-picker-btn","manta-model-picker-btn","manta-session-menu-trigger","manta-session-menu-trigger"],
  },
  {
    id: "explorer-refusal-missing",
    title: "File explorer can't preview — No longer exists",
    url: EXPLORER_URL,
    ready: '[data-screen="session"]',
    final: ".manta-explorer-refusal",
    region: ".manta-explorer-refusal",
    actions: async (page) => {
      await page.getByText("routines-ui", { exact: true }).first().click();
      await exOpen(page, "~/notes/old-plan.md", '[data-message-id="msg_ex_cant"]');
      await page.locator(".manta-explorer-refusal", { hasText: "No longer exists" }).waitFor();
      await page.mouse.move(0, 0);
    },
    mockup: "docs/screens/explorer/mockup.html",
    mockupActions: exMockupTheme,
    mockupRegion: ".mk-refusals .refuse:nth-child(3)",
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn","manta-effort-picker-btn","manta-model-picker-btn","manta-model-picker-btn","manta-session-menu-trigger","manta-session-menu-trigger"],
  },
  {
    id: "explorer-refusal-permission",
    title: "File explorer can't preview — Can’t read this file",
    url: EXPLORER_URL,
    ready: '[data-screen="session"]',
    final: ".manta-explorer-refusal",
    region: ".manta-explorer-refusal",
    actions: async (page) => {
      await page.getByText("routines-ui", { exact: true }).first().click();
      await exOpen(page, "~/notes/private.txt", '[data-message-id="msg_ex_cant"]');
      await page.locator(".manta-explorer-refusal", { hasText: "Can’t read this file" }).waitFor();
      await page.mouse.move(0, 0);
    },
    mockup: "docs/screens/explorer/mockup.html",
    mockupActions: exMockupTheme,
    mockupRegion: ".mk-refusals .refuse:nth-child(4)",
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn","manta-effort-picker-btn","manta-model-picker-btn","manta-model-picker-btn","manta-session-menu-trigger","manta-session-menu-trigger"],
  },
  {
    id: "explorer-quickopen",
    title: "File explorer — quick open, query “peek”",
    url: EXPLORER_URL,
    ready: '[data-screen="session"]',
    final: ".manta-explorer-quickopen",
    region: ".manta-explorer-quickopen",
    actions: async (page) => {
      await exOpen(page, "docs/peek-scope.md");
      await page.waitForSelector(".manta-explorer-md", { state: "visible" });
      await page.getByRole("button", { name: "Quick open" }).click();
      await page.getByPlaceholder("Go to file…").fill("peek");
      await page.waitForSelector(".manta-explorer-quickopen [role=option]", { state: "visible" });
      await page.mouse.move(0, 0);
    },
    mockup: "docs/screens/explorer/mockup.html",
    mockupActions: exMockupTheme,
    mockupRegion: ".mk-quickopen .list",
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn","manta-model-picker-btn","manta-session-menu-trigger"],
  },
  {
    id: "background-card-steps",
    title: "Background job card — working, with steps (chip, headline, bar)",
    url: BACKGROUND_URL,
    ready: '[data-screen="session"]',
    final: bgCard("job-steps"),
    region: bgCard("job-steps"),
    mockup: null,
    viewport: BACKGROUND_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn", "manta-model-picker-btn", "manta-session-menu-trigger"],
  },
  {
    id: "background-card-plain",
    title: "Background job card — working, no steps (bar row reserved)",
    url: BACKGROUND_URL,
    ready: '[data-screen="session"]',
    final: bgCard("job-plain"),
    region: bgCard("job-plain"),
    mockup: null,
    viewport: BACKGROUND_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn", "manta-model-picker-btn", "manta-session-menu-trigger"],
  },
  {
    id: "background-card-needs-decision",
    title: "Background job card — needs a decision (amber headline)",
    url: BACKGROUND_URL,
    ready: '[data-screen="session"]',
    final: bgCard("job-blocked"),
    region: bgCard("job-blocked"),
    mockup: null,
    viewport: BACKGROUND_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn", "manta-model-picker-btn", "manta-session-menu-trigger"],
  },
  {
    id: "background-card-quiet",
    title: "Background job card — quiet for 6 min (Details open)",
    url: BACKGROUND_URL,
    ready: '[data-screen="session"]',
    final: bgCard("job-quiet"),
    region: bgCard("job-quiet"),
    actions: async (page) => {
      await bgOpenDetails(page, "job-quiet");
    },
    mockup: null,
    viewport: BACKGROUND_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn", "manta-model-picker-btn", "manta-session-menu-trigger"],
  },
  {
    id: "background-card-details",
    title: "Background job card — Details open (checklist, milestones, tool, files, spend, time left)",
    url: BACKGROUND_URL,
    ready: '[data-screen="session"]',
    final: bgCard("job-details"),
    region: bgCard("job-details"),
    actions: async (page) => {
      await bgOpenDetails(page, "job-details");
    },
    mockup: null,
    viewport: BACKGROUND_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn", "manta-model-picker-btn", "manta-session-menu-trigger"],
  },
  {
    id: "background-card-plan-grew",
    title: "Background job card — plan grew (Details open)",
    url: BACKGROUND_URL,
    ready: '[data-screen="session"]',
    final: bgCard("job-grew"),
    region: bgCard("job-grew"),
    actions: async (page) => {
      await bgOpenDetails(page, "job-grew");
    },
    mockup: null,
    viewport: BACKGROUND_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn", "manta-model-picker-btn", "manta-session-menu-trigger"],
  },

  // ---- Agent screens (docs/screens/agents) -------------------------------
  // The Fleet and Needs you pages and the profile are longer than the desktop default: they sit in view in a taller capture so
  // the page's own scroller doesn't hide the lists or the tabs.
  // Both rows boot the `agents` demo state (demoAgents.ts) and reach their page with the sidebar's own rows. The mockup's
  // tab strip is clicked for the matching screen; its region is the page pane (the sidebar and chrome are not under review).
  // Fleet and Needs you (docs/screens/fleet, mockup v10): two pages of their own, each against the v10 mockup's matching view.
  {
    id: "agents-fleet",
    title: "Fleet page — decisions card, tasks by project, ended today",
    url: "/app/index.html?demo&state=agents&desktop",
    ready: '[data-screen="session"]',
    final: ".manta-agents-fleet",
    region: ".manta-agents-fleet",
    actions: async (page) => {
      await page.locator('[data-testid="agents-nav-fleet"]').click();
      await page.waitForSelector('[data-testid="fleet-column"]', { state: "visible" });
      await page.waitForSelector('[data-testid="fleet-ended"]', { state: "visible" });
      await page.mouse.move(0, 0);
    },
    mockup: "docs/screens/fleet/mockup-v10.html",
    mockupActions: async (page) => {
      await page.click('#dview [data-v="projects"]');
    },
    mockupReady: "#pane",
    mockupRegion: "#pane",
    viewport: AGENTS_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn", "manta-model-picker-btn", "manta-session-menu-trigger"],
  },
  {
    id: "agents-needs",
    title: "Needs you page — decisions and open questions under project headings",
    url: "/app/index.html?demo&state=agents&desktop",
    ready: '[data-screen="session"]',
    final: ".manta-agents-needs",
    region: ".manta-agents-needs",
    actions: async (page) => {
      await page.locator('[data-testid="agents-nav-needs"]').click();
      await page.waitForSelector('[data-testid="needs-you-project"]', { state: "visible" });
      await page.mouse.move(0, 0);
    },
    mockup: "docs/screens/fleet/mockup-v10.html",
    mockupActions: async (page) => {
      await page.click('#dview [data-v="needs"]');
    },
    mockupReady: "#pane",
    mockupRegion: "#pane",
    viewport: AGENTS_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn", "manta-model-picker-btn", "manta-session-menu-trigger"],
  },
  {
    id: "agents-profile",
    title: "Agent profile — header, Use it when / Not for, tabs (Overview: instructions and the Sections index)",
    url: "/app/index.html?demo&state=agents&desktop",
    ready: '[data-screen="session"]',
    final: ".manta-agents-profile",
    region: ".manta-agents-profile",
    actions: async (page) => {
      await page.locator('[data-testid="agent-row"][data-slug="seo"]').click();
      await page.waitForSelector('[data-testid="profile-header"]', { state: "visible" });
      await page.waitForSelector('[data-testid="profile-howto"]', { state: "visible" });
      await page.waitForSelector('[data-testid="profile-instructions"]', { state: "visible" });
      await page.mouse.move(0, 0);
    },
    // Profile v5 (docs/screens/agents/profile-v5.html): the mockup draws Dev / Architect / Product Designer; the demo draws SEO.
    mockup: "docs/screens/agents/profile-v5.html",
    mockupReady: ".app .hero",
    mockupRegion: ".app",
    viewport: AGENTS_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn", "manta-model-picker-btn", "manta-session-menu-trigger"],
  },
  // The profile's other tabs (profile v5: one column, no side pane), each against the v5 mockup.
  ...[
    { tab: "research", title: "Agent profile — Research tab (entries with sources, the library note under them)", wait: '[data-testid="research-entries"]' },
    { tab: "seats", title: "Agent profile — Seats tab (seats with access, add-a-seat)", wait: '[data-testid="seat-list"]' },
    {
      tab: "history",
      title: "Agent profile — History tab (applied changes, one line each, the newest open)",
      wait: '[data-testid="history-list"]',
      open: '[data-testid="history-row"][data-id="chg_3"] summary',
      done: '[data-testid="history-row"][data-id="chg_3"] [data-testid="history-how"]',
    },
    { tab: "settings", title: "Agent profile — Settings tab (fields that save when you leave them, read-only handle)", wait: '[data-testid="profile-settings"]' },
  ].map(({ tab, title, wait, open, done }) => ({
    id: `agents-profile-${tab}`,
    title,
    url: "/app/index.html?demo&state=agents&desktop",
    ready: '[data-screen="session"]',
    final: ".manta-agents-profile",
    region: ".manta-agents-profile",
    actions: async (page) => {
      await page.locator('[data-testid="agent-row"][data-slug="seo"]').click();
      await page.waitForSelector('[data-testid="profile-header"]', { state: "visible" });
      await page.getByRole("tab", { name: new RegExp(`^${tab}`, "i") }).click();
      await page.waitForSelector(wait, { state: "visible" });
      if (open) {
        await page.locator(open).click();
        await page.waitForSelector(done, { state: "visible" });
      }
      await page.mouse.move(0, 0);
    },
    mockup: "docs/screens/agents/profile-v5.html",
    mockupReady: ".app .hero",
    mockupRegion: ".app",
    viewport: AGENTS_VIEWPORT,
    surfacesClosed: ["manta-effort-picker-btn", "manta-model-picker-btn", "manta-session-menu-trigger"],
  })),
];

// ---- Work modes (docs/superpowers/specs/2026-12-19-work-modes-ui-build.md): the new shell, against the round-9 mockup ----
// Every row boots the demo box with the layout switched on (`ui=wm`; the demo box offers `work-reads-1`). The mockup is one file with hash routes, so `mockupActions` goes to the route and,
// when the capture is dark, presses the mockup's own Dark button (it sets `color-scheme` itself). Layer 3 only (judgement): these rows have no recorded baseline until P11 (UI build plan §7).
const WM_URL = "/app/index.html?demo&desktop&ui=wm";
const WM_MOCKUP = "docs/superpowers/specs/work-modes/r9/app.html";
/** A phone: under 760 px the sidebar is behind ≡ (plan row 27). */
const WM_NARROW = { width: 390, height: 844 };
const wmMockup = (route) => async (page) => {
  await page.evaluate((r) => { location.hash = r; }, route);
  // what the mockup's own Dark button does (that button is not shown under 760 px)
  await page.evaluate(() => { if (matchMedia("(prefers-color-scheme: dark)").matches) document.documentElement.style.colorScheme = "dark"; });
  await page.mouse.move(0, 0);
};

/** Home is where the new shell starts: press a row of the rail (at 390 px, behind ≡ first). */
const wmOpenRail = async (page, label) => {
  const menu = page.locator('.wm-top [aria-label="Menu"]');
  if (await menu.isVisible()) {
    await menu.click();
    await page.locator('dialog.wm-drawer[open] nav.wm-side button', { hasText: label }).click();
  } else {
    await page.locator("nav.wm-side button", { hasText: label }).click();
  }
};
const wmOpenTeam = (page) => wmOpenRail(page, /^Team/);

/** Geometry, not just pixels: every Update the Team list draws is fully inside its card (a clipped one is a control the person can't press). Manta's row has none. */
const wmTeamUpdatesInside = async (page) => {
  const bad = await page.evaluate(() => {
    const card = document.querySelector('[data-screen="wm-team"] .wm-tblwrap').getBoundingClientRect();
    const rows = [...document.querySelectorAll('[data-testid="wm-team-row"]')];
    const out = [];
    for (const row of rows) {
      const slug = row.getAttribute("data-slug");
      const b = row.querySelector(".wm-upd button");
      if (slug === "manta") { if (b) out.push("manta has an Update"); continue; }
      if (!b) { out.push(`${slug}: no Update`); continue; }
      const r = b.getBoundingClientRect();
      if (r.width === 0 || r.left < card.left || r.right > card.right - 1 || r.top < card.top || r.bottom > card.bottom) out.push(`${slug}: Update at ${Math.round(r.left)}–${Math.round(r.right)}, card ${Math.round(card.left)}–${Math.round(card.right)}`);
    }
    return out;
  });
  if (bad.length) throw new Error(`Team: Update is clipped or missing: ${bad.join("; ")}`);
};

/** The new shell's rows (P1: Home and the sidebar; the P0 primitives). */
const WM_SCREENS = [
  {
    id: "wm-home",
    title: "Work modes — Home: greeting and sentence, Needs you (decision cards), Ready for you, project cards with the 24-hour strip",
    url: WM_URL,
    ready: '[data-screen="session"]',
    final: '[data-testid="wm-project-card"]',
    actions: async (page) => {
      await page.waitForSelector('[data-testid="wm-decision"]', { state: "visible" });
      await page.waitForSelector('[data-testid="wm-artifact"]', { state: "visible" });
      await page.mouse.move(0, 0);
    },
    mockup: WM_MOCKUP,
    mockupReady: "main.screen:not([hidden])",
    mockupActions: wmMockup("#home"),
    mockupRegion: "#home",
    region: '[data-screen="wm-home"]',
    viewport: { width: DESKTOP_VIEWPORT.width, height: 1500 },
    surfacesClosed: [],
  },
  {
    id: "wm-home-narrow",
    title: "Work modes — Home at 390 px, drawer closed: the ≡ in the top bar, one column, no sidebar",
    url: WM_URL,
    ready: '[data-screen="session"]',
    final: '[data-testid="wm-project-card"]',
    actions: async (page) => {
      await page.waitForSelector('.wm-top [aria-label="Menu"]', { state: "visible" });
      await page.waitForSelector('[data-testid="wm-decision"]', { state: "visible" });
      await page.mouse.move(0, 0);
    },
    mockup: WM_MOCKUP,
    mockupReady: "main.screen:not([hidden])",
    mockupActions: wmMockup("#home"),
    viewport: WM_NARROW,
    surfacesClosed: [],
  },
  {
    id: "wm-home-narrow-drawer",
    title: "Work modes — Home at 390 px with the drawer open (≡ pressed): the rail in a modal drawer over a dimmed page",
    url: WM_URL,
    ready: '[data-screen="session"]',
    final: '[data-testid="wm-project-card"]',
    actions: async (page) => {
      await page.locator('.wm-top [aria-label="Menu"]').click();
      await page.waitForSelector("dialog.wm-drawer[open]", { state: "visible" });
      await page.waitForSelector('dialog.wm-drawer [data-testid="wm-rail-project"]', { state: "visible" });
      await page.mouse.move(0, 0);
    },
    mockup: WM_MOCKUP,
    mockupReady: "main.screen:not([hidden])",
    mockupActions: async (page) => {
      await wmMockup("#home")(page);
      await page.locator("#home [data-menu]").click();
    },
    viewport: WM_NARROW,
    surfacesClosed: [],
  },
  // Home's states (round 9 §4): the demo box's `wmstate` and the mockup's State select
  ...[
    { state: "load", id: "wm-home-loading", title: "Work modes — Home Loading: the greeting and the circling loader under it, after 300 ms", wait: ".wm-loader" },
    { state: "err", id: "wm-home-error", title: "Work modes — Home Error: one calm line, “Couldn’t load your projects.” and Retry", wait: ".wm-read-error" },
    { state: "empty", id: "wm-home-empty", title: "Work modes — Home Empty: no Needs you and no Ready for you, only the project cards", wait: '[data-testid="wm-project-card"]' },
  ].map(({ state, id, title, wait }) => ({
    id,
    title,
    url: `${WM_URL}&wmstate=${state}`,
    ready: '[data-screen="session"]',
    final: wait,
    actions: async (page) => {
      await page.mouse.move(0, 0);
    },
    mockup: WM_MOCKUP,
    mockupReady: "main.screen:not([hidden])",
    mockupActions: async (page) => {
      await wmMockup("#home")(page);
      await page.selectOption("#mstate", state);
    },
    mockupRegion: "#home",
    region: '[data-screen="wm-home"]',
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: [],
  })),
  // Team and the agent page (P7): the demo's `wmteam` team, reached the way a person does, through the rail
  ...[
    {
      id: "wm-team",
      title: "Work modes — Team: Waiting for your click (the Architect's proposal and its trial), one row per agent with Update, no subheader",
      route: "#team",
      screenRoot: "wm-team",
      final: '[data-screen="wm-team"] [data-testid="wm-team-row"]',
      checkUpdates: true,
    },
    {
      id: "wm-agent",
      title: "Work modes — the agent page: Update Dev…, Past conversations, today's tabs, no Chat",
      route: "#agent",
      screenRoot: "wm-agent",
      final: '[data-screen="wm-agent"] [data-testid="profile-header"]',
      openAgent: true,
    },
    {
      id: "wm-agent-past",
      title: "Work modes — the agent page, Past conversations tab (read-only rows)",
      route: "#agent",
      screenRoot: "wm-agent",
      final: '[data-screen="wm-agent"] [data-testid="conversation-row"]',
      openAgent: true,
      tab: "cv",
      tabName: /^Past conversations/,
    },
    {
      id: "wm-team-narrow",
      title: "Work modes — Team at 390 px: ≡ in the top bar, the agents as labelled cards",
      route: "#team",
      final: '[data-screen="wm-team"] [data-testid="wm-team-row"]',
      narrow: true,
    },
  ].map(({ id, title, route, screenRoot, final, openAgent, tab, tabName, narrow, checkUpdates }) => ({
    id,
    title,
    url: `${WM_URL}&wmteam`,
    ready: '[data-screen="session"]',
    final,
    actions: async (page) => {
      await page.waitForSelector('[data-testid="wm-project-card"]', { state: "visible" });
      await wmOpenTeam(page);
      await page.waitForSelector('[data-testid="wm-team-row"]', { state: "visible" });
      if (openAgent) await page.locator('[data-testid="wm-team-row"][data-slug="dev"] .wm-link').click();
      if (tabName) await page.getByRole("tab", { name: tabName }).click();
      await page.waitForSelector(final, { state: "visible" });
      if (checkUpdates) await wmTeamUpdatesInside(page);
      await page.mouse.move(0, 0);
    },
    mockup: WM_MOCKUP,
    mockupReady: "main.screen:not([hidden])",
    mockupActions: async (page) => {
      await wmMockup(route)(page);
      if (tab) await page.click(`${route} .tabs button[data-t="${tab}"]`);
    },
    ...(narrow ? { viewport: WM_NARROW } : { mockupRegion: route, region: `[data-screen="${screenRoot}"]`, viewport: DESKTOP_VIEWPORT }),
    surfacesClosed: [],
  })),
  {
    id: "wm-sidebar",
    title: "Work modes — the sidebar: Home and Manta, projects with status logo, needs (blue) and ready (green), Team, Schedules, Settings",
    url: WM_URL,
    ready: '[data-screen="session"]',
    final: '[data-testid="wm-rail-project"]',
    region: '[data-testid="sidebar"]',
    mockup: WM_MOCKUP,
    mockupReady: "main.screen:not([hidden])",
    mockupActions: wmMockup("#home"),
    mockupRegion: ".side",
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: [],
  },
  {
    id: "wm-primitives",
    title: "Work modes — the P0 primitives page: StatusLogo in every state, the delayed loader, the read-error line, the side panel",
    url: "/app/index.html?demo&desktop&gallery=wm-primitives&ui=wm",
    ready: '[data-testid="wm-gallery"]',
    mockup: WM_MOCKUP,
    mockupReady: "main.screen:not([hidden])",
    mockupActions: wmMockup("#home"),
    viewport: DESKTOP_VIEWPORT,
    surfacesClosed: [],
  },
];

// P8: Schedules (UI build plan row 21; mockup `#routines`, `#schedule`). `&wmschedules` serves the mockup's thirteen schedules; the list's rail row carries the red 3.
const WM_SCHEDULES_ROWS = [
  { id: "wm-schedules", title: "Work modes — Schedules: one card per project, Project and Last-run filters, status logo, cadence in words, last outcome; the rail's red failed count", route: "#routines", screenRoot: "wm-schedules", final: '[data-screen="wm-schedules"] [data-testid="wm-schedule-row"]' },
  { id: "wm-schedule", title: "Work modes — a schedule's page: Active, Change it…, Run now, the runs newest first, what a run can produce", route: "#schedule", screenRoot: "wm-schedule", final: '[data-screen="wm-schedule"] [data-testid="wm-schedule-run"]', open: true },
  { id: "wm-schedules-narrow", title: "Work modes — Schedules at 390 px: ≡ in the top bar, the outcome under each name", route: "#routines", final: '[data-screen="wm-schedules"] [data-testid="wm-schedule-row"]', narrow: true },
].map(({ id, title, route, screenRoot, final, open, narrow }) => ({
  id,
  title,
  url: `${WM_URL}&wmschedules`,
  ready: '[data-screen="session"]',
  final,
  actions: async (page) => {
    await page.waitForSelector('[data-testid="wm-project-card"]', { state: "visible" });
    await wmOpenRail(page, /^Schedules/);
    await page.waitForSelector('[data-testid="wm-schedule-row"]', { state: "visible" });
    if (open) await page.locator('[data-testid="wm-schedule-row"]', { hasText: "Weekly duplicate-merge" }).click();
    await page.waitForSelector(final, { state: "visible" });
    await page.mouse.move(0, 0);
  },
  mockup: WM_MOCKUP,
  mockupReady: "main.screen:not([hidden])",
  mockupActions: wmMockup(route),
  ...(narrow ? { viewport: WM_NARROW } : { mockupRegion: route, region: `[data-screen="${screenRoot}"]`, viewport: DESKTOP_VIEWPORT }),
  surfacesClosed: [],
}));

// the rail with the red failed count beside Schedules (the mockup's `.side` on `#routines`)
WM_SCHEDULES_ROWS.push({
  id: "wm-schedules-rail",
  title: "Work modes — the sidebar with Schedules' one red count: failed runs nobody has picked up",
  url: `${WM_URL}&wmschedules`,
  ready: '[data-screen="session"]',
  final: '[data-testid="wm-rail-project"]',
  region: '[data-testid="sidebar"]',
  mockup: WM_MOCKUP,
  mockupReady: "main.screen:not([hidden])",
  mockupActions: wmMockup("#routines"),
  mockupRegion: ".side",
  viewport: DESKTOP_VIEWPORT,
  surfacesClosed: [],
});

export const SCREENS = [...BASE_SCREENS, ...WM_SCREENS, ...WM_SCHEDULES_ROWS];

/** Look up one screen by id, or throw with the list of valid ids. */
export function getScreen(id) {
  const hit = SCREENS.find((s) => s.id === id);
  if (!hit) {
    throw new Error(
      `unknown screen "${id}" — known ids: ${SCREENS.map((s) => s.id).join(", ")}`,
    );
  }
  return hit;
}
