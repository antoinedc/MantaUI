# Remove the CTO feature

Date: 2026-12-04 · Status: draft for the user's decision · Base: origin/main `d4dabbc0`

## 0. In one paragraph

MantaUI carries two features named "CTO": the **On-call CTO** (a voice call window plus a read-only tool belt,
off by default behind a build flag) and the **Adaptive CTO** (a background engine with its own conversation,
overview pane, blackboard of facts, cards, digest, overnight work and a `work_*` orchestration layer, off by
default via `ctoEnabled`). The user wants both gone as a concept and as UI. About 39k lines of server code,
11.5k lines of UI and 36k lines of tests are CTO-only; a handful of pieces that grew inside the CTO are now used
by other features (knowledge, delegate, endpoint health, secrets, chat composer) — and the `cto` tool's read
verbs are used daily by ordinary agent sessions (1,566 calls in 207 sessions in 60 days) and must be moved, not deleted.
This spec lists every piece, says who still uses it, and gives a remove / move / merge decision for each.

## 1. Problem

- **The user's words:** "lets entirely remove the CTO feature from manta. I want to remove all the UI related ot
  it. if some parts of hte cto are being used (like the tools), lets see how we can repurpose them or revamp them
  or integrate them somewhere else, but the CTO as a concept & feature should be removed".
- **Who hits it today:** the user, on every surface: a pinned "Adaptive CTO" row tops the sidebar, a CTO section
  sits in Settings (voice build), the Background-work card talks about "the background CTO", and every agent
  session on the box carries four CTO tools (`cto`, `cto_fact`, `cto_verdict`, `send_to_cto`) plus an AGENTS.md
  section telling it to use `cto_fact`. The Manta lead / agent team, routines, knowledge and delegate now cover
  what the CTO set out to do, so the CTO is a second, competing orchestration concept.
- **It still costs even though it is switched off on this box** (`ctoEnabled: false`, `cto.enabled: false`):
  the engine keeps ingesting evidence (the activity ledger got a row at 14:46 today; 426,881 rows, 70 MB),
  `~/.manta/cto/` holds 157 MB, and its tools take context on every session.
- **Done looks like:** no CTO surface, setting, tool, AGENTS.md section, background loop or `~/.manta/cto/`
  writer remains; every feature that used a CTO-born piece behaves exactly as before.
- **Guardrails (must not get worse):** knowledge (capture, curator, search), background jobs (start, result
  delivery, resume, cleanup), endpoint-health model routing, secrets, the chat composer, routines, scheduling,
  webhooks, push. The full check stays green.

## 2. Appetite

Several PRs over a few days, split into five slices that touch disjoint paths (section 9). This rules out:
redesigning any surviving feature, new tools or controls, renaming the surviving tools beyond what is needed to
drop the word "CTO", and rewriting historical specs.

## 3. Inventory

### 3.1 UI (desktop macOS/Windows + web; same Electron/React renderer)

| Surface | Where (existing) |
|---|---|
| Sidebar "Adaptive CTO" row with status dot and needs-you badge, pinned above projects | Sidebar, App (shared CTO state subscription) |
| CTO overview pane: Now rail, Just-finished rail, needs-you cards (blocker / decision / suggestion), digest, tonight queue, backfill card, held-suggestions audit | `CtoPanel`, `ctoSections`, `ctoView`, `ctoWorkCards*`, shared `ctoCard` |
| CTO conversation (full composer) | `CtoChat` |
| CTO settings view inside the pane: tier, style, house rules, overnight, digest push, autonomy threshold, budget/tonight card | `CtoPanel` SettingsView |
| Drill-downs: activity ledger, profile and journal, blackboard facts (+ archive, correct, pin), tool integrations | `CtoPanel` |
| Settings → "On-call CTO" section (enabled, model, voice, always-listening); hidden unless the voice build flag is on | Settings, settings schema |
| Floating on-call CTO voice window | `call.html`, `call/*`, main-process call window, preload controls, build entry |
| Background-work card copy "Shared knowledge and the background CTO…", CTO work-type labels, "thrifty" banner | BackgroundWorkCard, backgroundWorkFormat, useBackgroundStatus, BackgroundStatusLine |
| Secrets: key prefill deep-linked from a CTO probe; "the On-call CTO conversation" wording on a session badge | PanelCards, SecretsSettings, secretsView |
| Push notifications: digest push and needs-you card pushes | server push via the CTO engine |
| Design token `--cto-col-max-w` (also used by the Routines pane) and `--cto-card-min-w` | tokens.css, RoutinesParts |
| Visual snapshots naming "Open the CTO overview" | tests/visual aria snapshots |

