# No automatic model choice (2026-12-29)

Base: c85d6852. Amended the same day: decisions, migration checked on live data, every launcher listed (§12). Rule: **a run uses a model somebody named and Manta saved. Nothing chooses at run time.** Not in scope: the voice writer (a named model, being rebuilt by a voice task), autonomy levels, seat (account) mode "Automatic", automatic handoff.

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
- A box-made failure keeps the routine enabled.

## 4. Chats and the default
`config.defaultModel` is the one default, and must always be set once a model exists. Set at boot, at provider sign-in and on model-list refresh, only when null: newest valid `model-prefs` recent, else `getDefaultModel()`. It is visible in Settings → Models. Clearing it, or hiding its model, is refused: "Pick another default first."
- New chat: agent's own model for an agent chat; else `defaultModel`.
- Server `opencode:prompt` / `run-command` with no model: session's `model-prefs` record → model of its last reply → `defaultModel`; save the result to `model-prefs`. Last reply comes before default so an existing chat never jumps. `contextModelFor` must use the same order.
- One provider: everything uses its models. None signed in: existing connect-a-provider screen; creation returns `model_required` with "No model is connected yet."

## 5. Hidden models
**Decided.** The Summary model counts. It is picked once, saved and visible, then never moved by Manta. When it becomes invalid it shows the existing "unavailable" state, and its jobs use the chat's own model until someone picks. The "auto" tag and the "better available" prompt go; `source` stays readable.

Background classes stop using the router: `nano` → Summary model. `mid` / `deep` → one constant in `backgroundModelRunner.mjs`:

    const CHECKS_RUN_ON = "default"; // PENDING, question A: "default" | "summary"

A check that must differ from the checked model takes whichever of the default and Summary models differs, else the same one (already allowed). None usable → the existing typed refusal. The background budget still limits spend.

## 6. Migration
`src/server/namedModelsMigration.mjs`, run by the server after boot, through each store's own writer and lock. It starts only after a **strict** model-list read; otherwise it does nothing and retries at sign-in and list refresh. It fills only empty values, so it is idempotent without a marker and never touches a chosen model.

**Live data (29 Dec, read by the lead):** 94 active routines have no model and no agent. 53 have a recorded `run.model`, all the same cheap model the router picked. 41 have none; 40 of those never ran. The default costs about 40 times more per token, so "else default" would raise cost sharply.

Routine fallbacks are one ordered list, so either answer is a one-line change:

    const ROUTINE_FALLBACKS = [ownLastRun, boxLastUnassignedRun, defaultModel]; // PENDING, question B: drop the second entry for "default"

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
4. Migration tests: own run wins, headless included; an agent routine that ran as a project job keeps that model, one that never ran stays empty; an unrun routine follows `ROUTINE_FALLBACKS`, also on a retry after a partial fill; a history timeout writes nothing for that item; a queued routine task gets its routine's model; chosen model untouched; second run writes nothing; no model list → no write, then fills after sign-in; one failing item doesn't stop the rest.
5. Old-client null never clears a model. An existing chat with no record stays on its last model.
6. A source test fails if `chooseModel` or `modelRouting` returns outside the migration and stub.
7. Every row of §12 has a test that its launch names a model; a project routine with an agent passes the agent's model.
8. No screen or tool text offers Auto for a model.

## 10. Dev briefs, in order
Each follows this spec, runs related tests only while iterating, then `npm run typecheck && npm test` once on a VM through `fs-run.sh`.
- **B1, safe first.** `modelChoice.mjs`, `modelUsability.mjs`, `model_list`, default always set, prompt fill (§4). Owns `rpc.mjs`, `opencode.mjs`, `modelsTable.mjs`, `sessionContext.mjs`, `index.mjs`. Check: `npm run test:file -- src/server/modelChoice.test.mjs`.
- **B2, after B1 is merged. Server: every launch names a model, and the migration.**
  - Build: the tool rules of §2; §3; §6; every row of §12. `startJob` refuses an unnamed launch only after the callers in §12 pass one. Save the model on the record when queued and pass it back in `startQueuedJob`. Remove `modelHint` and the routing block in `startJob`. `pickOtherModel` follows §1.
  - One helper gives "the chat's model" (§4 order) for the rows that need it. Use the one B1 wrote for prompts; if it is private, export it.
  - Owns: `delegate.mjs`, `routines.mjs`, `agents.mjs`, `agentTrials.mjs`, `namedModelsMigration.mjs`, `dbTasks.mjs`, the delegate / routines / agents tools (V2, and the V1 `delegate.ts`), `scripts/opencode-v2/parent-folder.e2e.mjs`; in `index.mjs` only the forge launch and migration wiring; in `rpc.mjs` only `delegate:start`.
  - Bounds: no new setting or step. One merge: migration, callers and the requirement together. Question B must be answered before merge, not before starting.
  - Check: `npm run test:file -- src/server/namedModelsMigration.test.mjs`, then the same for `delegate.test.mjs`, `delegateQueue.test.mjs`, `routines.test.mjs`, `agents.test.mjs`, `agentTrials.test.mjs`.
- **B3, after B1, parallel with B2. Desktop.**
  - Build: remove the Auto rows and `kind:"auto"`; stop calling `routing:choose` in `ChatPanel`, with its boundary and eco state; delete `manta:model-auto:*` keys once; show a saved but unavailable model by name; show the box's refusal in the existing send-error banner; Summary card per §5; remove `ModelsWeCouldntIdentify` and the "Auto needs" lines. A routine with an agent and no model reads "{agent}'s model".
  - Owns: `src/renderer/**` only. Leave shared router files for B5. Load the `modern-web-guidance` skill first. Adds no control.
  - Check: `npx vitest run src/renderer/work/RoutineSettingsPage.test.tsx src/renderer/ChatPanel.harness.test.tsx src/renderer/AgentChangeCard.test.tsx src/renderer/Settings.test.tsx`.
- **B4, any time.** iPhone: the "Auto" fallbacks in `ReplyCards.swift` and `WorkWords.swift` become "Model not set". Check through the iOS build in `mobile/native/AGENTS.md`.
- **B5, last, after B2 and B3. Hidden models and deletion.**
  - Build: §5, then §7. Find importers of each router file first; move what the optimizer or summary ranking uses; keep the `routing:choose` stub.
  - Owns: `backgroundModelRunner.mjs`, `summaryModel.mjs`, `checkModel.mjs`, `modelsUnidentified.mjs`, `routingServices.mjs`, the shared router files, `scripts/routing/`, repo notes; in `index.mjs` / `rpc.mjs` only their wiring. **Not `voice/**`.** Voice calls `resolveCheapWriter`, so keep that function's contract.
  - Question A must be answered before merge, not before starting.
  - Check: `npm run test:file -- src/server/summaryModel.test.mjs`, then the same for `checkModel.test.mjs`, `backgroundModelRunner.runs.test.mjs`, `rpc.summaryModel.test.mjs`.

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

## 13. Pending with the user
| Question | Options | Recommended | Line that changes |
|---|---|---|---|
| A. What do hidden checks run on? | default model / Summary model | default | `CHECKS_RUN_ON` (§5) |
| B. What does a routine that never ran get? | the model unassigned routines have been using / default | the former | `ROUTINE_FALLBACKS` (§6) |
