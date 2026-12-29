# No automatic model choice (2026-12-29)

Base: c85d6852. Amended the same day: decisions, migration checked on live data, every launcher listed (§12). Rule: **a run uses a model somebody named and Manta saved. Nothing chooses at run time.** One exception, asked for by the user: Manta's hidden work follows the user's own provider order (§5). Not in scope: the voice writer (a named model, being rebuilt by a voice task), autonomy levels, seat (account) mode "Automatic", automatic handoff.

## 1. What "no model" does today
There are two Autos.
- **Router** (`shared/modelRouter.mjs`). Always on: `routingActive()` tests only `modelRouting.preset`, which defaults to `balanced`. `modelRouting.enabled` is read nowhere, so `enabled:false` in a config does nothing.
- **OpenCode default.** With no model sent, OpenCode uses the agent's, the folder's, then its own default (`getTaskModel`, `getDefaultModel`): possibly the first connected provider's.

| Place | Today | Becomes |
|---|---|---|
| `delegate` / `startJob` unnamed | router; if it throws, OpenCode default | refused, §2 |
| Queued task | record keeps `model:null`, routed again at start | model saved when queued |
| `modelHint` | router may replace it | removed; callers pass `model` |
| `agent_handoff`, tracker and refresh launches | agent's model, else router | agent's model (always set) or the named one |
| Agent with `model:null` | "Auto" | not allowed, except Manta (its chats use §4) |
| Trials | agent's model, else router | the draft's model, required |
| Routine as a project job | routine's, else **router, even when its agent has a model** (the launch passes only the agent key, and `startJob` then routes) | routine's, else agent's; one must exist |
| Headless routine | routine's, else its agent's (OpenCode agent block), else OpenCode default | routine's, else agent's; one must exist |
| Chat on Auto (desktop) | `routing:choose` at boundaries | §4 |
| Chat on "Server default" | client sends none | box fills it, §4 |
| Fresh-session handoff | carries choice, Auto included | carries the named model |
| Continued round | last model used | unchanged |
| OpenCode subagents | named agent block, else OpenCode's own rule | unchanged; not chosen by Manta |
| Failed task, "Use {model}" | router suggests, person answers | suggests the default model if it differs and is usable, else no such option |
| Background classes (`TASK_CLASSES`), checks, grading, upgrade check | router by strength | §5 |