**iOS:** no CTO screen, setting or call. Only doc comments mention it (session owner value `"cto"`, a writable
"CTO work worker" job bar, Settings scroll). **Website:** no CTO mention.

### 3.2 Server (manta-server)

52 `src/server/cto*.mjs` modules (~39k lines) plus their 60 test files, grouped:

| Group | Modules |
|---|---|
| On-call read gateway + voice | `cto.mjs` (`/api/cto` dispatcher, ~70 verbs), `vccall.mjs`, `callWs.mjs`, `ctoDoctrine.mjs` + `docs/opencode/skills/cto/prompt.md` + the `cto` opencode agent install (in `providers.mjs`) |
| Adaptive engine | `ctoEngine`, `ctoEvidence`, `ctoTriage`, `ctoSuggest`, `ctoGate`, `ctoAct`, `ctoCalibration`, `ctoForecast`, `ctoBudget`, `ctoTier`, `ctoOvernight`, `ctoBackfill`, `ctoDigest`, `ctoCards`, `ctoJournal`, `ctoProfile`, `ctoHealth`, `ctoHealthWatchers`, `ctoOpClassWatcher`, `ctoWatchers`, `ctoRollups`, `ctoSegments`, `ctoSegmentEvidence` |
| Blackboard, verdicts, tools registry | `ctoFacts`, `ctoFactSurfaces`, `ctoVerdicts`, `ctoToolCatalog`, `ctoToolRegistry`, `ctoToolScan`, `ctoProbes` |
| CTO conversation | `ctoBinding`, `ctoAdmission`, `ctoConversation` |
| Orchestration (`work_*`, `projects_*`, `sessions_*`, `context_*`) | `ctoWork`, `ctoWorkTools`, `ctoWorkReconcile`, `ctoMantaTools`, `ctoContext` |
| Shared plumbing born in the CTO | `ctoStores` (storage kit + all CTO stores), `ctoSessions` (ephemeral model runner, reaper, usable-models), `ctoRunOutcome`, `ctoSearchIndex` |
| Wiring | ~300 references in `index.mjs` (56 `/api/cto/*` routes, engine start, watchdog, store sweeper, CTO reaper, `cto_fact` ingestion), `rpc.mjs` (`cto:conversation-*` channels, tier ledger row), `local.mjs` config defaults |

