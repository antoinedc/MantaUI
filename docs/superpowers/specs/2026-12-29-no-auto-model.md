# No automatic model choice (2026-12-29)

Base: c85d6852. Rule: **a run uses a model somebody named and Manta saved. Nothing chooses at run time.** Not in scope: autonomy levels, seat (account) mode "Automatic", automatic handoff.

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
| Routine as a project job | routine's, else agent's, else router | routine's, else agent's; one must exist |
| Headless routine | same, else OpenCode default | same |
| Chat on Auto (desktop) | `routing:choose` at boundaries | §4 |
| Chat on "Server default" | client sends none | box fills it, §4 |
| Fresh-session handoff | carries choice, Auto included | carries the named model |
| Continued round | last model used | unchanged |
| OpenCode subagents | named agent block, else OpenCode's own rule | unchanged; not chosen by Manta |
| Failed task, "Use {model}" | router suggests, person answers | suggests the default model if it differs and is usable, else no such option |
| Background classes (`TASK_CLASSES`), checks, grading, upgrade check | router by strength | §5 |
| Voice writer | Sonnet 5.5 if listed, else Summary model | Summary model only (it is a hard-coded model today) |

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
- A box-made failure keeps the routine enabled.

## 4. Chats and the default
`config.defaultModel` is the one default, and must always be set once a model exists. Set at boot, at provider sign-in and on model-list refresh, only when null: newest valid `model-prefs` recent, else `getDefaultModel()`. It is visible in Settings → Models. Clearing it, or hiding its model, is refused: "Pick another default first."
- New chat: agent's own model for an agent chat; else `defaultModel`.
- Server `opencode:prompt` / `run-command` with no model: session's `model-prefs` record → model of its last reply → `defaultModel`; save the result to `model-prefs`. Last reply comes before default so an existing chat never jumps. `contextModelFor` must use the same order.
- One provider: everything uses its models. None signed in: existing connect-a-provider screen; creation returns `model_required` with "No model is connected yet."

## 5. Hidden models
The Summary model **counts**: today it is silently re-picked when it disappears. It is picked once, saved and visible, then never moved by Manta. If it becomes invalid: existing "unavailable" state, and jobs use the conversation's own model as now. The "auto" tag and the "better available" prompt go; `source` stays readable.
Background classes stop using the router: `nano` → Summary model; `mid` / `deep` → default model. A check that must differ from the checked model takes whichever of these two differs, else the same one (already allowed). None usable → the existing typed refusal. The background budget still limits spend.

## 6. Migration
`src/server/namedModelsMigration.mjs`, run by the server after boot, through each store's own writer and lock. It starts only after a **strict** model-list read; otherwise it does nothing and retries at sign-in and list refresh. It fills only empty values, so it is idempotent without a marker and never touches a chosen model.