## 2. Choosing at creation
New `src/server/modelChoice.mjs`, the only validator:
- `listChoices()` → rows from `listRoutableModels("sub")` (the user's ticks) with `modelUsability`.
- `requireModel(input)` → `{ model }` or `{ ok:false, code, error }`. Exact key, or the existing fuzzy match when unique.

**Read tool `model_list`** (no arguments, reached through Code Mode, so it adds only its catalogue line to a conversation). One line per model:
`anthropic/claude-x · strong · 1M context · $4 in / $20 out · images, pdf · effort low|high · good for: … · usable`
or `· at its limit until 14:00`. Sources: strength and "good for" from `modelGuide.describeModel`; context, inputs and effort from OpenCode's list; price from `optimizer/prices.mjs` (models.dev cache). A missing fact is omitted, never guessed. models.dev holds price, context and capabilities; it does not say what a model is good for. Estimate: about 40 tokens a row, 500 for 12 models, only when called. Cap 25 rows, ending "+N more".

**Tool schemas** (V2 tools, and the V1 `delegate.ts` twin):
- `delegate`: `model` required. `routine_create`: new `model`, required unless `agent` is set. `routine_update`: optional `model`; null refused unless the routine has an agent.
- `agent_handoff`: optional; omitted = the agent's saved model. `agent_change` / `agent_propose`: required on create; omitted on update keeps it; null refused.
- Text for all: "The model this will run on, as provider/model. Choose it for what the work is (model_list shows what you can use). It is saved and shown to the user."
- `subagent_type` stays accepted; it no longer influences the model.

**Refusals** (HTTP 400, nothing created):
- `model_required`: "Name the model this should run on. You can use: {up to 8 rows}."
- `model_unknown`: "{x} isn't a model you can use here. Closest: {3}. You can use: {rows}."
- `model_unusable`: "{x} can't run now: {reason}{ until time}. Pick another: {rows}." A model at its limit is accepted for a routine or agent, which run later.
- `models_unavailable` (500): "Couldn't read the model list. Try again."

## 3. When a saved model stops working
Never switch. Check at start with the same `modelUsability`.
- **Gone, unticked or signed out**: the run or task fails before a session is created: "{name} isn't available any more. Pick another model for {routine/agent}." Routines use the existing failed-run notice; tasks the existing failed-task card.
- **At its limit**: existing limit handling (`providerLimits`, recovery card with reset time) applies. A queued task keeps its place and model.
- **Chats**: the send is refused with that sentence in the existing send-error banner; the draft stays; the existing picker is the remedy.
- Settings pages show the saved name even when unavailable, not blank.
- **Which ticks:** a model is held to the ticks of the place it was chosen in. The chat's own model (a message, a command, the Inbox row, a forge rule) is held to the chat ticks, and stays so while the task waits and in its later rounds until a round names a model. Everything else is held to the background ticks. In an agent's own chat, the message, the command and any task on that chat's model pass on either.
- A box-made failure keeps the routine enabled.

## 4. Chats and the default
`config.defaultModel` is the one default, and must always be set once a model exists. Set at boot, at provider sign-in and on model-list refresh, only when null: newest valid `model-prefs` recent, else `getDefaultModel()`. It is visible in Settings → Models. Clearing it, or hiding its model, is refused: "Pick another default first."
- New chat: agent's own model for an agent chat; else `defaultModel`.
- Server `opencode:prompt` / `run-command` with no model: session's `model-prefs` record → model of its last reply → `defaultModel`; save the result to `model-prefs`. Last reply comes before default so an existing chat never jumps. `contextModelFor` must use the same order.
- One provider: everything uses its models. None signed in: existing connect-a-provider screen; creation returns `model_required` with "No model is connected yet."

## 5. Hidden models
**Decided.** The Summary model counts. It is picked once, saved and visible, then never moved by Manta. When it becomes invalid it shows the existing "unavailable" state, and its jobs use the chat's own model until someone picks. The "auto" tag and the "better available" prompt go; `source` stays readable.

Its **first** pick follows the provider order below: the first provider with a model that passes today's summary gates, then today's ranking inside it. Reordering later never moves it.

### Hidden work: the user's provider order
Covers every class in `TASK_CLASSES`: notes, curation, checks, grading. Not titles, handoffs or summaries (Summary model), nor anything a person or conversation created: those keep their named model and never switch.

**The rule, as shown to the user:** "For each job, Manta uses the first provider in your list with a model of the right size. If none has one, it uses the next stronger model available."

1. **Needs** come from the class: strength (`nano` light, `mid` standard, `deep` strong), `contextBudget`, and the models to avoid.
2. **Candidates:** models the user ticked for background work (`listRoutableModels("sub")`), that write text, whose known context is at least 1.25 × the budget, and that `modelUsability` says can run now. A signed-out or used-up provider therefore has none and is passed over.
3. **Strong enough:** `describeModel().tier` is at or above the need. A model the guide doesn't know counts as light.
4. **Order among the strong enough:** lowest sufficient strength, then the user's provider order, then inside a provider: known before unknown models, lowest list price (`blendedPrice` of `shared/summaryModel.mjs`) with unpriced last, then id. So the first provider with a right-sized model wins even when a lower one is cheaper. When no provider has a right-sized one the job still runs, on the smallest stronger strength available and the first provider that has it; it is never refused because only stronger models exist.
5. **Nothing strong enough:** a class that isn't `strict` tries once more one strength lower, as it could before, and the result is marked `weaker`. Then, and at once for a strict class, the existing typed refusal: `no-healthy-endpoint` when health or limits removed every candidate, else `no-qualifying-model`. Never the default model.
6. **"Different from the checked model":** `checkModel.mjs` keeps its two tries, first without the checked model, then with it.

Kept around it: one retry on another model after a provider failure, one step up after an invalid answer, and the single last-resort health probe.

**Spending limit:** the model is chosen first, then `backgroundBudget.check({ workType, model })` is asked about that model, where it is asked today. A budget refusal means **wait**; it never moves the work down the list, or a plan's saved share would become a bill on a paid key. When plans are at their real limit, work can reach a pay-per-token provider lower in the list; the existing daily cap applies to it. Trial grading is counted but never refused, as today.

**Why this is not Auto again**

| | Router | This rule |
|---|---|---|
| Applies to | everything unnamed | hidden work only |
| Who ranks providers | Manta, from a live cost estimate | the user |
| Inputs | presets, benchmark percentiles, quota pace, eco level, cache mix, reliability, latency | strength, order, tick, usable now, context, list price |
| Same state, same answer | hard to predict | yes, one pure function |
| Seen by the user | a log line | the model per kind of work, before and after it runs |

Reused: `describeModel`, `listRoutableModels`, `modelUsability`, `resolveListPrice`, `blendedPrice`. Deleted from this path: `chooseSubagentModel`, `buildRoutingServices`, `TIER_TO_ROUTER_TIER`, the `cheapest` flag (now true of every class), `strictBandRefusal`. Known limit: strength is a hand-kept family table, so a new family counts as light until it is added.

**Stored:** `config.json` `providerOrder: string[]` (OpenCode provider ids). Written only by the save below; `config:update` strips it, as it does for `summaryModel`.
- **Never set:** subscriptions first (flat fee), then the others; in each group the default model's provider first, then by id. Computed, not saved, so it stays right as providers change.
- **Newly connected:** last, once an order is saved. **Disconnected:** not listed; its id is kept, and moves to the end at the next save.
- **One provider:** a list of one; the rule works the same.
- **Nobody signed in:** OpenCode's built-in provider serves free models without a sign-in. Until the user has a sign-in or key for it, it is not connected: not listed, given no hidden work, never the Summary model's first pick, never the saved default.
- One row per provider id: a Claude plan and a Claude key share one, and several accounts inside it stay with the existing balancing.
- **Old clients** never call this and lose nothing. A new desktop on an older box gets an unknown-channel error and doesn't draw the section. iPhone has no screen for it.

**Contract**, shaped like `research:sources-list` / `-save` (whole list, array order = priority, `version`, `stale`):

```ts
// providers:order-list
interface ProviderOrderList {
  providers: ProviderOrderRow[];   // connected ones, in effective order
  work: HiddenWorkRow[];           // what each kind of hidden work would use now
  custom: boolean;                 // false = the user never set an order
  version?: string;                // hash of the listed ids; send it back
  error?: string;                  // safe sentence, with empty lists
}
interface ProviderOrderRow {
  id: string; name: string;
  billing: "subscription" | "pay-per-token" | "unknown";
  state: "ready" | "at-limit" | "signed-out" | "no-credit" | "unavailable" | "no-model"; // no-model: nothing ticked
  resetsAt?: number;               // at-limit, when known
}
interface HiddenWorkRow {
  id: string; name: string;
  strength: "light" | "standard" | "strong";
  model: { key: string; name: string; providerID: string } | null; // null: nothing fits now
  weaker?: true;                   // one strength below the need
  // providers higher in the order (all, when model is null); "only-stronger": its strong-enough usable models are stronger than the chosen one
  passedOver: { providerID: string; reason: ProviderOrderRow["state"] | "not-strong-enough" | "only-stronger" | "context" }[];
}
// providers:order-save  { order: string[]; version?: string }
type ProviderOrderSaveResult = { ok: true; version: string } | { ok: false; error: string; stale?: true };
```

- `state` is `ready` when any ticked model can run. The list makes no network or model call.
- Save refuses, writing nothing: an id that isn't connected, a duplicate or missing id ("The list of providers is incomplete. Reload and try again."), or an old `version` (`stale: true`, "The providers changed since you opened this. Reload and try again.").
- After a save, publish `models.updated`; the page reads the list again.

| `work` id | Name | Classes | Strength |
|---|---|---|---|
| `notes` | Learning from finished work | `knowledge-capture`, `knowledge-corrections`, `agent-learning`, `knowledge-actions` | light |
| `curation` | Tidying project notes | `curator-notes` | standard |
| `rules` | Writing rules and skills | `curator-rules`, `curator-skills` | strong |
| `agent-checks` | Checking changes to agents | `agent-script-review`, `agent-change-review` | strong |
| `rule-checks` | Checking learned preferences | `agent-rule-check` | standard |
| `grading` | Grading test runs | `agent-trial-grade`, `knowledge-trial` | standard |
| `outside` | Checking what a failed task already did | `outside-check` | standard |

A row is computed with the largest context of its classes. `upgrade-verify` runs once in an upgrade and has no row. Names may be changed by design.

## 6. Migration
`src/server/namedModelsMigration.mjs`, run by the server after boot, through each store's own writer and lock. It starts only after a **strict** model-list read; otherwise it does nothing and retries at sign-in and list refresh. It fills only empty values, so it is idempotent without a marker and never touches a chosen model.

**Live data (29 Dec, read by the lead):** 94 active routines have no model and no agent. 53 have a recorded `run.model`, all the same cheap model the router picked. 41 have none; 40 of those never ran. The default costs about 40 times more per token, so "else default" would raise cost sharply.

**Decided:** routines that never ran keep what unassigned routines run on today.

    const ROUTINE_FALLBACKS = [ownLastRun, boxLastUnassignedRun, defaultModel];

- `ownLastRun`: newest ended run with a model: `run.model`, else the headless read below.
- `boxLastUnassignedRun`: newest run on the box with `modelAuto === true` whose routine has no agent. That flag is already stored on runs, so a retry after a partial fill finds the same answer; "routine has no model now" would not.

**Headless runs** record no model. Add `withModel` to the existing `sessionsById` task in `dbTasks.mjs` and read `session_v2.model` for each such routine's newest ended run (`run.sessionID`). It is one batched primary-key lookup on the worker thread, 400 ids a chunk, with a 5 s budget; no message is read. Column missing, null, unreadable or session deleted → next fallback. Timeout → those routines stay unfilled and are retried, never given a costlier fallback because of a slow read. From B2 on, headless runs write `run.model` too.

| Store | Item | Gets, in order |
|---|---|---|
| `config.json` | `defaultModel` null | §4 rule, first |
| agent files | `model` null, not Manta | newest finished job of that agent (`jobModelOf`, router picks included), else default |
| `routines.json` | no model, no agent, paused included | `ROUTINE_FALLBACKS` |
| `routines.json` | no model, has an agent | `ownLastRun`; with none, left empty: it runs on its agent's model |
| `delegate-jobs.json` | queued, no model | `launch.model`; its routine's model, as filled above; its agent's; newest finished job with the same agent key and no named model; default |
| `config.json` | `modelRouting` | dropped last, once nothing is left to fill |
| desktop storage | `manta:model-auto:*` | removed; box fills by §4 on next send |

- **Agent routines:** the first version said these already run on the agent's model. That is true only for headless ones. Project-job runs were routed, so leaving them empty could be the same cost jump; hence `ownLastRun`.
- **Agents and queued tasks:** the default is reached only when no past model is known. A plain queued task takes the model the last unnamed plain task ran on.
- **Existing Auto chats (decided)** stay on the model that last answered (§4).
- A past model is used only if still in the approved list; at its limit is fine.
- Partial failure: each item is separate, logged, and retried next boot. A run that starts before its item is filled resolves through the same list and saves the result. If the list gives nothing, it fails by §3.
- **The default's stand-in:** when there is no default, or it is turned off for background work or comes from a provider the user never set up, "default" above means the first model that is on for background work, from the default's own provider if possible, always from a provider the user set up. A default that isn't listed at all gets no stand-in: its provider may be back in a minute, and what is saved stays. An older client's new routine follows the same rule. The default itself is never changed by this.
- **Plain tasks** are stored under OpenCode's `build` agent; that counts as no agent here.
- **A change waiting for a click:** that agent's file is left alone until the change is decided or expires (its card applies only to the file it was made from), and filled at the next pass. Its launches get a model meanwhile.
- **A queued task** whose model can't be told yet (the list or sign-ins still loading) keeps its place and is asked again.
- Downgrade: older servers already read these fields. The missing `modelRouting` returns to its default.
- Agent files go through the agents engine's write path, not raw edits, so user text is preserved.

- **Once only** (a marker, `named-models.json`): an open chat with no saved model gets its last reply's model, on every box, so a choice cleared later isn't refilled; agent routines are filled from their runs once, so their later runs don't pin them.
- **While the model list is still loading** after a start nothing is saved: a launch of an unfilled item uses the same order without it.

**Old clients** (server, desktop and iPhone update separately):
- `routines:update` / agent settings with `model:null`: value kept, reply shows the real model. A routine with an agent is the exception: null returns it to its agent's model (the routine page's "{agent}'s model" row, approved by the user). Create with null: `defaultModel` saved.
- `routing:choose` stays as a stub: `{kind:"unrouted", model: incumbent ?? defaultModel, changed:false, alternatives:[], incumbentHealthy:true, incumbentStillEligible:true}`. `routing:usable-models` stays.
- `modelAuto` is no longer sent. Old runs keep their model name without "(auto)".
- Old iPhone prints "Auto" only for a null model, which no longer occurs.

