# Research layer: sources, outside-query check, adapters

Read this on demand: research_search/fetch, researchSources, outside-query check. Moved out of the root AGENTS.md with the text unchanged.

## Research layer — sources in Settings, one outside-query check, the base block (slices 1–2)

Spec `docs/superpowers/specs/2026-11-28-research-layer.md` (source of truth: contracts §6, ACs §4). Slices 1–2 are the box side; the Settings
page + profile line (slice 3) are separate.

- **ONE box-wide, ordered list of sources** — `src/server/researchSources.mjs`, store `~/.manta/research-sources.json` (`{version, migration:
  {architect, at, notices}, sources[]}`; array order IS priority; atomic writes, one mutex; `rows()` / `list()` are lock-free reads so an agent
  recompile called from a mutation can read the store). Built-in rows carry only `{id, kind:"builtin", enabled}` (names / descriptions from
  `src/shared/researchSources.mjs`, default order `web, github, packages, stackoverflow, hn, reddit, arxiv, x, polymarket, youtube, bluesky`); a built-in missing from the file
  is added enabled at its default place on read (FR-011). User rows are `architectSources.mjs` sources + `{kind, enabled, addedBy, addedAt}`;
  validation, credential rules (`{secret:NAME}` only; scanner over every literal; unreadable store/scanner REFUSES) and execution are the
  existing ones. `SOURCES_MAX` is 20; `BASE_SOURCE_IDS` gained `packages` / `stackoverflow`; `LEGACY_BASE_SOURCE_IDS` is FROZEN at the old set.
  Channels `research:sources-list|save|test` (rpc.mjs; refusals are RETURNED `{ok:false, error, id?}`); hint `research.sources.updated`;
  every save recompiles the agents (`onChange` = `agents.sync()`, a config reload at most, never a restart) and clears the migration notices.
  **A damaged or unreadable file never reads as "the defaults"** (that would turn the web and every removed source back on): `rows()` / `enabledRows()` /
  `webEnabled()` throw a `SourcesError` (a ResearchError with a safe sentence: searches are refused with it, the outside check relays it, the compiled
  prompts say the sources couldn't be read), `list()` returns `{sources: [], notices: [], error}`; a missing file is the defaults. The user's own save over a
  CORRUPT file keeps it as `research-sources.json.corrupt-<ms>` (never over an earlier copy); a file that can't be read at all is never touched.
- **Migration of the Architect's `sources:`** runs at every boot after `agents.init()` (`researchSources.migrate()`, idempotent, never fatal):
  RAW value read from the agent.md (`agents.readArchitectSources`; the parser no longer reads the key) → parsed against the OLD id set → ids that
  collide with a new built-in renamed `-mine` (`-mine-2`, … deterministic) → every source forced private → validated against the NEW rules →
  written first, state `pending-strip` → the key stripped from the Architect's file as a recorded `migration` change (`agents.stripArchitectSources`,
  a version snapshot, Restore works, NOT gated by "Change an agent") → `done`. A failed strip is retried each boot; the import never repeats.
  `agent_change` / `agent_propose` with `draft.sources` are refused with a sentence naming the `research_source` tool and Settings.
- **From chat** (`src/server/chatSettings.mjs`; V2 tools `research_source`, `secret_share`; Manta in a chat it leads only): `research_source`
  lists, tests, adds, updates or removes ONE source (`researchSources.preview` / `change`, under the store's lock); `secret_share` moves a
  project / conversation secret to shared in one write (`secrets.shareSecret`), never over a shared one. Changes follow "change Manta's
  settings" (Ask: the question card holds the change in its `box`, and a source changed since the card was shown is left alone) and, like
  `agent_change`, need the user's own message from a project's chat.
- **The outside-query check** — `src/server/research/outsideQuery.mjs`, ONE function (`createOutsideCheck`), called in-process by
  `research_search` (every built-in, every user source not marked private, `skills`) and `research_fetch`, and over `POST
  /api/research/outside-check {sessionID, tool, input:{query}|{url}}` by the plugin hook. It checks the WHOLE query / the WHOLE URL (user-info,
  host, every decoded path segment, query names and values, fragment) for a secret (store values + the secret scanner), an absolute path or the
  session folder, an e-mail, a private address / internal host name (`*.local|internal|lan|corp|home.arpa`, RFC 1918 / link-local / loopback), and
  6+ words copied from a private answer of that session. Refusal sentence is fixed; recorded as `{kind, tool}` only; FAILS CLOSED
  ("Couldn't check this query for private material; try again"). Decisions: an IP-literal DESTINATION host is exempt from the private-address test
  (nothing is sent to a resolver), an internal host NAME as destination is not; a `home|Users|Volumes/<a>/<b>` run in a URL path counts as a home
  directory. The check lives in the ONE chokepoint every research request goes through, the engine's wrapped `hop` (an AsyncLocalStorage context set by each tool): fetch redirect hops, every built-in adapter, non-private user URL sources, Brave, Jina and GitHub are all checked per request, redirect hops included, and a request made outside any tool context is checked by default; only a source marked private (it may receive private material) and Settings → Test skip it. GitHub / Brave / Jina are single-hop (a 3xx is an error, never followed). Settings →
  Test on a user source or a built-in is a person's own query and skips the check; Test on the `web` row runs it (as `research_search`, so a
  switched-off row can still be tried) and then OpenCode's own `POST /api/websearch` (`oc.webSearch`; the default provider; proven in the e2e). Turning the `web` source off is answered by the same check for
  `websearch` ("The source "web" is turned off in Settings → Research sources") — one mechanism for every session kind (Manta's own chat is not an
  agent block, so permission rules would have missed it); this replaces the spec's "`websearch: deny` in agent blocks" sentence.
