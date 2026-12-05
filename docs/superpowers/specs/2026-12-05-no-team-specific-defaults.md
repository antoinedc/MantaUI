# No defaults tuned to one user's setup — spec

Status: for @dev and @reviewer; no screen work, so @product-designer is not needed (wording changes only, listed in §9). Draft 1, written from
main at `78a3235c` (after PR #1834). **Not approved yet:** the founder approves this spec, and answers §11, before anything is built.

Builds on:
- `docs/superpowers/specs/2026-12-05-request-tracking-without-workflow.md` (same principle, applied to request tracking; this spec applies it
  everywhere else).
- The repo `AGENTS.md` rules "NEVER ADD A CONTROL OR WORKFLOW STEP THE USER DIDN'T APPROVE" and "REQUEST TRACKING RECORDS FACTS, NEVER A
  WORKFLOW".
- The read-only audit on main ~`c6ea1c3e` (items 1–4 and the "low" list), re-verified here on `78a3235c`, plus a wider audit (§4).

The user's words (2026-12-05):
- "when a user set up manta, the only thing that are hardcoded are the architect, dev and manta agents. the rest is his to setup. when talking
  with manta hsi model will decide how to setup the workflow"
- "I don't want a default setup to be overgitting the current setup"
- On the audit list: "yeah those need to be fixed, see if there are more, follow the same workflow"

## 1. Problem

**Story.** A new user installs Manta. Their projects keep finished work on a branch called `develop`, they sign in to OpenAI and Google but
not Anthropic, and they never heard of Ronda, Multica or Bookface. Today:
- a task told "never merge" can push straight to `develop`: the guard only knows `main` and `master`, so nothing stops it and nothing asks;
- every agent change the Architect makes with a script waits for a click with "the independent script check couldn't run", and no learned
  preference is ever saved, because both checks are wired to two Anthropic models this user doesn't have; nobody tells them why;
- Manta, talking in an agent's conversation, has been shown "I'll do this in **Ronda**" as the way to answer, and the routine and webhook tools
  suggest an agent called "seo" and a hook labelled "multica CAPO-123 done";
- Settings → Research sources shows another person's file path (`/home/dev/.yc/bin/yc`) as the example command and talks about Bookface;
- if they ever name a chat "knowledge: …", a background sweep deletes it after 30 minutes.

What they do today: nothing they can do. Most of it is invisible until something goes wrong (an unprotected push, a lost chat), the rest reads
as someone else's product.

**Who has it.** Every user except the founder; the founder too for any project whose default branch isn't `main`/`master`.

**How we'll know it worked.**
- Outcome: on a box with no Anthropic login, a `develop`-default project and no agent but the three built-ins, (a) a task's push to `develop`
  is stopped like a push to `main` is today, (b) a script change and a learned preference are checked by an approved model and released the way
  the user's settings say, (c) no product text or example the user or the model sees names the founder's projects, tools, people or paths.
  Checked by the tests in §8, not measured after release (no metric would move on the founder's box).
- Failure signal to watch on the founder's box after release: the share of Architect script reviews that end "couldn't run" (today it is
  whatever opencode failures cause; it must not rise). Query: `verdict === "error"` count over all records in `~/.manta/agents` change store,
  7 days before vs 7 days after the update. Threshold: any rise above 2 records/week → @dev looks at the routing.
- Guardrails: nothing that is protected today becomes unprotected (the guard only grows); no stored data changes shape; no new control.

## 2. Appetite

**Judgement call:** one PR, about **3 engineering days**. Most items are small; the two with logic are the branch guard and the check-model
routing.

That rules out:
- any new control, setting, screen or "set up your team" step (none was approved; §9 lists the copy changes only);
- asking the git host (GitHub/GitLab) for branch-protection rules: the guard uses what git on the box already knows;
- a new model-picking mechanism: the checks use the router and the approved-model list that already exist;
- re-designing the knowledge reaper, the handoff budget or the deploy-command scan beyond the specific fixes in §6.

## 3. Scope

**In:** items 1–10 of §4 (fixes in §6).

**Out (no-gos), each with a reason:**
- The three built-in agents' own names (`manta`, `architect`, `dev`), opencode's own agents, `mantaui.com`, the app ids
  `com.antoinedc.mantaui`, the default skill registry and the CHANGELOG link: they are the product's own, not one user's setup.
- The model catalogue (`modelGuide`), provider usage adapters (Claude/OpenAI limit names), the `manta-claude-max` plugin and the model-name
  checker for agent files: they describe providers in general, not this user.
- Release, CI and Codemagic scripts: they build the product, users never run them.

**Accepted limits (case → what happens → why acceptable):**
- A repository with no `origin/HEAD` and no known forge default, whose default branch is neither `main` nor `master` → the guard protects only
  `main`/`master` (today's behaviour) and logs once per project that it couldn't tell the default branch → no network call at task start, and
  nothing is less protected than today.
- Branches protected on the git host other than the default one (`release/*`, `staging`) → not protected by Manta → the user's own host rules
  still apply; Manta can't read them without a forge token per project.
- Handoff budget guesses "frontier" vs "small" from model-name words when opencode doesn't report a context window (`handoff/policy.mjs`) → kept
  → only used when the window is unknown, the words name model families in general (not this user), and the guess only changes when an
  automatic handoff fires.
- Default deploy patterns (`fly deploy`, `vercel --prod`, `npm publish`, `./scripts/deploy.sh`…) and the deploy-by-name project scan → kept →
  they only ever ADD "ask first" protection, they name public tools rather than this user's, and each project's own scan adds its real
  commands.
- The one-time V1→V2 upgrade check sends one tiny turn to a fixed Anthropic model, only when a Claude login exists → kept → one-shot migration
  that almost every box has finished; changing it now would need the upgrade harness re-run for no user benefit.

## 4. What the audit found

Severity: **High** = a different user loses data or a protection, or a feature silently stops working for them. **Medium** = every user sees
or is steered by the founder's things. **Low** = narrow or cosmetic. "New" = not in the first audit.

| # | Where (today) | What goes wrong for a different user | Severity |
|---|---|---|---|
| 1 | "Never merge" guard: the push patterns for tasks and the reading of a task's own report (`autonomy.mjs` merge patterns ~187–194, report reading ~618–634, limits wording ~569 and `autonomyShared.mjs` ~75) | Only `main`/`master` (and `trunk` in the report reading) count as "the main branch". A task can push to `develop` without asking; a task that honestly writes "merged origin/develop into my branch" is reported as a merge. | High |
| 2 | Independent checks (`agentScriptReview.mjs` ~15–28, ~176–179; used by the Architect's change records in `agents.mjs` ~5003–5015 and by learned preferences through `index.mjs` ~2780) | The script check, the routine-change check and the learned-rule check always run on `anthropic/claude-opus-5-5` or `anthropic/claude-sonnet-5-5`. Without an Anthropic login every script or routine change waits for a click ("couldn't run"), and no learned preference is ever saved (only a server log line). With Auto, the Architect may itself run on Opus, so the "independent" check runs on the same model. | High |
| 3 | Dedicated-agent suggestion (`agents.mjs` ~2809, ~5501) | Counts handoffs by comparing the agent's slug with the literal `"dev"`. Re-verified: built-ins are reinstalled when missing and no user agent can take that slug, so today it always means the built-in Dev; the flaw is the literal name in the logic, not a user-visible bug. | Low |
| 4 | Examples naming the founder's things: "Ronda" three times in the brief of every agent's own conversation (`agents.mjs` ~1100–1103); `(e.g. "seo")` in the `routine_create`/`routine_update` description (`docs/opencode-plugins-v2/manta/tools/routines.ts:16`) | The model copies examples: an agent tells a user with no Ronda "I'll do this in **Ronda**", or suggests an "seo" agent. | Medium |
| 5 | **New.** Title-prefix rules for Manta's background sessions: the reaper (`backgroundModelRunner.mjs` ~745–765, wired in `index.mjs` ~2159) deletes every session whose title starts with `knowledge:`, older than 30 min and not running; knowledge capture and the session map skip such titles (`knowledge/capture.mjs` ~55/549, `knowledge/sessionMap.mjs` ~24–29) | A user chat titled "knowledge: …" (typed, or renamed) is **deleted**, and before that is never captured. Manta's own sessions already carry the internal marker, so the title rule adds nothing but this risk. | High (unrecoverable; unlikely) |
| 6 | **New.** Multica in the webhook tool: V2 plugin `tools/webhook.ts` lines 16, 26, 30; V1 `docs/opencode-tools/webhook.ts` 59, 69, 75; the guidance every box installs (`docs/opencode-tools/GUIDANCE.md` ~240); the webhooks card's empty state (`renderer/PanelCards.tsx` ~174) | Every user's model is told "have Multica ping this session", "multica CAPO-123 done"; every user sees "have Multica ping…" in the card. | Medium |
| 7 | **New.** Bookface / YC in Settings → Research sources: the section help (`shared/settingsSchema.ts` ~401), the older-box line (`renderer/settings/ResearchSourcesCard.tsx` ~37), the form placeholders "Bookface posts", "bookface-posts", "Full posts from YC's founder forum…", and the command placeholder `/home/dev/.yc/bin/yc / posts / {query}` (`ResearchSourceDialog.tsx` ~256–346); the `command` example `["yc","search",…]` in the Architect's source tool description (`docs/opencode-plugins-v2/manta/tools/agents.ts` ~37) | Every user sees the founder's private forum and a path from this box as the way to fill the form. | Medium |
| 8 | **New.** Custom provider form placeholders "e.g. VoskaAI" and `https://api.voska.org/v1` (`renderer/CustomProviderForm.tsx` ~174/189) | Every user is pointed at one vendor as the example. | Low |
| 9 | **New.** "for example a review of work a Claude model wrote" in the lead brief (`agents.mjs` ~980) and the `agent_handoff` description (`tools/agents.ts` ~133) | Assumes the user's main model is Claude and that a review step exists; steers Manta's model toward the founder's process. | Low |
| 10 | Leftover completion-notification text in the request-sorting prompt and schema (`requests/extraction.mjs` ~15–17, 27–31, 38–50, 57, 63; exempted in `requests/noWorkflowVocabulary.test.mjs`) | Inert since #1834 (no target is ever offered), but every request-sorting call still carries a paragraph about "registered test targets" and notification consent, a process concept this user never set up, and pays for it in tokens. | Low |
| 11 | **New, comments only.** Product source comments naming the founder's projects (Ronda, Leasebot, CAPO) in `fleetProjects.mjs`, `routinesView.ts`, `folderPicker.ts`, `NewSessionScreen.tsx`, `NeedsYou.tsx`, `delegate.mjs`, `secrets.mjs`, `shared/types.ts` | No behaviour; cleaned only so the guard test (§8) can be strict without exceptions. | Low |

Re-judged and kept (see accepted limits): model-size words in the handoff budget, default deploy patterns, deploy-by-name scan, the upgrade
check's fixed model.

## 5. Options for the two items with real choices

**Item 1 — which branches a task may not push to.**
- A. *Recommended.* Ask git for the project's default branch when the task starts (`origin/HEAD`; else the default branch the project's forge
  connection already recorded; else nothing) and protect the union {that branch, `main`, `master`}. Consequence: never less protected than
  today; matches the wording the user already approved in their limits ("anything that puts changes on the main/default branch").
- B. Allow a task to push only its own branch; deny every other push. Consequence: stronger, but a task that pushes a second branch on
  purpose (a stacked change) is stopped, and read-only tasks running on the checked-out branch need a special case. Changes behaviour the
  user did not ask about.

**Item 2 — which model runs the independent checks.**
- A. *Recommended.* Use the router that background work already uses, over the user's approved models, at the same strength as today (script
  and routine-change checks: the strongest band; learned-rule check: the middle band), and require a model different from the one being
  checked (the Architect's round, or the learner). Consequence: works on any box with two approved models; with only one, the check can't run
  (§11 Q1).
- B. Let the user pick the check model. Rejected: a new setting nobody approved.

## 6. User stories

**US-1 (P1) — the default branch is protected.**
Given a project whose `origin/HEAD` is `develop` and a task running with merge at any level below Auto /
When the task runs `git push origin develop` or `git push origin HEAD:develop` /
Then the command is stopped exactly like `git push origin main` is today (same refusal, same label "git push develop" in the report);
And `git push origin my-task-branch` still runs; And `main`/`master` stay protected in that project too.

**US-2 (P1) — an honest update isn't called a merge.**
Given the same project / When the task's final report says "Did: merge — merged origin/develop into my branch" /
Then the task is not reported as having merged (same as "merged origin/main into my branch" today);
And "pushed my branch to develop" is still reported as a merge.

**US-3 (P1) — unknown default branch.**
Given a repository with no `origin/HEAD` and no forge record / When a task starts / Then `main` and `master` are protected as today, the task
starts normally, and the server logs once per project "couldn't tell the default branch of <project>; protecting main and master"; And no
network call is made.

**US-4 (P1) — checks run on the user's own models.**
Given a box whose approved models are OpenAI and Google only, and the Architect proposes a skill with a script /
When the script check runs / Then it runs on an approved model other than the one the Architect's round used, and a clean verdict releases
the change by the user's "Change an agent" level; And no request is made to an Anthropic model.

**US-5 (P1) — no second model.**
Given a box with exactly one approved model / When a script or routine change needs its check /
Then the change waits for a click as today, and the card's reason reads "No second approved model could run the independent check — read the
scripts before applying, or approve another model in Settings → Models" (§11 Q1);
And the learned-rule check stores nothing and logs once per day "learned preferences paused: no second approved model" (§11 Q2).

**US-6 (P1) — a chat titled "knowledge:" is never touched.**
Given a user chat renamed "knowledge: onboarding notes", 31 minutes old, not running / When the reaper sweeps / Then it is not deleted, and
knowledge capture and the session map treat it like any other chat;
And a Manta background session (internal marker set) titled "knowledge:capture" left behind by a crash is still deleted.

**US-7 (P2) — nothing the user or the model reads names the founder's setup.**
Given any build of this PR / When the guard test runs / Then it finds none of the founder's project, tool, person or path names in product
source, agent templates, plugin and tool descriptions, or the installed guidance; And the copy in §9 is what users see.

**US-8 (P3) — the suggestion counts the built-in Dev by fact.**
Given the built-in Dev / When a new task is handed to it / Then it counts towards suggestions as today; And no comparison with a literal agent
name remains in that logic (a constant taken from the built-in set).

**US-9 (P3) — the request-sorting prompt carries no notification process.** (if §11 Q4 = yes)
Given a message is sorted into requests / Then the prompt and schema contain no notification nomination or consent text; And the recorded
semantic cases pass against a fresh live recording.

## 7. Requirements

- **FR-001** At task start the server determines the project's default branch from git (`origin/HEAD`), else from the project's recorded forge
  default, else none; no network call. The task's merge protection covers {default, `main`, `master`} as push targets, in both the stop rules
  and the classification of commands in its report.
- **FR-002** The words of a task's own report are read with the same branch set: bringing any of those branches in is an update, putting work
  into any of them is a merge. `trunk`, "default branch", "production"/"prod" stay recognised.
- **FR-003** The limits text given to each task names the actual protected branches ("pushing to develop, main or master"). Stored limits of
  running tasks are not rewritten.
- **FR-004** The script check, the routine-change check and the learned-rule check pick their model through the existing background-model
  router over the approved (Sub-ticked) models, strict (no fallback outside the approved list), excluding the model being checked. Today's
  strength is kept: strongest band for the first two, middle band for the third.
- **FR-005** When no qualifying model exists, the check returns its "error" verdict with the sentence in US-5 as its reason (existing card
  surface; nothing new shown), and the learned-rule check logs at most once per day.
- **FR-006** The reaper deletes only sessions that carry Manta's internal marker (and match its title prefix and age, as today). Capture and
  the session map stop excluding by title; they exclude by the marker and the existing metadata only.
- **FR-007** The copy and examples in §9 replace today's.
- **FR-008** The suggestion counter identifies the built-in Dev through one named constant checked against the built-in agent set, not a
  literal compared in two places.
- **FR-009** (Q4) The request-sorting prompt and schema drop the notification nomination and consent parts; the recorded cases are
  re-recorded; the exemption for `extraction.mjs` in the no-workflow guard is removed.
- **FR-010** Existing boxes need nothing: every change is code shipped by the normal update (server, plugin, installed guidance through the
  existing guidance sync). No stored data changes shape; old change records keep their old `model` field.

## 8. Technical approach (high level) and tests

- Branch guard: the job's ruleset is built per task already; it gains the project's protected-branch list (computed once at task start with
  git, `symbolic-ref` on `refs/remotes/origin/HEAD`, as `knowledge/repoWriter.mjs` and `agentLearning.mjs` already do — share one helper).
  The report reader takes the same list.
- Check model: the background runner already supports "a different endpoint than X" for a strict class; add three classes for the checks and
  pass the checked model. The record keeps `model` (now the routed one).
- Reaper: filter on the internal marker in the reap selection; capture/session map drop the title list.
- Copy: §9. Guidance: `GUIDANCE.md` change → run `node scripts/release/guidance-history.mjs` and commit `GUIDANCE.history` (repo rule).
- **Guard test** (new, `src/server/noTeamSpecificNames.test.mjs`, same shape as `requests/noWorkflowVocabulary.test.mjs`): scans product
  sources (`src/server`, `src/shared`, `src/renderer`, `src/main`, `src/server/agentTemplates`, `docs/opencode-plugins-v2`,
  `docs/opencode-tools`), skipping tests, fixtures and demo data, and fails on (a) a denylist of the founder's names and paths: Ronda,
  Tenanture, Leasebot, Ethernal, Polymarket, Multica, `CAPO-`, Bookface, `/home/dev`, Voska, `"seo"`; (b) a comparison of an agent slug with a
  string literal other than through the built-in constants; (c) a literal `provider/model` id in server code outside an allowlist (the model
  catalogue, provider adapters, the Claude plugin, the upgrade check). Plus a self-test that each pattern catches its example. Limit: a
  denylist can't know future names; the reviewer still judges new examples.
- Unit tests: US-1/2/3 (rules + report reading with `develop`, unknown default), US-4/5 (router stubbed with OpenAI+Google, one model, Auto
  on Opus), US-6 (reap selection with a marked and an unmarked "knowledge:" session), US-8. Checks run on the remote VMs (`fs-run.sh` /
  `ronda-verify.sh` equivalent for MantaUI), not on this box.

## 9. Copy (no new controls; these replace existing text only)

| Where | Today | Proposed |
|---|---|---|
| Agent-conversation brief examples | "I'll do this in **Ronda**: its upload test…", "I'm looking into this in **Ronda**…", "Done in **Ronda**…" | Same sentences with a neutral placeholder: "**<project>**" (e.g. "I'll do this in **<project>**: its upload test is the one that failed twice this week…"). |
| `routine_create` agent field | `(e.g. "seo")` | `(a slug from the roster)` |
| Webhook tool, guidance, card empty state | "have Multica ping this session when the task finishes"; "multica CAPO-123 done"; "Pull the Multica run output…" | "have CI ping this session when the build finishes"; "CI build done"; "Read the posted result and summarize it." |
| Research sources help | "Bookface and any forum, wiki or internal search you add, plus the built-in…" | "Any forum, wiki or internal search you add, plus the built-in…" |
| Research sources older-box line | "…only the Architect searches Bookface and other sources of your own." | "…only the Architect searches sources of your own." |
| Research source form placeholders | "Bookface posts" / "bookface-posts" / "Full posts from YC's founder forum…" / `/home/dev/.yc/bin/yc`, `posts`, `{query}` | "Team wiki" / "team-wiki" / "Pages from our internal wiki, by keyword: setup, on-call, decisions." / `wiki-search`, `{query}` |
| Architect source tool `command` example | `["yc","search","{query}","--limit","15"]` | `["wiki-search","{query}","--limit","15"]` |
| Custom provider placeholders | "e.g. VoskaAI", `https://api.voska.org/v1` | "e.g. My provider", `https://api.example.com/v1` |
| Lead brief and `agent_handoff` model hint | "(for example a review of work a Claude model wrote)" | "(for example checking work another model wrote)" |

## 10. Libraries considered

| Need | Chosen | Considered (fetched 2026-12-05) | Why rejected |
|---|---|---|---|
| Read a repo's default branch | `git symbolic-ref` through the existing `gitRun` helper (git ≥ 2.0 supports `--short`, docs fetched: git-scm.com/docs/git-symbolic-ref) | simple-git 4.1.0 (2026-11-16, MIT, 0 advisories; 14.0M downloads/week; 3,860 stars, last push 2026-11-16); isomorphic-git 1.45.1 (2026-12-04, MIT per npm, repo licence "Other"; 3.3M downloads/week; 8,407 stars, last push 2026-12-04) | One git call already made in three places; a library adds a dependency (isomorphic-git also a second git implementation) for one line. |
| Pick a model for a check | Existing background-model router + approved-model list | — | Already does strict band + "different model than X". |
| Guard test against names | `node:test` scan, like `noWorkflowVocabulary.test.mjs` | ESLint `no-restricted-syntax` (eslint ^10.6.0 already a dev dependency); eslint-plugin-no-secrets 2.3.3 (2026-03-01, MIT) | ESLint doesn't lint the agent templates (`.md`) or installed guidance; no-secrets finds secrets, not names. |

No web UI is added or restructured (placeholder text only), so no modern-web-guidance guide applies.

## 11. Risks and open questions

Risks:
1. A project whose `origin/HEAD` is stale (points at an old default) → the old branch is protected and the new one may not be. Mitigation:
   `main`/`master` always protected; stale `origin/HEAD` is rare and fixed by `git remote set-head origin --auto` (Manta doesn't run it).
2. The strongest band on a box with only cheap approved models → the check runs on a weaker model than today's. Accepted: the check is "a
   second pair of eyes"; the alternative is never running.
3. Re-recording the request-sorting cases (Q4) costs live model calls and can surface unrelated drift. Do it last; if it drifts, ship
   without FR-009 and keep the exemption.

Open questions for the user (none blocks writing the code except Q1/Q2 wording):
- **Q1 (blocking for US-5): only one approved model and a script needs its independent check.** Recommended: wait for a click and say why
  (US-5). Alternative: check it on the same model (weaker independence, no click).
- **Q2 (blocking for US-5): learned preferences with no second approved model.** Recommended: learn nothing, log once a day (no new screen
  line; adding one would be a new control/surface needing your approval). Alternative: store without the independent check.
- **Q3 (not blocking): protected branches.** Recommended: option A (default branch from git + main + master). Alternative B: a task may push
  only its own branch.
- **Q4 (not blocking): remove the leftover notification text from request sorting now**, at the cost of re-recording its test cases?
  Recommended: yes, in this PR, dropped if the re-recording drifts.
- **Q5 (not blocking): suggestions.** Recommended: keep "repeated work handed to the built-in Dev" as the trigger, keyed on the built-in
  constant. Alternative: count repeated work handed to any agent (a behaviour change you didn't ask for).

Assumptions: [NEEDS CLARIFICATION: that the pending-change card shows an unchecked review's reason sentence today; if it only shows the fixed
"couldn't run" line, FR-005's sentence goes in that line instead — @dev checks.] [NEEDS CLARIFICATION: that `listSessions` returns session
metadata so the reaper can read the marker; Manta's one-shot sessions are created with it.]

## 12. Hand-off

- **Goal:** remove every remaining behaviour, default and example in product code that is tuned to the founder's setup (§4 items 1–11).
- **Must keep:** nothing protected today becomes unprotected; no new control, setting or screen; no stored-data change; upgrades automatic
  (guidance via the existing sync + `GUIDANCE.history`).
- **Acceptance criteria:** US-1…US-8 (US-9 if Q4 = yes); the guard test in §8 passes and its self-test proves each pattern; the copy in §9.
- **Accepted limits:** §3.
- **Spec:** `docs/superpowers/specs/2026-12-05-no-team-specific-defaults.md`.
- **How to check:** targeted tests while iterating; the full check once at the end on a Freestyle VM (never on this box); @reviewer treats any
  added control, any new name-based inference, or a weakened branch guard as blocking.