## 7. Deleted
`modelRouter`, `routingBoundary`, `routingOverrides`, `autoEligibility`, `blendedPrice` (after moving anything the optimizer or summary ranking still imports), `scripts/routing/`, presets, `ModelsWeCouldntIdentify` and its server module, "Auto needs" lines in Accounts, Auto rows in ModelPicker / ModelMenu / AgentSettings / RoutineSettingsPage, `kind:"auto"` in `ModelChoice`, their tests. First move `modelUsability`, its health tables and the exhaustion check to `shared/modelUsability.mjs`. Check importers of `marginalCost` and `toolReliability` before removing them.

## 8. Libraries
| Need | Chosen | Considered |
|---|---|---|
| Validation, listing, migration | existing code (`modelGuide`, `jsonStore`, store locks) | none: no dependency is needed, so no registry figures were gathered |
| Reordering providers | the ↑ / ↓ buttons, move helper and announcement of the Research sources list | `@dnd-kit/sortable` 10.0.0 (MIT, 42.6M downloads a week, 18,180 stars): a new dependency for a short list, and buttons are needed for the keyboard anyway. `framer-motion` 15.0.3 (MIT, 68.0M, 37,696 stars; we have ^11): its drag would need the same buttons. Read 29 Dec 2026 |
| Model facts | existing models.dev cache | a second catalogue: same facts, another feed to maintain |

