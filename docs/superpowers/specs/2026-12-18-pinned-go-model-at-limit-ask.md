# A hand-picked OpenCode Go model at its limit asks the user before switching — spec

Date: 2026-12-18 · Status: draft spec for @dev and @reviewer, review round 0 · Author: @product-manager · Tracker: #99 (child of #96)

**Builds on (all existing):**
- `2026-12-17-opencode-go-subscription.md` (#1942): Go's meters, its cap classifier entry, "Auto skips exhausted Go", and the stop-and-resume of a conversation at Go's cap.
- `2026-12-17-unattended-work-reliability.md` §4.L (the shared "is this plan at its limit, until when" fact, `src/server/providerLimits.mjs`) and §4.B (the tracker parks a task whose plan is at its limit until the reset and tells the lead once, `src/server/tracker/limits.mjs`).
- `2026-12-15-non-blocking-questions.md` (the one question store every session uses, `src/server/taskQuestions.mjs`; Needs you; the settle check `src/server/settleCaptured.mjs`).
- `2026-12-17-needs-you-signal.md` (Needs you shows only what the user must answer; lapse rules).

**The settled product decision (not reopened here).** On 18 Dec the user answered #99 in Needs you: when an agent's pinned OpenCode Go model hits Go's weekly cap, **"Ask the user before switching each time."** So: no automatic switch, no silent failing until the reset. This spec is that one approved prompt and nothing more. Anything else that came up is in §11 as a question, not in scope.

**Sibling, not duplicate.** #96 (fix in build) makes Auto read Go's meter reliably so *Auto-routed* work skips an exhausted Go. This spec is only about work whose Go model was **chosen by hand**, where Auto's skip doesn't apply by design (#1942: "A hand-picked one shows the provider's error").

## 1. Problem

**Story.** On 18 Dec at 10:05 UTC a @tech-lead task in ronda ran on its agent's own model, OpenCode Go GPT-6 Luna, and failed with "OpenCode Go usage limit reached (weekly)". The weekly window resets in 2 days 13 hours. The agent's model setting names that Go model, so every task the agent gets until Monday runs on Go and fails the same way. Today:
- a task the tracker launches is parked until the reset, and the project's lead chat is told "Relaunch any of them on another agent or model if they shouldn't wait" (§4.B). The lead may then switch the model **on its own**;
- a task the lead hands off fails within seconds; the lead's instructions say to set another model "when the agent's own model hits a usage limit" (`src/server/agents.mjs`, lead guidance), so again the lead switches **on its own**, or the work just sits;
- a conversation on a hand-picked Go model stops and is listed under "stopped by plan limit", to be resumed at the reset.

The user wants neither outcome: not days of failure, and not a switch nobody asked them about.

**Who has it.** Anyone who connected OpenCode Go and set an agent (or a routine, a handoff, or a conversation) to a Go model by hand. Go's weekly window is 50% of the monthly allowance and resets Monday 00:00 UTC, so a busy week can leave days of dead time.

**How we'll know it worked.**
- Outcome: after a hand-picked Go model hits a weekly or monthly limit, the user gets one question per stopped piece of work, and the work runs again either on the model they picked or on Go after the reset. Baseline (18 Dec): 0 questions; the task failed and the agent's next tasks would fail the same way. Target: 100% of such stops produce a question within 1 minute of the stop.
- Guardrail: **0** relaunches of a Go-pinned agent's task on a non-Go model without an answered question (no switch the user didn't approve, by Manta or by the box).
- Guardrail: Claude, Codex and Kimi limits behave exactly as today (Envie's lead keeps re-queuing Codex work on Anthropic itself, per its own decision record).
- Guardrail: the agent's model setting is never changed by this feature.

## 2. Appetite

One PR, about 3 days. It reuses the limit fact, the tracker's park-until-reset, the question store and its cards, and the existing "continue this task on model X" path the lead already uses. That rules out:
- a new screen, a new setting, a per-agent fallback model, or a "remember my choice" option (all would be new controls; none is approved);
- touching Auto routing (#96 owns it);
- other providers' limits (the user's decision was about Go);
- grouping several stopped tasks into one question (see Q2).

## 3. Scope

**In**
1. Detecting the trigger (§6 FR-001): work on a **hand-picked** Go model stopped by a Go plan limit whose reset is more than 5 hours away (the weekly or monthly window; the 5-hour window can never qualify).
2. One question to the user per stopped piece of work, written by the box, in Needs you and, for a conversation, also as a card in that conversation. Desktop and iOS show it with the existing question card.
3. Carrying out the answer: run that same piece of work now on the chosen model (that work only), or keep waiting.
4. Keeping the lead from switching on its own: the lead's limit post and task results say the user is being asked; the lead's handoff guidance stops telling it to switch a pinned Go model by itself.
5. The update path: items already parked on a Go limit when the box upgrades get their question on the first pass.

**Out (no-gos)**
- Auto-routed work on Go: #96. If Auto still sends work to an exhausted Go, that is #96's bug, and no question is asked.
- Changing the agent's model setting, permanently or for a while: the answer is per occurrence ("each time").
- Claude, Codex, Kimi limits: unchanged. The user decided this for Go only (Q3).
- The 5-hour window: unchanged, it waits and resumes as today. The question named the weekly cap, and a wait of at most 5 hours is not the "fails for days" problem (Q1).
- A "cancel this task" option: not part of the approved prompt. The existing Dismiss on the card and the lead's and Fleet's existing stop controls already cover it.

**Accepted limits**
| Case | What happens | Why acceptable |
|---|---|---|
| Nobody answers | The work waits for the reset, as it does today, and runs on Go again then. The question leaves Needs you at that moment. | Waiting is today's safe default; the user chose to be asked, not to be blocked. |
| A monthly limit more than 7 days away | The question expires after 7 days like every stored question (`taskQuestions.mjs`, "left unanswered for 7 days"); the work keeps waiting for the reset. | Rare (Go's monthly cap) and nothing is lost. |
| Five stopped tasks of one agent | Five questions. | "Each time" read literally; Q2 asks whether to group. |
| No other model can run the work (nothing else is ticked and usable) | No question; the work waits as today. | A question with only "wait" asks nothing. |
| The user picks a model that then fails too (its own limit, an error) | That failure is handled by that model's own rules, as for any task. | Same as a lead's relaunch today. |

## 4. Options

| Option | What | Verdict |
|---|---|---|
| A. The lead asks (LLM) | Tell the lead, via its post and guidance, to ask the user with the `question` tool before switching. | Rejected: depends on a lead turn running (the failure mode of `2026-12-17-unattended-work-reliability.md` R6), and the settle check may settle the lead's question under the user's autonomy settings, which is the opposite of "ask each time". |
| **B. The box asks and carries out the answer (chosen)** | The box writes the question into the existing question store, exempt from the settle check, and acts on the answer itself. | Deterministic, works with no lead awake, works for tracker tasks, handoffs, routine runs and conversations through one path. |
| C. Warn in the agent's settings | A notice on the agent when its pinned plan is used up. | Not what the user chose; would be a new control. |

## 5. User stories

**US-1 (P1) A background task stops on a pinned Go model.**
Given @tech-lead's model setting is an OpenCode Go model and Go's weekly window is at 100% until Mon 21 Dec 00:00 UTC,
When a task of @tech-lead (launched by the tracker, by a lead handoff with no model named, or a routine run naming that agent or a Go model) ends on Go's plan limit,
Then within 1 minute Needs you shows one question for that task: what stopped, the model, the limit, the reset time, and the options of FR-004;
And the task is not relaunched on any other model, by the box or by the lead, before the user answers;
And the agent's model setting is unchanged.

**US-2 (P1) The user picks another model.**
Given the question of US-1 is open,
When the user picks "Run it on <model>" (or types a model name that matches a usable model),
Then the same task continues on that model: same brief, same branch and folder for a code task, the same tracker item and label round; the card closes saying it was sent;
And the next task @tech-lead gets starts on its own Go model again (and, if Go is still at its limit, asks again);
And a tracker row that was parked for the reset leaves the park and is not launched a second time at the reset.

**US-3 (P1) The user chooses to wait, dismisses, or doesn't answer.**
Given the question of US-1 is open,
When the user picks "Wait for the reset", dismisses the card, or never answers,
Then nothing changes: the work waits and runs on Go after the reset, as today;
And when Go's limit has reset (the limit fact reports room, or the work ran again), an unanswered question leaves Needs you on its own.

**US-4 (P1) The answer can't be carried out.**
- Given the user picks a model, when the relaunch is refused (the task no longer exists, the model is no longer usable, the box refused the launch), then the card stays open and shows the reason in one sentence (e.g. "That task no longer exists; ask in a chat instead.", "GPT-6.2 Sol can't run tasks right now: unticked in Models"), and nothing is launched.
- Given the user types a name that matches no usable model, then the card stays open and says "No model matched "<text>". Closest models: …" (the existing wording of `delegate.mjs`).
- Given Go's limit reset before the answer arrived, then a "Run it on <model>" answer is refused with "Go's limit has reset; this task is running on its own model again", and nothing is launched twice.
- A busy box that queues the relaunch counts as sent (the queue starts it), as for any handoff.

**US-5 (P1) A conversation on a hand-picked Go model.**
Given a conversation (the user's own, an agent's conversation, or a lead chat) whose model was picked by hand and is a Go model,
When its turn ends on Go's weekly or monthly limit,
Then the conversation shows the question card in its transcript and Needs you lists it, with the same options;
And picking a model continues the conversation ("Keep going") on that model, which becomes the conversation's model as if picked in the model picker; the conversation leaves the "stopped by plan limit" list;
And "Wait" or no answer leaves today's stopped-and-resume-at-reset behaviour untouched.

**US-6 (P1) Nothing else changes.**
- A Claude, Codex or Kimi limit: no question; the lead is told and may relaunch as today.
- Auto-routed work on Go: no question (#96).
- A Go 5-hour window, or any Go limit whose reset is 5 hours away or less: no question; waits as today.
- A Go free model (`-free`), an entitlement error, or a plain throttle: not a plan limit (the existing classifier), no question.

**US-7 (P2) The lead is told, and doesn't switch.**
Given a Go-pinned task stopped and the user is being asked,
When the lead reads the tracker's limit post or the task's result,
Then it reads, for those items: "The user is asked whether to run it on another model; don't relaunch it on another model yourself."; and the lead's handoff guidance no longer lists "the agent's own model hits a usage limit" as a reason to set a model when that model is an OpenCode Go model.

## 6. Requirements

- **FR-001 Trigger.** A question is created when all of these hold:
  1. the work's model is an OpenCode Go model (provider `opencode-go`) **chosen by hand**: the agent's model setting, a model named on the handoff, routine or task, or a model picked in a conversation's model picker. Not when Auto routing chose it (the task record shows a routed model and no requested model; a conversation on Auto);
  2. the work stopped on a Go plan limit, as decided by the existing shared limit fact: the cap classifier matched Go's refusal (`GoUsageLimitError` / "go usage limit", `usageStopper.mjs`), or the Go meter read a window at 100% when it failed (`usage.mjs`, `providerLimits.mjs`). The meter is the main signal, the error wording the backup. The text "OpenCode Go usage limit reached (weekly)" is never parsed on its own;
  3. the reset time is more than 5 hours away, or unknown;
  4. at least one other model can run the work (FR-003 finds one).
  A tracker row the dispatcher parks **before** launch because its handler's pinned Go model is at its limit (`limitForHandler`) also counts: it is the same occurrence, found without a launch.
- **FR-002 One question per occurrence.** One question per stopped task (tracker row, handoff task, routine run) or conversation per Go limit episode (reset time). A repeated failure or re-park of the same work in the same episode does not create a second question. A new episode (Go resets, fills up again) asks again.
- **FR-003 The suggested models.** Up to two: what Auto would choose for this agent's task right now (the same choice and tier floor Auto uses for that agent), over the user's ticked, usable models with every OpenCode Go model left out; the second is Auto's next choice. Auto itself is not changed.
- **FR-004 The question.** Written by the box, never by a model. Wording (to be confirmed by @product-designer, §9):
  - Question: "<@agent>'s task “<task title>” (<project>) stopped: its model, OpenCode Go · <model name>, is at Go's <weekly|monthly> limit until <reset, local time>. Run it on another model now, or wait?" For a conversation: "This conversation's model, OpenCode Go · <model name>, is at Go's … Continue on another model now, or wait?" An unknown reset says "until Go's limit resets".
  - Options, in this order: "Run it on <suggestion 1>", "Run it on <suggestion 2>" (if any), "Wait for the reset (<reset>)". The recommended option is suggestion 1 when the reset is more than 24 hours away, else the wait option.
  - The existing typed answer is accepted as a model name, matched with the shared model matcher against usable models.
- **FR-005 Never settled for the user.** The settle check (`settleCaptured.mjs`) never settles this question, whatever the autonomy settings say. The user's #99 answer is the rule.
- **FR-006 Carrying out a model answer.** The box itself continues the stopped work on the chosen model, for that work only (the existing continuation used by `agent_handoff` with `continueJob` and a model; for a parked tracker row, its launch with that model now, and the row leaves the limit park). The answer is not routed through the lead. The agent's model setting is never written.
- **FR-007 Carrying out "wait", Dismiss, or no answer.** No change to the work. The question leaves Needs you when the limit fact reports room for Go, or when the work ran again by any path.
- **FR-008 Failure reasons.** Every refusal of FR-006 leaves the card open with a one-sentence reason (US-4). No refusal is silent; no relaunch happens twice.
- **FR-009 The lead.** For items and tasks with an open FR-004 question: the tracker's limit post (`limits.mjs`) and the task's result say the user is being asked and the lead should not relaunch on another model (US-7 wording). The lead's handoff guidance (`agents.mjs`) is narrowed so the "agent's own model hits a usage limit" reason excludes OpenCode Go models. Other providers' wording is unchanged.
- **FR-010 Update path.** Server code only: no config, no setting, no data migration. On the first tracker pass after the upgrade, rows already parked on a Go limit whose handler is pinned to Go get their question (FR-002 dedupes). Conversations already listed as stopped are not back-filled (accepted: the user can still resume them as today).
- **FR-011 Log line.** Each question created, answered, refused or lapsed writes one box log line (`[go-pin-ask] …` with the work id, episode and outcome), so the measurement of §1 can be done from the journal.

## 7. Technical approach (high level)

- **Detect** where the facts already meet: the tracker's park on a plan limit (`tracker/engine.mjs`, `limitOfJob`, `limitForHandler`), a task's failed end (`delegate.mjs`), and the stop record of a conversation (`usageStopEnroll.mjs`). "Hand-picked" comes from the task record (a requested model, `jobModel.mjs`) or the conversation's own model choice.
- **Ask** through the existing question store (`taskQuestions.mjs`) with owner `job` or `chat`, so Needs you, the chat card, iOS and the lapse/expiry rules all apply unchanged. The record is marked box-written with a model-switch action, which (a) skips the settle check and (b) makes the box execute the answer instead of delivering it as text.
- **Act** with what exists: the task continuation that takes a model (the path `agent_handoff` with `continueJob` uses), the tracker's launch of a row, and for a conversation the prompt-delivery used by the resume engine ("Keep going") with a model.
- **No new route.** The answer comes in through the existing question-answer channel; its refusal sentences are user-facing (class 1 in the BET-1460 sense): plain sentences, never raw errors.
- **Contract for parallel work** (store record fields added; everything else as today):
  `{ …existing question fields, by: "box", action: { kind: "switch-model", provider: "opencode-go", episode: <resetsAt ms|null>, work: { kind: "job"|"row"|"chat", id }, suggestions: ["provider/model", …] } }`. An answer whose picked label is a suggestion, or typed text that matches a usable model, is a switch; the wait label or Dismiss is a wait.

## 8. Libraries considered

| Need | Chosen | Considered | Why |
|---|---|---|---|
| Detecting the limit | Existing limit fact + cap classifier (`providerLimits.mjs`, `usageStopper.mjs`) | — | Already in production for Go (#1942) and the tracker. |
| Asking and storing the answer | Existing question store and cards | — | Already rendered on desktop, web and iOS, with lapse and expiry. |
| Matching a typed model name | Existing shared matcher (`src/shared/modelGuide.mjs`) | — | The one matcher the repo allows. |

No new dependency, so no package numbers to fetch. No new web UI: the existing question card is reused, so no modern-web-guidance search was needed.

## 9. Design

No new screen. @product-designer only confirms the wording of the FR-004 card in Needs you and in a chat transcript (desktop and iOS), as an existing question card with three options and the typed answer. Optional; @dev can ship the FR-004 wording as written.

## 10. Risks

1. **The lead switches anyway.** Its instructions and the limit post today invite it to. Mitigation: FR-009, plus the guardrail measurement (a non-Go relaunch of a Go-pinned task without an answered question).
2. **Noise.** An agent with many queued items hits Go's cap and Needs you fills with near-identical questions. Mitigation: FR-002 dedupes per work and episode; Q2 decides grouping after a week of real use.
3. **A suggestion the user didn't expect** (Auto's pick may be a pricier or different-family model). Mitigation: the card names the model; nothing runs without a click.

## 11. Open questions

- **Q1 (not blocking): should the 5-hour window ask too?** Recommendation: no. The user's question named the weekly cap, and a wait of at most 5 hours isn't the problem. Built as: ask only when the reset is more than 5 hours away.
- **Q2 (not blocking): one question per stopped task, or one per agent per limit episode covering all its waiting tasks?** Recommendation: per task for v1 (the literal reading of "each time"); revisit after a week if Needs you gets noisy. Grouping would be a different card and needs the user's approval.
- **Q3 (not blocking): should Claude, Codex and Kimi pinned models get the same question?** Recommendation: no, not without the user saying so. Envie's lead re-queues Codex work on Anthropic by itself today, and the user confirmed that is intended (unattended-work spec §5).
- **Q4 (not blocking): is "what Auto would choose, Go left out" the right suggestion?** No agent has a fallback-model setting today, and adding one would be a new control. Recommendation: yes for v1.
- **Unapproved proposals, not in scope:** a "Stop this task" option on the card; a "don't ask again for this agent" choice; a warning on the agent's settings when its pinned plan is used up. Each would need the user's approval.

**Assumptions**
- `[NEEDS CLARIFICATION: which path launched the 18 Dec @tech-lead task in ronda]`. It doesn't change the design: every path in US-1 is covered.
- The iOS Needs-you card renders a box-written question with options and a typed answer like any captured question (it uses the same contract).

## 12. Hand-off

- **Goal:** when work on a hand-picked OpenCode Go model stops on Go's weekly or monthly limit, the box asks the user, once per stopped piece of work, whether to run it now on another model or wait, and carries out the answer for that work only.
- **Must keep:**
  - no switch without an answered question, by the box or the lead;
  - the agent's model setting is never written;
  - Auto routing untouched (#96);
  - other providers' limit behaviour unchanged;
  - no new screen, setting or control beyond the one question;
  - the settle check never answers this question.
- **Acceptance criteria:**
  1. A tracker task of an agent pinned to a Go model, ending on Go's weekly limit with reset 2 days away, produces exactly one Needs-you question within 1 minute, with options "Run it on <Auto's non-Go choice>" (recommended), an optional second model, and "Wait for the reset (<time>)".
  2. The same for a lead handoff task with no model named, and for a routine run on a Go-pinned agent.
  3. A tracker row parked before launch because its handler's pinned Go model is limited also gets one question; re-parking it in the same episode adds none.
  4. Picking a model continues the same task (same item, round and branch) on that model within 1 minute; the agent's model setting file is byte-identical before and after; the row is not launched again at the reset.
  5. The agent's next new task starts on its Go model; if Go is still limited it gets its own question.
  6. "Wait", Dismiss or no answer: no launch on another model; at the reset the work runs on Go and the open question leaves Needs you.
  7. Each refusal of US-4 shows its sentence on the card, leaves it open and launches nothing; an answer after the reset launches nothing.
  8. With the autonomy mode set to the most permissive level, the question is still shown to the user and never settled by Manta.
  9. A Codex limit on a Codex-pinned agent, an Auto-routed Go task, a Go 5-hour window, a reset 4 hours away, a `-free` model refusal: no question.
  10. A conversation on a hand-picked Go model at its weekly limit shows the card in the transcript and in Needs you; picking a model sends "Keep going" on it and it becomes the conversation's model; it leaves the stopped list.
  11. The lead's limit post and the task result carry the US-7 sentence for those items; the lead guidance no longer invites a model switch for a pinned Go model.
  12. After upgrade, a row already parked on a Go limit with a Go-pinned handler gets its question on the first pass, with no manual step.
- **Accepted limits:** §3 table.
- **Spec:** `docs/superpowers/specs/2026-12-18-pinned-go-model-at-limit-ask.md`.
- **How to check:** unit tests per file for the trigger (FR-001 table), dedupe, suggestions, settle exemption and the answer actions, run locally one file at a time; an e2e on the pinned opencode with the existing Go mock (`scripts/opencode-v2/opencode-go.e2e.mjs`: inference answers the weekly 429, usage reads 100% weekly) for AC1, AC4, AC6 and AC10. Builds, the full suite and typechecks run on Freestyle VMs (`~/.local/bin/fs-run.sh`), never on the dev box.
- **Measure for two weeks after release (the lead turns this into a scheduled check):** from the box journal, count `[go-pin-ask]` created / answered-switch / answered-wait / lapsed, and every task of a Go-pinned agent that was relaunched on a non-Go model (task records: requested model `opencode-go/*` followed by a continuation on another provider). Threshold: any such relaunch without an answered question is a bug; more than 10 questions in one day from one agent triggers Q2.

Left out on purpose: Auto routing (#96), other providers, grouping, a per-agent fallback setting, and any extra option on the card.