- **Built-in web tools are guarded by the plugin's blocking `execute.before` hook** (`docs/opencode-plugins-v2/manta/lib/webGuard.ts`, registered
  in `index.ts`, FIRST, outside the fail-open block: once registered it fails closed; if it can't be registered the tool transform REPLACES
  `websearch` / `webfetch` with tools that refuse every call (`refuseWebTool`), so an unguarded web tool is never left standing). PROVEN on the pinned 2.0.30 binary by
  `scripts/opencode-v2/web-guard.e2e.mjs` (a harness-only companion plugin gives `websearch` a provider that talks to a LOCAL recording server;
  a scripted model calls both tools with a secret in the query / only in the URL path, in a lead chat, an agent task, an agent conversation and a
  plain session; the recording server sees nothing; clean calls get through; web off and manta-server down refuse). **Re-run it on every
  OpenCode pin bump** — it is what makes the hook, and not the routed fallback of §6.3a, the shipped path. Also re-run `scripts/opencode-v2/tool-scope.e2e.mjs` on a pin bump (tool scoping; see `agents-handoff-and-tasks`). Not guarded: `curl` in a shell, MCP
  servers (said in the rule).
- **Who may research (`agents.bindResearcher`)**: (1) the child of that agent's RUNNING job (today), (2) Manta leading a chat (`classify` = `led`,
  any agent of that chat, project = the chat folder's), (3) an agent's OWN conversation (`ownChat`, only as that agent; the Architect has none).
  Anything else: "Only Manta and its agents can use this tool". User sources are open to all of them; `skills` stays the Architect's. Answers of a
  chat are stored per chat session id under the same `~/.manta/research` store and its 30-day / 200 MB sweep.
- **The base block** (`src/server/researchBlock.mjs`, marker `<!-- manta:base v1 -->`): the ENABLED sources in priority order, each labelled
  private ("use it, never quote it or name it") or outside, the search-first rule (placeholder wording; the Architect writes the final text), and
  `RESEARCH_GUIDANCE`. `compileAgentPrompt({body, skills, base})` appends it to every agent's `.compiled.md` (and a trial's compiled prompt);
  the lead's chats get it appended to the lead brief (`agents.leadBrief`); Manta's own `agent.md` is untouched. Task prompts no longer carry a
  second copy (`withResearchGuidance` is gone). A change to the sources recompiles all agents (the lead brief is cached per chat by the plugin:
  it follows on a new chat or after a compaction, like the roster).
- **Adapters and cost controls** (`research.mjs`): `packages` (`<system>:<name>` → deps.dev v3 default version + licence + advisories +
  deprecation + newest versions; a bare word → npm registry search), `stackoverflow` (Stack Exchange 2.3: stops for the day at `quota_remaining` 0,
  honours `backoff` and `throttle_violation`); arXiv 1 request / 3 s and GitHub 10 / min through **p-throttle** (box-wide; a queue longer than 3 is
  a refusal, not a wait); one 10-minute answer cache for identical built-in queries. **Per-turn caps** (§10): at most 30 `research_search` and 40
  `research_fetch` calls (counted apart) per task round / chat turn; the binding names the turn (`turnKey` = session + job + the user message the call
  answers for a task, session + user message for a chat; `scope` round|turn), counters live in memory, a binding without a turn isn't capped.