## 9. Acceptance
1. Unnamed `delegate` and agent-less `routine_create` create nothing and return the list.
2. A queued task starts on its saved model even if the default changed.
3. Unavailable model: failure names it; no session is created; no other model runs.
4. Migration tests: own run wins, headless included; an agent routine that ran as a project job keeps that model, one that never ran stays empty; an unrun routine follows `ROUTINE_FALLBACKS`, also on a retry after a partial fill; a history timeout writes nothing for that item; a queued routine task gets its routine's model; chosen model untouched; second run writes nothing; no model list → no write, then fills after sign-in; one failing item doesn't stop the rest.
5. Old-client null never clears a model. An existing chat with no record stays on its last model.
6. A source test fails if `chooseModel` or `modelRouting` returns outside the migration and stub.
7. Every row of §12 has a test that its launch names a model; a project routine with an agent passes the agent's model.
8. No screen or tool text offers Auto for a model.

9. Hidden work, table-driven on one pure function: order wins over price among models of equal strength; standard work picks standard over strong; a provider with only stronger models is passed over (`only-stronger`) for a right-sized one lower down; with no right-sized model anywhere the smallest stronger one runs; an at-limit or signed-out provider is passed over and named; unknown model only for light work; strict never goes weaker; nothing fits → typed refusal; a budget refusal does not change provider; same input, same answer.
10. Reordering changes no chat, task, agent, routine or Summary model. An old `version` is refused and nothing is written. Preview and next run agree when nothing changed.