CTO hooks inside other features: delegate (CTO admission redirect for results, `work` correlation, "managed by
the CTO" refusal, unused blackboard-facts prompt section, cleanup override), promptDelivery / schedule /
capNotifier / webhooks (`ctoKey` dedupe and CTO-target interception), agents (`isCtoSession` checks, "this is
the CTO conversation" reason, reserved slug), requests scope (CTO conversation excluded), tmux (`"cto"` owner
value, never stamped), internal sessions (CTO role, CTO stores), endpoint health / attempts (rows written to the
CTO ledger, CTO storage kit), secrets (writes provide-events to the CTO tool-usage store), knowledge (`cto_fact`
mirror, one-time blackboard import, CTO runner), background budget (`cto-ambient`, `cto-overnight`,
`cto-backfill` work types), push (a read hook for the engine), opencode (run-outcome codes).

### 3.3 Agent tools, plugin, guidance

- Plugin tools shipped to every session: `docs/opencode-plugins-v2/manta/tools/{cto,cto-fact,cto-verdict,send-to-cto}.ts`
  (registered in its `index.ts`; installed copies in `~/.config/opencode/plugins/manta/tools/`).
- V1 copies: `docs/opencode-tools/{cto,cto-fact,cto-verdict,send-to-cto}.ts` (not installed on this box:
  `~/.config/opencode/tools/` does not exist).
- Guidance: `docs/opencode-tools/GUIDANCE.md` § "manta cto_fact — Adaptive CTO blackboard", which syncs into
  `~/.config/opencode/AGENTS.md` (present there today). The retirement list `GUIDANCE.retired` already retired
  the CTO-conversation-only sections on 2026-11-30.
- The `cto` primary agent block in `~/.config/opencode/opencode.jsonc` (present on this box, line ~614).

### 3.4 Docs, tests, CI, config

- Docs: `docs/adaptive-cto-spec.md`, `adaptive-cto-decomposition.md`, `unified-cto-spec.md`,
  `cto-admission-contract.md`, `cto-discovery-recovery.md`, `cto-implementation-map.md`,
  `cto-outcome-autonomy-spec.md` (3.9k lines); repo `AGENTS.md` (~24 mentions); `CHANGELOG.md` history; 54
  historical specs under `docs/superpowers/specs` mention it.
- Tests: 60 server test files, renderer CTO tests, `ctoMirror.test`, `rpc.inbox.test`, CTO cases inside shared
  tests (agents, requests, delegate, webhooks, schedule…), `scripts/opencode-v2/*` e2e fakes and `v1-tools.mjs`,
  `guidance-sync.test`, `plugin-pack.test`, visual aria snapshots.
- CI: no CTO-specific job; `eslint.config.mjs` and `scripts/duplication-gate-ignore.txt` carry CTO comments/ignores.
- Config keys (`~/.manta/config.json`): `cto{enabled, transport, model, voice, trustedActions, parkedBehavior,
  alwaysListening, spendCapUsd…}`, `ctoEnabled`, `ctoTier`, `ctoDigestPush`, `ctoAutonomyThreshold`, `ctoStyle`,
  `ctoHouseRules`, `ctoOvernight`.

## 4. Usage map: who outside the CTO uses a CTO piece

| Piece | Used outside the CTO? | Evidence |
|---|---|---|
| Gateway reads (`context_*`, `read_transcript`, `search_messages`, `list_sessions`, `sessions_list`/`sessions_inspect`/`projects_list`, `session_usage`, `get_usage`, `usable_models`, `usage_stopped`, `context_state`, `git_*`, `list_models`, `get_config`, `describe_tools`) | **Yes, heavily, by ordinary project sessions** — see 4.1 | 1,566 calls in 207 sessions, none in the CTO |
| Gateway mutations (`work_*`, `projects_*`, `sessions_*`) | **No.** They only run in an active turn of the bound CTO conversation | Tool description: "mutations require an active execution turn in the bound CTO conversation" |
| `read_inbox`, `watch*`, `read_facts`, `read_profile`, `read_toolregistry`, `read_rollups`, `read_ledger` | No (CTO engine state) | — |
| `cto_fact` | Yes, indirectly: each proposal is mirrored into the **knowledge** note queue | knowledge `ctoMirror` |
| `cto_verdict` | No (feeds the CTO's trust ledger only) | — |
| `send_to_cto` | Writes the CTO inbox; a blocker fires a push. Only the CTO reads the inbox | `read_inbox` is a CTO verb |
| Ephemeral model runner + reaper (`ctoSessions`) | **Yes: knowledge** (capture, corrections, curator, skills, tidy) runs all its model calls through it; `routing:usable-models` RPC uses it | index wiring, knowledge/integration |
| Storage kit (`patchStore`, quarantined JSON store, atomic JSON store) | **Yes: endpoint health, endpoint attempts, internal sessions** | imports |
| Activity ledger (`~/.manta/cto/ledger.jsonl`) | Written by endpoint health/attempts, internal sessions, tier changes; **read only by the CTO** | imports; no non-CTO reader |
| Internal-sessions store (`~/.manta/cto/internal-sessions.json`) | **Yes: session provenance for knowledge, trials and every internal run** | `internalSessions.mjs` |
| Tool-usage store | Written by secrets on every `secret_provide`; read only by the CTO tool scan | secrets |
| Search index code (`ctoSearchIndex`) | **Yes: the knowledge transcript index** (file already lives under `~/.manta/knowledge/`) | transcriptIndexWorker |
| Run-outcome codes (`ctoRunOutcome`) | **Yes: opencode client** | opencode.mjs |
| Delegate `work` correlation, admission redirect | No once the CTO conversation is gone | delegate |
| Passive context reader (`ctoContext`) and the read side of `ctoMantaTools` | **Yes** — they answer the gateway's `context_*`, `sessions_inspect/list`, `projects_list` reads | 4.1 |
| Background-budget CTO work types | No | — |
| Blackboard facts (`~/.manta/cto/facts`, 59 files) | Already imported into knowledge on this box (`import.cto.done = 1`) | knowledge state |
| Agents/team system, routines, delegate tool, Manta lead | Do **not** call any CTO tool or route; they only exclude the CTO conversation | grep of agent templates, `~/.manta/agents/*/agent.md`, routines |

### 4.1 Real tool use (last 60 days, this box)

Read-only query of opencode's message store (assistant turns since 2026-10-05):

| Tool | Calls | Sessions |
|---|---|---|
| `cto` (gateway) | 1,566 | 207 — **none** of them the CTO conversation or a `cto:` run: 170 ordinary project sessions, 31 job/subagent sessions, 6 agent homes (top dirs: cantina 69, leasebot 30, ronda 24, crypto-otc 22, better-ui 20) |
| `cto_fact` | 507 messages | 167 |
| `send_to_cto` | 330 messages | 39 |
| `cto_verdict` | 0 | 0 |
| for scale: `knowledge_note` / `notify` | 123 / 241 messages | — |

Gateway calls by verb (calls / sessions): `context_search` 385/59 · `read_transcript` 281/98 · `sessions_inspect`
246/31 · `search_messages` 134/73 · `session_usage` 121/23 · `context_around` 96/35 · `list_sessions` 93/82 ·
`describe_tools` 40/31 · `read_inbox` 35/12 · `get_usage` 28/20 · `context_state` 26/13 · `usable_models` 21/15 ·
`context_projects` 14/9 · `sessions_list` 12/11 · `read_facts` 6/5 · `get_config` 2 · `usage_stopped` 2 ·
`projects_list` 2 · every mutation (`sessions_*` writes, `projects_update`, `work_list`) 1–2 calls each, all
refused or no-ops outside the CTO conversation.

**Reading:** ordinary agent sessions rely on the gateway as their *cross-session history and usage reader*
(find and read other conversations, inspect a session, check plan usage). That capability has no CTO dependency
and no full replacement: `knowledge_search`/`knowledge_read` cover message search and the neighbourhood of one
hit, but not whole-transcript reads, session inspection, session/plan usage or context state. `cto_fact` is
used 4× as often as `knowledge_note`, mostly because AGENTS.md tells agents to.

## 5. Decisions

| # | Piece | Decision | Why |
|---|---|---|---|
| D1 | All CTO UI in 3.1 | **Remove** | The user's ask. |
| D2 | On-call voice call, `cto` opencode agent, doctrine prompt, `/api/cto` dispatcher | **Remove**, plus a one-time removal of the `cto` agent block from opencode config | Voice-only feature, off and build-gated. |
| D3 | Adaptive engine, cards, digest, overnight, backfill, profile/journal, verdicts, watchers, rollups, segments, tool registry/scan/probes, budget/tier/gate | **Remove** | No user outside the CTO. |
| D4 | CTO conversation (binding, admission) and every hook for it in delegate, promptDelivery, schedule, capNotifier, webhooks, agents, requests scope, tmux owner `"cto"` | **Remove** | The conversation ceases to exist; the hooks become dead branches. |
| D5 | `work_*` and the **mutating** `projects_*`/`sessions_*` verbs, and `work` job correlation | **Remove** | Refused outside the CTO conversation (≤2 calls each in 60 days); the agent team (lead hand-offs, request tracking) owns dispatch. The read-only `projects_list/inspect`, `sessions_list/inspect/usage` move with D6. |
| D6 | `cto` gateway reads | **Repurpose: rename and keep read-only.** The `cto` tool becomes a neutral read-only "history & usage" tool (working name `box_read`, Q1) with the same verbs and arguments for: `context_search`, `context_around`, `context_projects`, `context_state`, `read_transcript`, `search_messages`, `list_sessions`, `sessions_list`, `sessions_inspect`, `sessions_usage`, `projects_list`, `projects_inspect`, `session_usage`, `get_usage`, `usable_models`, `usage_stopped`, `list_models`, `get_config`, `git_status`, `git_branch`, `git_log`, `session_plan_mode`, `describe_tools`. **Dropped verbs:** `read_inbox`, `read_facts`, `read_profile`, `read_toolregistry`, `read_rollups`, `read_ledger`, `watch`, `unwatch`, `list_watches`, all mutations. The description loses every CTO sentence. Its server side moves out of `cto.mjs`/`ctoContext`/`ctoMantaTools` into a neutral module | 1,566 calls in 207 ordinary sessions over 60 days (4.1); no other tool covers whole-transcript reads, session inspection or plan usage. Same capability, new name — no new behaviour. Folding it into `knowledge_*` is a later redesign, out of scope. |
| D7 | `cto_fact` | **Merge into `knowledge_note`** (same shape: kind + text + refs; the mirror already turns facts into notes). Remove the tool and the mirror | One memory concept instead of two. |
| D8 | `send_to_cto` | **Merge into `notify`**: a blocker becomes `notify` with `urgent:true`; non-blocker kinds had no reader except the CTO and are dropped | `notify` already delivers the push the blocker kind fired. |
| D9 | `cto_verdict` | **Remove** | Its only consumer is the CTO trust ledger. |
| D10 | Ephemeral runner + reaper | **Move/rename** to a neutral "background model runner" module; drop CTO task classes and CTO reaper; keep knowledge classes, the knowledge reaper and usable-models behaviour unchanged | Knowledge depends on it. |
| D11 | Storage kit in `ctoStores` | **Move** the generic helpers (atomic/quarantined JSON store, patch lock, schema stamp) to a neutral module; delete every CTO store definition and the CTO store sweeper | Endpoint health, attempts and internal sessions depend on it. |
| D12 | Internal-sessions store | **Move** its file out of `~/.manta/cto/` to `~/.manta/internal-sessions.json` with a one-time copy; drop the CTO role and the ledger report | Provenance must survive or internal sessions leak into lists. |
| D13 | Activity ledger writes from endpoint health/attempts, internal sessions, tier changes | **Remove the writes** (no reader remains); endpoint-health state itself stays | Avoid a write-only 70 MB log. |
| D14 | Secrets provide-event rows | **Remove** the write | Only the CTO tool scan read it. |
| D15 | `ctoSearchIndex` | **Move** under knowledge (it is the knowledge transcript index engine) | Knowledge search depends on it. |
| D16 | `ctoRunOutcome` | **Move/rename** next to the opencode client | Used by opencode client. |
| D17 | Blackboard import | **Keep one release**, reading from the archive path (section 6), then remove | Boxes that never finished the import would lose facts. |
| D18 | Background budget | **Remove** the three CTO work types and the "background CTO" wording; knowledge keeps the same budget | Copy change only, no new control. |
| D19 | Design tokens | **Rename** `--cto-col-max-w` to a neutral page-column token (Routines keeps its width); delete `--cto-card-min-w` | Routines uses it. |
| D20 | Shared chat composer | **Remove** the CTO-only props and branches; session chat behaviour unchanged | Shared with `CtoChat` today. |
| D21 | Docs | **Delete** the seven CTO docs and the CTO prompt; remove CTO sections from repo `AGENTS.md`; leave `CHANGELOG.md` and `docs/superpowers/specs` history untouched | History stays truthful. |
| D22 | Guidance | **Retire** the `cto_fact` section via `GUIDANCE.retired` so the sync removes it from `~/.config/opencode/AGENTS.md` | Uses the existing retirement path. |
| D23 | iOS | **No code change**; optional comment cleanup | No CTO UI on iOS; the server simply stops sending `"cto"` values. |

## 6. Data handling

| Data | Size here | Decision |
|---|---|---|
| `~/.manta/cto/` (all CTO stores: admission, binding, cards, digests, engine-state, facts, facts-archive, findings, inbox, ledger, manta-control, probes, profile, rollups, segments, tool-registry + 43 MB backup, tool-usage, verdicts, work, conversation dir, prompt.md) | 157 MB | **Archive, don't delete:** on first boot of the new server, after `internal-sessions.json` is copied out (D12), rename the folder to `~/.manta/retired/cto-<date>/`. Nothing reads it except the one-release blackboard import (D17). Deleting the archive is a separate, user-approved step (Q3). |
| `~/.manta/cto/internal-sessions.json` | 20 KB | **Copy** to `~/.manta/internal-sessions.json` before archiving (D12). |
| Config keys in 3.4 | — | Stop reading them; strip them from `config.json` on the next config write. Reversible only from a backup — they hold the user's CTO style/house rules (`ctoHouseRules` is empty here). |
| `cto` agent block in `opencode.jsonc` | — | Remove once (D2); opencode restarts only if the block changed. |
| CTO conversation session (`Manta CTO conversation`) and 32 `cto:`-titled internal sessions in opencode's DB | — | Leave in opencode's store (they have no window, so no list shows them). Not deleted (Q3). |
| `~/.manta-uploads/__manta_cto_conversation__/` | — | Move into the archive folder. |
| `background-budget.jsonl` rows with CTO work types | — | Keep; they age out with the existing daily window. |
| Knowledge notes that came from `cto_fact` (origin `"cto"`) | — | Keep as notes; the `"cto"` origin stays a valid historical value. |

**Unrecoverable deletion:** none in this spec. The only irreversible step is the later deletion of the archive
folder and of the CTO sessions in opencode's store, which waits for the user (Q3).

## 7. Scope

**In:** everything in sections 3–6.

**Out (no-gos):**
- New tools, settings or controls (user rule: only user-approved UX). The usage-read question (Q1) is asked, not built.
- Changing the knowledge, delegate, routines or agent-team behaviour beyond removing CTO branches.
- Editing historical specs or the changelog.
- iOS code changes (none needed).

**Accepted limits:**
- A background job that the CTO started (`work` correlation) and is still running at upgrade time becomes an
  ordinary job: it finishes, its result has no CTO conversation to go to and is kept on the job record → acceptable,
  the CTO is off on this box and no such job is running.
- Agents whose own prompts or memories mention `cto_fact` / `send_to_cto` get "unknown tool" once → acceptable,
  the AGENTS.md section is retired in the same release and `knowledge_note` / `notify` are named in its place.
- Old activity-ledger history is no longer viewable anywhere → acceptable, it lives in the archive.

## 8. Edge cases weighed

| Case | Likelihood / damage | Placement |
|---|---|---|
| Internal sessions lose their provenance and appear in session lists or get indexed by knowledge | Certain if the store is simply deleted; user-visible | **Requirement** (D12, S1 criteria) |
| Knowledge model runs break when the runner moves | Certain if wiring is missed; silent loss of notes | **Requirement** (S1 criteria) |
| Endpoint health stops recording when the ledger dependency goes | Likely if the kit moves wrong; routing degrades silently | **Requirement** (S1) |
| Box upgraded with the CTO enabled and an open CTO conversation | Rare (off by default) | Default: settings ignored, conversation stays in opencode's store, nothing crashes |
| Stale installed plugin still registers the four tools after update | Possible if the installer doesn't remove deleted files | **Requirement** (S4) |
| User edited the `cto_fact` AGENTS.md section | Unlikely | Default: the existing sync leaves an edited section alone with a warning |
| A second box never finished the blackboard import | Possible | Default: import reads the archive for one release (D17) |

## 9. Implementation slices (disjoint paths)

Order: **S1 first** (it moves what others still need), then S2, S3, S4 in parallel, S5 last.

### S1 — Server: extract shared pieces (server/@dev)
Paths: new neutral modules for the storage kit, ephemeral runner, run outcome; knowledge transcript index
module; `internalSessions`, `endpointHealth`, `endpointAttempts`, `opencode`, `knowledge/*` (imports only),
`secrets` (D14), `rpc.mjs` `routing:usable-models` import; the history & usage reader (D6) extracted from `cto.mjs`, `ctoContext`, and the read verbs of `ctoMantaTools` into a neutral module with its own route (old `/api/cto` keeps answering the kept read verbs until S4 ships, then S2 drops it).
- Given the new build, When knowledge capture/curator/corrections/skills run, Then they produce the same results as
  before (their existing tests pass unchanged apart from import paths); And no module outside the CTO imports a `cto*` file.
- Given an existing `~/.manta/cto/internal-sessions.json`, When the server boots, Then `~/.manta/internal-sessions.json`
  holds the same ids and session lists/knowledge still skip those sessions; And booting twice doesn't duplicate or lose ids.
- Given endpoint health and attempts, When a provider attempt fails, Then their state files update as before; And no
  row is written to any CTO ledger.
- Given `secret_provide`, Then no tool-usage row is written; And the secret is provided as before.
- Given each kept read verb (D6) called through the new route with the same arguments as today, Then the answer is
  identical to `/api/cto`'s (golden tests per verb); And no kept verb writes state or needs a CTO module.

### S2 — Server: remove the CTO (server/@dev, after S1)
Paths: all remaining `src/server/cto*.mjs` and tests, `vccall`, `callWs`, `index.mjs`, `rpc.mjs`, `local.mjs`,
`providers.mjs`, `delegate.mjs`, `promptDelivery`, `schedule`, `capNotifier`, `webhooks`, `agents.mjs`,
`requests/scope`, `tmux.mjs`, `push.mjs`, `backgroundBudget.mjs`, `knowledge/ctoMirror`, server fixtures.
- Given the new server, Then `/api/cto*`, the `cto:conversation-*` RPC channels and the call WebSocket return
  404/unknown-channel; And no timer, watchdog, sweeper or reaper of the CTO starts (boot log has no `[cto]` line).
- Given a box with `~/.manta/cto/`, When the server boots, Then the folder is renamed to `~/.manta/retired/cto-<date>/`
  after S1's copy, once; And nothing is written under `~/.manta/cto/` afterwards.
- Given `opencode.jsonc` with a `cto` agent block, When the server boots, Then the block is removed once and
  opencode restarts only if it changed; And other agent blocks are byte-identical.
- Given a background job started, resumed, paused, cleaned up or finished with a result for an ordinary parent, Then
  behaviour matches today's delegate tests; And no job is refused as "managed by the CTO".
- Given a webhook, a schedule or a cap notice targeting any session, Then delivery is as today without a CTO branch.
- `git grep -nE '\bcto|Cto[A-Z]|CTO'` over `src/server` returns only the blackboard import (D17), the knowledge
  `"cto"` note origin, and the config-key strip list.

### S3 — Desktop/web UI (renderer + main + preload/@dev)
Paths: `src/renderer/**`, `src/main/**`, `src/preload/**`, `src/shared/{api.ts,types.ts,settingsSchema.ts,whatsNewAllowlist.mjs,ctoCard*}`,
`electron.vite.config.ts`, `tests/visual/**`.
- Given the app, Then the sidebar has no CTO row, Settings has no "On-call CTO" section with the voice flag on or
  off, the call window and its build entry are gone, and no screen says "CTO".
- Given a session chat, When the user types, queues, aborts or sends attachments, Then behaviour matches today
  (existing ChatPanel/composer tests pass unchanged apart from removed CTO cases).
- Given the Routines pane, Then its column width is unchanged (renamed token).
- Given the Background-work card, Then it names only shared knowledge; And its controls are unchanged.
- Given a secret key row, Then no CTO probe prefill exists; And adding/editing secrets is unchanged.
- Visual snapshots are regenerated with no "Open the CTO overview" node.

### S4 — Tools, plugin, guidance, docs (tools-docs/@dev)
Paths: `docs/opencode-plugins-v2/manta/tools/*`, `docs/opencode-tools/*`, `docs/opencode/skills/cto/`,
`docs/*cto*.md`, repo `AGENTS.md`, `scripts/opencode-v2/*`, `scripts/lib/*` tests, `eslint.config.mjs`,
`scripts/duplication-gate-ignore.txt`.
- Given an updated box, Then a new session's tool list has no `cto`, `cto_fact`, `cto_verdict` or `send_to_cto`, and
  `~/.config/opencode/plugins/manta/tools/` no longer has their files.
- Given a new session, Then the renamed read-only tool (D6) is listed, its description has no "CTO", it offers exactly
  the kept verbs, and a dropped verb returns a clear "not available" answer naming the replacement (`knowledge_note`
  for facts, `notify` for blockers) — not a crash.
- GUIDANCE.md gains no new section; the retired `cto_fact` section's replacement wording (use `knowledge_note`; use
  `notify` for blockers) goes into the existing knowledge/notify sections only if they don't already say it.
- Given `~/.config/opencode/AGENTS.md` with the unedited `cto_fact` section, Then the sync removes it; And the
  knowledge and notify sections are unchanged.
- The seven CTO docs and the CTO prompt are deleted; repo `AGENTS.md` has no CTO section; changelog and historical specs untouched.

### S5 — Verify (reviewer)
- Full check passes once on a Freestyle VM (user rule: never on this box).
- On a copy of this box's `~/.manta` (not the live one): boot, confirm the archive rename, internal-sessions copy,
  `opencode.jsonc` cleanup, knowledge capture still producing notes, and one delegate job round-trip.

iOS: none. If wanted, a comment-only cleanup PR can ride with S3.

## 10. Risks

1. **Hidden coupling in `index.mjs` (~300 references).** Mitigation: S1 lands first and S2's grep criterion.
2. **Knowledge regressions** from moving the runner and search index. Mitigation: knowledge end-to-end test must pass unchanged.
3. **Stale installed tools** if the plugin installer does not delete removed files. Mitigation: S4 criterion; check the installer's manifest sync before building.

## 11. Decisions by the user (2026-12-04) — these override the sections above

- **Q1:** keep the read tool, named **`box_read`**.
- **Q2:** `send_to_cto` non-blocker kinds are **dropped**; blockers → `notify urgent:true`.
- **Q3: delete now, don't archive.** Overrides section 6 and D17: on first boot S2 copies `internal-sessions.json`
  out (D12), then **deletes** `~/.manta/cto/` and `~/.manta-uploads/__manta_cto_conversation__/` (no
  `~/.manta/retired/` archive). D17 (blackboard import) is **removed** with the rest (facts were already imported on
  this box). The 33 CTO sessions in opencode's store are deleted on this box by the lead after S2 ships (one-off,
  not server code).