- **The research tools upgrade (2026-12-09; spec `docs/specs/research-upgrade.md`, branch `research-upgrade/*`).** One module per built-in search in
  `src/server/research/sources/<id>.mjs` (`createBuiltinSources(kit)`; `kit` = `hop`, `getResponse`, `getJson`, `throttled`, `resolveSecrets`, …: every adapter
  request still goes through the `hop` chokepoint, so the outside-query check can't be skipped). Rules worth keeping:
  - **Honest statuses** (`research/status.mjs`): a failed search / fetch answers `{ok:false, status, error}` with `blocked | rate-limited | not-configured |
    timeout | failed | refused` (HTTP mapped in ONE place: 401/403 blocked, 429 rate-limited, 408/504 timeout, else failed; the plugin prints
    `Not searched — <status>: …`); a success carries `ok | empty | partial`. `empty` = the source answered and nothing matched; `partial` = an answer with a
    known gap, said in `note` (Brave couldn't apply `site:` or returned nothing from the platform, a lookup failed, undated results dropped from a window). Never turn a failure into `empty`.
  - **`days` (1–365)** on `research_search` (it is a verified key of the binding, `ARCHITECT_TOOL_KEYS`, and part of the answer-cache key). Each adapter
    returns `applied` (`provider` / `filtered`); the engine answers `window:{days, applied}`, and `not-supported` for a source that can't (packages, user
    sources, Polymarket where `days` is the price-history span). Never silently ignore a window.
  - **Reddit and X are searched through Brave Search with the box's own key** (`reach.mjs` `braveSearch`, one helper for both; Exa dropped reddit.com and
    x.com in Dec 2026, even with its structured domain filter, and the built-in websearch is the same Exa index, so no Reddit/X sentence recommends it).
    The key is the shared secret `BRAVE_SEARCH_API_KEY` (Settings → Secrets; same seam as YouTube's `TRANSCRIPT_API_KEY`): with none, the answer is
    `not-configured` BEFORE any request. GET `api.search.brave.com/res/v1/web/search` with `X-Subscription-Token`, `q = <query> site:reddit.com` /
    `<query> (site:x.com OR site:twitter.com)`, `extra_snippets`, `result_filter=web`; `days` becomes `freshness=<from>to<today>` (`applied:"provider"`).
    401/403 → `blocked` (key refused), 402/429 → `rate-limited` (monthly credit or rate limit), else the shared HTTP map. Off-site results are dropped; when
    `query.search_operators.applied` is `false` or nothing in scope came back the answer is `partial` with a note, never a quiet `empty`. Brave's coverage
    of Reddit and X is thinner than Google's and its terms on keeping results were only read through third-party summaries (see the fix design
    `docs/reviews/2026-12-21-fix-design-reddit-x-search-route.md`, commit 7e212672a on `needs-tech-check-reddit-and-x`).
    Reddit: engagement (`Posted by u/x in r/y · N points · M comments`, `engagementAsOf:"crawl"`) only when a snippet carries that line, never invented; each
    result's text (title, address, description, extra snippets; ≤1,500 characters) is stored per call as a source of the CALLING session (`sourceText` →
    `sourceId`; the answer cache holds the text, never another session's ids). `research_fetch` of a Reddit address is `blocked` with no request.
    `scripts/research/probe-sources.mjs` reads only this key from the box store: no key → `expected` (not-configured), key → `ok` / `degraded`.
  - **X is free of the paid X API** (`X_BEARER_TOKEN` is deliberately not read): Brave finds posts, `research/fxtwitter.mjs` adds counts + date
    (≤8 lookups per search, 4 at a time; a failed lookup → `partial`) and reads a single post (Jina is the fallback). The window goes to Brave and is applied
    again after the lookups on the post's own timestamp.
  - **YouTube** (`sources/youtube.mjs`): search and timestamped captions prefer TranscriptAPI (one credit per successful request), with the box's shared
    `TRANSCRIPT_API_KEY` from the existing server-side secrets store. Without it, or if the provider fails, the answer names the direct InnerTube fallback
    and why it was used. YouTube direct may block caption reads from the box. A confirmed no-captions answer is `empty`, not a fallback trigger.
    `research_fetch` optionally takes `question`, `startSeconds` and `endSeconds` for a public video; it defaults to a 60-second clip and never requests
    a longer one. The question and URL pass the outside-query check before Gemini is called using the shared `GOOGLE_AI_STUDIO_API_KEY`. Its stored answer
    is labelled as a model description, not a transcript. Polymarket (Gamma + CLOB) and Bluesky (`api.bsky.app`) are keyless. All three sources are on by
    default and in `BASE_SOURCE_IDS` (a user can't take the id).
  - **Built-in `websearch` (the `web` source) and the Exa key** (`exaKeySync.mjs`, #211): OpenCode's websearch calls Exa keyless, a per-IP daily cap
    (shared with the Reddit/X adapters while those still use Exa). A shared `EXA_API_KEY` in Secrets is stored as OpenCode's `exa` integration key
    (`setProviderApiKey`, hot, no restart) ten seconds after boot and on every `secrets.updated`; removing the secret disconnects it. No such secret:
    OpenCode is never called. It never writes `websearch:` in `opencode.jsonc`. A secret removed while the server was down leaves the old credential
    until someone disconnects it by hand (the sync disconnects only a key this process saw it connect).
  - **A user source whose id a built-in later takes is renamed `<id>-mine`** on read and persisted at boot (`researchSources.mjs` `renameClashes`), with a notice.
  - **Probe**: `node scripts/research/probe-sources.mjs [--json] [--only a,b]` (`research/probe.mjs`) runs one generic query per source through the real
    transport and prints a verdict per source (`ok`, `expected` = blocked by design, `degraded`, `empty`, `broken`); exit 1 when any needs attention. Run it
    before a release and weekly; a source that turned `blocked` / `failed` is the signal that an unofficial route moved.
    `node scripts/research/probe-sources.mjs --hosted-youtube --only youtube` explicitly opts into one hosted search, one transcript (at most two credits
    total), and a 30-second Gemini request (reports actual token counts when supplied). The default probe does not use either credential.
- **The page and the profile line (slice 3, renderer).** Settings → **Research sources** (section `research`, AGENT group, right after Knowledge, wide) is
  `src/renderer/settings/ResearchSourcesCard.tsx` + `ResearchSourceDialog.tsx` over the pure `researchSourcesView.ts`; design `docs/screens/research/`
  (sources.html, decisions.md). It reads `research:sources-list` and every change (switch, ↑/↓, Add, Edit, Remove) sends the WHOLE ordered list through
  `research:sources-save`; a refusal puts the list back and says why. Rules worth keeping:
  - **No drag handle.** Reordering is the ↑/↓ buttons only (a grip with no drag behind it would be a dead control); the position is a plain number.
    Rows are keyed so the existing nodes move; one `role="status"` line announces a move; focus stays on the pressed arrow (or the other one at an end).
  - **The list is applied locally after a save, not refetched** (the box clears the migration notices on every save, so local notices become `[]`);
    a source just saved gets its missing secrets from the shared secret NAMES (`secretsList`), never values.
  - **Migration notices are the box's own sentences**, shown verbatim as list items under a lead line built from the rows with `addedBy:"migration"`.
    Hiding the note is per device (`localStorage` `manta:researchNoticeHidden` holds the notes text, so changed notes show again).
  - **The form** (native `<dialog>`, `Segmented` for program/address, `Checkbox` for Private) checks at the field after interaction (`validateDraft`, mirrors
    `validateSource`); a credential-looking value is marked at the value only for credential-named headers/variables, the scanner's refusal shows in the footer.
    "Manage secrets" / "Add it in Secrets" leave for Settings → Secrets (`SecretsSettings` takes `addKey` to open its add form on that name); the half-typed
    form is kept in module memory and the dialog reopens on it when the page is back.
  - **`agents:profile` carries `researchLine`** (`{sources, library|null}`; NOT `research`, which is the library-entries array). `researchLibrary.stats(slug)`
    counts entries and what `checkedBy` that agent. `AgentResearch` draws it at the top of the Research tab (read-only, link = `manta-open-settings` with
    `{section:"research"}`); an older box (no field) draws nothing.
  - **Demo**: `?demo&desktop&state=research[&variant=migrated|renamed|fresh|loading|error|unsupported|missing|weboff|limit|savefail]` opens Settings on the page
    over `api/demoResearch.ts` (a small in-memory box; saves persist for the page session). The profile line shows in `?demo&desktop&state=agents&researchLine`
    (opt-in so the committed agents baselines don't move).
  - Tests: `ResearchSourcesCard.test.tsx` (every AC of the page), `researchSourcesView.test.ts`, the Research block in `Settings.test.tsx`,
    `AgentResearch.test.tsx` (the line), `demoResearch.test.ts`, server `researchLibrary.test.mjs` (stats) and `agentsScreens.test.mjs` (researchLine).
- **Tests**: `outsideQuery.test.mjs`, `researchSources.test.mjs`, `research.test.mjs`, `researchBlock.test.mjs`, `agentsResearch.test.mjs`
  (bindings, base block, migration halves, first-boot convergence), `scripts/opencode-v2/web-guard.test.mjs` (the hook, pure) and the
  `web-guard.e2e.mjs` probe (binary).