## 10. Dev briefs, in order
Each follows this spec, runs related tests only while iterating, then `npm run typecheck && npm test` once on a VM through `fs-run.sh`.
- **B1, safe first.** `modelChoice.mjs`, `modelUsability.mjs`, `model_list`, default always set, prompt fill (§4). Owns `rpc.mjs`, `opencode.mjs`, `modelsTable.mjs`, `sessionContext.mjs`, `index.mjs`. Check: `npm run test:file -- src/server/modelChoice.test.mjs`.
- **B2, after B1 is merged. Server: every launch names a model, and the migration.**
  - Build: the tool rules of §2; §3; §6; every row of §12. `startJob` refuses an unnamed launch only after the callers in §12 pass one. Save the model on the record when queued and pass it back in `startQueuedJob`. Remove `modelHint` and the routing block in `startJob`. `pickOtherModel` follows §1.
  - One helper gives "the chat's model" (§4 order) for the rows that need it. Use the one B1 wrote for prompts; if it is private, export it.
  - Owns: `delegate.mjs`, `routines.mjs`, `agents.mjs`, `agentTrials.mjs`, `namedModelsMigration.mjs`, `dbTasks.mjs`, the delegate / routines / agents tools (V2, and the V1 `delegate.ts`), `scripts/opencode-v2/parent-folder.e2e.mjs`; in `index.mjs` only the forge launch and migration wiring; in `rpc.mjs` only `delegate:start`.
  - Bounds: no new setting or step. One merge: migration, callers and the requirement together.
  - Check: `npm run test:file -- src/server/namedModelsMigration.test.mjs`, then the same for `delegate.test.mjs`, `delegateQueue.test.mjs`, `routines.test.mjs`, `agents.test.mjs`, `agentTrials.test.mjs`.