| Store | Item | Gets |
|---|---|---|
| `config.json` | `defaultModel` null | §4 rule, first |
| agent files | `model` null, not Manta | newest finished job of that agent (`jobModelOf`), else default |
| `routines.json` | no model, agent has one | unchanged (it already runs on the agent's) |
| `routines.json` | other, paused included | newest run with `run.model` (already in the store), else default |
| `delegate-jobs.json` | queued, no model | its agent's model, else default |
| `config.json` | `modelRouting` | dropped last, once nothing is left to fill |
| desktop storage | `manta:model-auto:*` | removed; box fills by §4 on next send |

- A past model is used only if still in the approved list; at its limit is fine.
- Partial failure: each item is separate, logged, and retried next boot. Until filled, a run uses `defaultModel` and saves it; with none, it fails by §3.
- Downgrade: older servers already read these fields. The missing `modelRouting` returns to its default.
- Agent files go through the agents engine's write path, not raw edits, so user text is preserved.

**Old clients** (server, desktop and iPhone update separately):
- `routines:update` / agent settings with `model:null`: value kept, reply shows the real model. Create with null: `defaultModel` saved.
- `routing:choose` stays as a stub: `{kind:"unrouted", model: incumbent ?? defaultModel, changed:false, alternatives:[], incumbentHealthy:true, incumbentStillEligible:true}`. `routing:usable-models` stays.
- `modelAuto` is no longer sent. Old runs keep their model name without "(auto)".
- Old iPhone prints "Auto" only for a null model, which no longer occurs.

## 7. Deleted
`modelRouter`, `routingBoundary`, `routingOverrides`, `autoEligibility`, `blendedPrice` (after moving anything the optimizer or summary ranking still imports), `scripts/routing/`, presets, `ModelsWeCouldntIdentify` and its server module, "Auto needs" lines in Accounts, Auto rows in ModelPicker / ModelMenu / AgentSettings / RoutineSettingsPage, `kind:"auto"` in `ModelChoice`, their tests. First move `modelUsability`, its health tables and the exhaustion check to `shared/modelUsability.mjs`. Check importers of `marginalCost` and `toolReliability` before removing them.

## 8. Libraries
| Need | Chosen | Considered |
|---|---|---|
| Validation, listing, migration | existing code (`modelGuide`, `jsonStore`, store locks) | none: no dependency is needed, so no registry figures were gathered |
| Model facts | existing models.dev cache | a second catalogue: same facts, another feed to maintain |

## 9. Acceptance
1. Unnamed `delegate` and agent-less `routine_create` create nothing and return the list.
2. A queued task starts on its saved model even if the default changed.
3. Unavailable model: failure names it; no session is created; no other model runs.
4. Migration tests: run history wins; agent routine untouched; chosen model untouched; second run writes nothing; no model list → no write, then fills after sign-in; one failing item doesn't stop the rest.
5. Old-client null never clears a model. An existing chat with no record stays on its last model.
6. A source test fails if `chooseModel` or `modelRouting` returns outside the migration and stub.
7. No screen or tool text offers Auto for a model.

## 10. Dev briefs, in order
Each follows this spec, runs related tests only while iterating, then `npm run typecheck && npm test` once on a VM through `fs-run.sh`.
- **B1, safe first.** `modelChoice.mjs`, `modelUsability.mjs`, `model_list`, default always set, prompt fill (§4). Owns `rpc.mjs`, `opencode.mjs`, `modelsTable.mjs`, `sessionContext.mjs`, `index.mjs`. Check: `npm run test:file -- src/server/modelChoice.test.mjs`.
- **B2, after B1.** Migration, required models, §3. Owns `delegate.mjs`, `routines.mjs`, `agents.mjs`, `namedModelsMigration.mjs`, the delegate / routines / agents tools. Check: `npm run test:file -- src/server/namedModelsMigration.test.mjs`, then the delegate and routines files. Migration and requirement must merge together.
- **B3, after B1, parallel with B2.** Desktop: `src/renderer/**`. Check: `npx vitest run src/renderer/work/RoutineSettingsPage.test.tsx src/renderer/ChatPanel.harness.test.tsx`.
- **B4, any time.** iPhone: the "Auto" fallbacks in `ReplyCards.swift` and `WorkWords.swift` become "Model not set". Check through the iOS build in `mobile/native/AGENTS.md`.
- **B5, last.** §5 and §7. Owns `backgroundModelRunner.mjs`, `summaryModel.mjs`, `checkModel.mjs`, `voice/**`, router files, `scripts/routing/`, repo notes.

Likely conflicts: voice tasks (`index.mjs`, `voice/**`: B5 waits for them); "Needs you" cards (`agents.mjs`, `ChatPanel.tsx`).

## 11. Confirm while building
Not verified: live record counts (this checkout's user has no box state); every `startJob` caller (list them in B2, each must pass a model); OpenCode's rule for a subagent block with no model; iPhone screens beyond the two files found by search.