- **Q4:** done — the checkout is on origin/main and `fix/cto-worker-autonomy` is deleted locally and on origin
  (both its unique commits had landed via #1539).

## 11a. Original open questions (answered above)

- **Q1 (blocking for S4): name of the kept read-only tool (D6).** (a) **`box_read`** (recommended: neutral, says
  "read-only, this box"); (b) `history` (narrower than what it does — usage and git too); (c) keep the name `cto` and
  only strip the CTO wording (cheapest, but keeps the word the user wants gone).
- **Q1b (not blocking): keep the read tool at all?** (a) **keep, renamed** (recommended: 207 sessions used it in 60
  days; dropping it would remove cross-session reading and plan-usage checks agents rely on); (b) drop it and live
  with `knowledge_search`/`knowledge_read` only (loses whole-transcript reads, session inspection, usage).
- **Q2 (not blocking): `send_to_cto` non-blocker kinds.** Recommendation: drop; blockers map to `notify urgent:true`.
- **Q3 (not blocking): when to delete the archive** (`~/.manta/retired/cto-<date>/`, 157 MB) and the 33 CTO
  sessions in opencode's store. Recommendation: delete after one release with no complaint, as a separate approved step.
- **Q4 (not blocking): branch `fix/cto-worker-autonomy`.** See 12.

## 12. The `fix/cto-worker-autonomy` checkout

The main checkout is on `fix/cto-worker-autonomy`. Its "78 ahead" is relative to its own stale remote branch;
its tip (`575394c6`, 2026-10-22, "OpenCode V2 cutover") is **already an ancestor of origin/main**, and main is 214
commits further. So it holds **no unmerged work**. Recommendation: switch the checkout to main and delete the
branch (local and remote). Untracked files there (`.ttc.mjs`, `reports/`, `research_notes/`) are not on the
branch; keep or remove them separately.

## 13. Libraries considered

None: removal and relocation only, no new need.

## 14. Hand-off

- **Goal:** remove the CTO (on-call and adaptive) from MantaUI; move the six shared pieces (storage kit,
  ephemeral runner, run-outcome codes, search index, internal-sessions store, the read-only history & usage reader) under neutral names.
- **Must keep:** knowledge, delegate, endpoint health, secrets, chat composer, routines, schedule, webhooks, push behaviour.
- **Acceptance criteria:** section 9, per slice.
- **Accepted limits:** section 7.
- **Spec:** `docs/superpowers/specs/2026-12-04-remove-cto.md`.
- **Check:** slice criteria + S5 on a Freestyle VM and a copied `~/.manta`. Pass the box rules (no heavy runs
  locally; targeted tests in fix loops) and, for S3, the modern-web-guidance rule to every implementer and reviewer.