- **B3, after B1, parallel with B2. Desktop.**
  - Build: remove the Auto rows and `kind:"auto"`; stop calling `routing:choose` in `ChatPanel`, with its boundary and eco state; delete `manta:model-auto:*` keys once; show a saved but unavailable model by name; show the box's refusal in the existing send-error banner; Summary card per §5; remove `ModelsWeCouldntIdentify` and the "Auto needs" lines. A routine with an agent and no model reads "{agent}'s model".
  - Owns: `src/renderer/**` only. Leave shared router files for B5. Load the `modern-web-guidance` skill first. Adds no control.
  - Check: `npx vitest run src/renderer/work/RoutineSettingsPage.test.tsx src/renderer/ChatPanel.harness.test.tsx src/renderer/AgentChangeCard.test.tsx src/renderer/Settings.test.tsx`.
- **B4, any time.** iPhone: the "Auto" fallbacks in `ReplyCards.swift` and `WorkWords.swift` become "Model not set". Check through the iOS build in `mobile/native/AGENTS.md`.
- **B5, last, after B2 and B3. Hidden models and deletion.**
  - Build: `providerOrder.mjs` (order, list, save) and `hiddenWorkModel.mjs` (the pure rule) per §5; switch `defaultResolveModel` to it; the two RPC channels and their types; the Summary model's first pick; then §7. Find importers of each router file first; move what the optimizer or summary ranking uses; keep the `routing:choose` stub.
  - `model_list` sorting: `listChoices()` (B1's `modelChoice.mjs`) orders rows by provider order, then as B1 does, with at most 8 rows a provider (when there are several) so the first can't fill the 25. B1 needs no change now.
  - Owns: `providerOrder.mjs`, `hiddenWorkModel.mjs`, `modelChoice.mjs` (sorting only), `backgroundModelRunner.mjs`, `summaryModel.mjs`, `checkModel.mjs`, `modelsUnidentified.mjs`, `routingServices.mjs`, the shared router files, `scripts/routing/`, repo notes; in `index.mjs` / `rpc.mjs` only their wiring. **Not `voice/**`.** Voice calls `resolveCheapWriter`, so keep that function's contract.
  - Order: two merges if useful. First the order, rule and RPC (B6 can then start); then the deletions.
  - Check: `npm run test:file -- src/server/hiddenWorkModel.test.mjs`, then the same for `providerOrder.test.mjs`, `modelChoice.test.mjs`, `summaryModel.test.mjs`, `checkModel.test.mjs`, `backgroundModelRunner.runs.test.mjs`, `rpc.summaryModel.test.mjs`.
- **B6, after B3 and B5's first merge. Desktop provider order.**
  - Build: the section from the approved design over the §5 contract. Reuse the Research sources list's buttons, focus handling, announcement and instant save; share its pure move helper, don't build a flag-steered common card. Every press shows its result or the box's sentence; `stale` reloads. Load `modern-web-guidance` first.
  - Owns: new `src/renderer/settings/ProviderOrderCard.tsx` and its test, its mount in Settings, `api/httpApi.ts`, `src/shared/api.ts`, demo data.
  - Bounds: only the reorder control and read-only facts. No model picker per kind of work.
  - Check: `npx vitest run src/renderer/settings/ProviderOrderCard.test.tsx src/renderer/Settings.test.tsx`, then the Research sources card's test.

Likely conflicts: voice tasks (`index.mjs`); "Needs you" cards (`agents.mjs`, `ChatPanel.tsx`).

## 11. Confirm while building
- The text format of `session_v2.model` (B2, on a copy of a real store).
- OpenCode's rule for a subagent block with no model.
- iPhone screens beyond the two files found by search.

## 12. Every launcher
From a search of `src`, `scripts` and the tools for `startJob`, `startJobWithApproval`, `startCommandJob`, `continueJob` and `delegate:start`. "Chat's model" = the §4 order for the parent chat.

| Launcher | Passes today | Will pass |
|---|---|---|
| `delegate` tool (`requests/registration.mjs` → `startJobWithApproval`) | named or none | the named model, required |
| `delegate:start`: desktop plan card, Inbox "Delegate in background", old clients (`rpc.mjs`) | the picked model or none; Inbox none | the picked one, else the chat's model |
| Forge rule `do: delegate` (`index.mjs`) | **none** | the model of the project chat it runs under |
| @mention (`agents.mjs` dispatch) | agent's or none | agent's |
| `agent_handoff`, new task | named, agent's or none | named, else agent's |
| `agent_start_task` (`chatStart`), new task | calling message's model, else agent's | same; its refusal drops "or use Auto" |
| Tracker launch, new task | agent's or none | agent's |
| Agent refresh and team check-up (`architectRoutineFields`) | Architect's or none | Architect's |
| Routine as a project job (`routines.mjs` `jobs.start`) | routine's or **none, even with an agent** | routine's, else agent's |
| Headless routine and its resends (`oc.sendPrompt`, not `startJob`) | routine's, else unnamed | routine's, else agent's, recorded as `sendModel` |
| Trial arms (`agentTrials.mjs`, `oc.createSession`) | arm's or none | the arm's agent model, required |
| Slash command in background (`startCommandJob`) | composer's, else parent's, may be none | same, else the chat's model |
| Queued start (`startQueuedJob`) | stored input, unnamed if it was | the record's saved model |
| Follow-up rounds (`continueJob`): `delegate_send`, handoff and tracker rounds, answers, recovery resume, `handedActions` | named, else last used; none on an old record | same, else the old session's model, agent's, default |
| `startAfresh` | named, else `launch.model` | same fallback as follow-up rounds |
| Recovery `rerunTracked` / `runRoutine` | through the tracker / routine rows | those rows |
| Task machines (`placeTask`, `startOnMachineNow`, `roundToMachine`, `machineRoom`) | record's, else `getTaskModel` | the record's; the `unnamedTaskModel` fallback goes |

Not launchers of ours: `adoptSubagentJob` (OpenCode already started it), `capabilities.mjs` `startJob` (Mac plugin jobs), the worker protocol's `startJob` (reducer step).

**Scripts:** only `scripts/opencode-v2/parent-folder.e2e.mjs` starts a job with no model; it gets a mock one. `c1-smoke`, `question-capture`, `resume-across-upgrade`, `routine-resume-restart`, `task-cleanup`, `task-finishes-once` and `workers.e2e` already name one. Unit tests that call `startJob` unnamed need one added in B2.

**Cost note:** Inbox and forge tasks were routed, often to a cheap model. No picker may be added there, so they now run on the chat's model and may cost more.

## 13. Answers and what is left
- **Never-run routines (answered):** keep what unassigned routines run on; `ROUTINE_FALLBACKS` stands.
- **Hidden checks (answered):** the best fit from what is available, in a provider order the user sets (§5).
- **The first provider has only a stronger, dearer model than the job needs (answered):** go on to the next provider with a right-sized one.
