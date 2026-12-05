# No defaults tuned to one user's setup — spec

Status: for @dev and @reviewer; no screen work, so @product-designer is not needed (wording changes only, listed in §9). Draft 2, written from
main at `78a3235c` (after PR #1834). **Decided (2026-12-05, founder):** the answers to draft 1's open questions are recorded in §0 and
folded into the stories below; nothing in this spec waits on the user any more.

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

## 0. Decisions (2026-12-05, founder)

1. **Independent checks never force a click because only one model is usable.** "Let the model figure it out": a check asks the existing
   internal model router for a *strength*, never a model id (the same tier-based routing Auto and the background model runner use), and
   prefers a model other than the one that wrote the change; if no other is available it uses what is available. Learned preferences follow
   the same rule and are never paused.
2. **"Approved models" = the models ticked for agents in Settings → Subagents.** Assume the user has at least one subscription with models of
   several strengths. Every model pick in this spec goes through the router from that set; no fixed model id anywhere.
3. **Protected branches = git's default branch for the project + `main` + `master`** (draft 1's option A).
4. **Remove the leftover completion-notification text from the request-sorting prompt now**; re-record its cases; drop that part from the PR
   only if the re-recording drifts.
5. **All wording changes in §9 agreed as listed.**
6. **No tests that look for hard-coded text.** The name-denylist guard test of draft 1 is removed: no unit test greps for names or strings.
   The implementer checks by hand, before handing over, that the wording in §4 is gone (§8). Behaviour tests for the logic changes stay
   (branch guard, router-based checks, reaping by internal marker, the upgrade check).
7. **The one-time upgrade check's fixed model goes through the router too**: the cheapest available model on whatever subscription the user has.
   Moved from "kept on purpose" into scope (item 12).
8. **"Suggest a dedicated agent" stays built-in-Dev only, keyed on the built-in flag**, not on the name.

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
  is stopped like a push to `main` is today, (b) a script change and a learned preference are checked by a model the router picks from the
  approved models and released the way the user's settings say, even when only one model is usable, (c) no product text or example the user
  or the model sees names the founder's projects, tools, people or paths. (a) and (b) are checked by the behaviour tests in §8, (c) by the
  implementer's manual check in §8; nothing is measured after release (no metric would move on the founder's box).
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
- An independent check that ends up on the same model that wrote the change (only one usable model) → it runs and its verdict counts; the
  record's `model` shows which model ran, the card says nothing extra → decided (§0.1): a check on the same model beats a forced click; no new
  text or control was approved.
- No approved model is usable at all (none ticked, or every one out of quota) → a check returns "couldn't run" and a script change waits for a
  click, as today; a learned preference is not stored that time and is tried again with the next finished task → there is nothing to run it on;
  this is not "paused", it is "no model".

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
| 11 | **New, comments only.** Product source comments naming the founder's projects (Ronda, Leasebot, CAPO) in `fleetProjects.mjs`, `routinesView.ts`, `folderPicker.ts`, `NewSessionScreen.tsx`, `NeedsYou.tsx`, `delegate.mjs`, `secrets.mjs`, `shared/types.ts` | No behaviour; cleaned so the next agent reading the code doesn't copy them as examples. | Low |
| 12 | **Moved into scope (§0.7).** The V1→V2 upgrade's verify step (`opencodeUpgradeCalls.mjs` `tinyTurn` ~73, called from `upgradeV2.mjs` ~503 only when a Claude login exists) creates its test session on the fixed `anthropic/claude-haiku-4-5` | A box with no Anthropic login never runs the test turn; a box whose Anthropic plan lacks that model fails it with a misleading warning. | Low |

Re-judged and kept (see accepted limits): model-size words in the handoff budget, default deploy patterns, deploy-by-name scan.

## 5. Options for the two items with real choices (decided)

**Item 1 — which branches a task may not push to.** *Decided: A.*
- A. Ask git for the project's default branch when the task starts (`origin/HEAD`; else the default branch the project's forge
  connection already recorded; else nothing) and protect the union {that branch, `main`, `master`}. Consequence: never less protected than
  today; matches the wording the user already approved in their limits ("anything that puts changes on the main/default branch").
- B. Allow a task to push only its own branch; deny every other push. Consequence: stronger, but a task that pushes a second branch on
  purpose (a stacked change) is stopped, and read-only tasks running on the checked-out branch need a special case. Changes behaviour the
  user did not ask about.

**Item 2 — which model runs the independent checks.** *Decided: A, with the "prefer, don't require" rule of §0.1.*
- A. Use the router that background work already uses, over the approved models, at the same strength as today (script and routine-change
  checks: the strongest band; learned-rule check: the middle band), preferring a model different from the one being checked (the
  Architect's round, or the learner) and falling back to the same model when no other is usable. Consequence: works on any box with at least
  one usable approved model; independence is best effort.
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
Given a box whose approved models (ticked in Settings → Subagents) are OpenAI and Google models of several strengths, and the Architect
proposes a skill with a script /
When the script check runs / Then the router picks an approved model of the requested strength other than the one the Architect's round used,
and a clean verdict releases the change by the user's "Change an agent" level;
And no request is made to an Anthropic model; And no model id appears in the check's code path (the class names a strength).

**US-5 (P1) — only one usable model.**
Given a box where exactly one approved model is usable, and it is the one the Architect's round ran on / When a script or routine change needs
its check / Then the check runs on that model and its verdict is applied exactly as any other verdict (clean → released by the user's level,
flagged → waits for the click); And the change does not wait for a click only because no second model exists.
Given the same box / When a finished task produces a candidate learned preference / Then the learned-rule check runs on that model and a
"clean" rule is stored as today; And nothing is paused or logged as paused.
Given a box where no approved model is usable / When a check is needed / Then it returns "couldn't run" as today (script change waits for a
click; learned preference not stored this time).

**US-6 (P1) — a chat titled "knowledge:" is never touched.**
Given a user chat renamed "knowledge: onboarding notes", 31 minutes old, not running / When the reaper sweeps / Then it is not deleted, and
knowledge capture and the session map treat it like any other chat;
And a Manta background session (internal marker set) titled "knowledge:capture" left behind by a crash is still deleted.

**US-7 (P2) — nothing the user or the model reads names the founder's setup.**
Given the PR before hand-over / When the implementer searches product source, agent templates, plugin and tool descriptions and the installed
guidance by hand for the names and paths in §4 (Ronda, Multica, CAPO, Bookface/YC, `/home/dev`, Voska, `"seo"`, "a Claude model wrote") / Then
none is left outside tests, fixtures and demo data, and the copy in §9 is what users see; And the PR description says the check was done.
This is a manual check, not a test (§0.6).

**US-8 (P3) — the suggestion counts the built-in Dev by fact.**
Given the built-in Dev / When a new task is handed to it / Then it counts towards suggestions as today; And the logic decides by the agent's
built-in flag (the built-in Dev), not by comparing its slug with a literal name.

**US-9 (P3) — the request-sorting prompt carries no notification process.**
Given a message is sorted into requests / Then the prompt and schema contain no notification nomination or consent text; And the recorded
semantic cases pass against a fresh live recording (if they drift, this story is dropped from the PR, §11 risk 3).

**US-10 (P3) — the upgrade's test turn uses the user's own cheapest model.**
Given a box being upgraded from V1 whose approved models are OpenAI only / When the verify step runs / Then the test turn runs on the cheapest
usable approved model the router picks, and a reply passes the step as today; And no fixed model id is used.
Given a box with no usable approved model / When the verify step runs / Then the test turn is skipped, as it is today on a box with no Claude
login, and the upgrade goes on.

## 7. Requirements

- **FR-001** At task start the server determines the project's default branch from git (`origin/HEAD`), else from the project's recorded forge
  default, else none; no network call. The task's merge protection covers {default, `main`, `master`} as push targets, in both the stop rules
  and the classification of commands in its report.
- **FR-002** The words of a task's own report are read with the same branch set: bringing any of those branches in is an update, putting work
  into any of them is a merge. `trunk`, "default branch", "production"/"prod" stay recognised.
- **FR-003** The limits text given to each task names the actual protected branches ("pushing to develop, main or master"). Stored limits of
  running tasks are not rewritten.
- **FR-004** The script check, the routine-change check and the learned-rule check pick their model through the existing background-model
  router over the approved models (ticked in Settings → Subagents), never outside that list. Each check names a strength, not a model:
  strongest band for the first two, middle band for the third (today's strengths). The router is first asked with the model being checked
  excluded; if it finds none, it is asked again without the exclusion; within the approved list the router's normal band widening applies.
- **FR-005** Only when the router finds no usable approved model at all does a check return its existing "error" verdict (existing card
  surface and wording; nothing new shown). There is no "paused" state for learned preferences.
- **FR-006** The reaper deletes only sessions that carry Manta's internal marker (and match its title prefix and age, as today). Capture and
  the session map stop excluding by title; they exclude by the marker and the existing metadata only.
- **FR-007** The copy and examples in §9 replace today's.
- **FR-008** The suggestion counter identifies the built-in Dev by the agent's built-in flag, not by a literal slug compared in two places.
- **FR-009** The request-sorting prompt and schema drop the notification nomination and consent parts; the recorded cases are re-recorded;
  the exemption for `extraction.mjs` in the existing no-workflow guard is removed. If the re-recording drifts, FR-009 is dropped from the PR
  and the exemption stays.
- **FR-011** The upgrade's verify step asks the router for the cheapest usable approved model (fast band, cheapest ordering — the way the
  project-actions scan already asks) and runs its test turn on it; with none it skips the test turn. The "has a Claude login" gate is replaced
  by "the router found a model". No fixed model id remains in the upgrade path.
- **FR-012** No code path touched by this spec names a model id; every pick is a strength passed to the router.
- **FR-010** Existing boxes need nothing: every change is code shipped by the normal update (server, plugin, installed guidance through the
  existing guidance sync). No stored data changes shape; old change records keep their old `model` field.

## 8. Technical approach (high level) and tests

- Branch guard: the job's ruleset is built per task already; it gains the project's protected-branch list (computed once at task start with
  git, `symbolic-ref` on `refs/remotes/origin/HEAD`, as `knowledge/repoWriter.mjs` and `agentLearning.mjs` already do — share one helper).
  The report reader takes the same list.
- Check model: the background runner already resolves a class's strength through the router over the Sub-ticked models and already takes a
  list of endpoints to exclude; add three classes for the checks (not strict about the exclusion: retry without it), pass the checked model
  as the exclusion. The record keeps `model` (now the routed one).
- Upgrade check: resolve a cheapest-ordered fast-band class (like `knowledge-actions`) before creating the test session; pass its model.
- Reaper: filter on the internal marker in the reap selection; capture/session map drop the title list.
- Copy: §9. Guidance: `GUIDANCE.md` change → run `node scripts/release/guidance-history.mjs` and commit `GUIDANCE.history` (repo rule).
- **No test that searches for text** (§0.6): no denylist, vocabulary or "no literal model id" test is added. The wording removal (US-7) is a
  manual check by the implementer before hand-over, stated in the PR description; the reviewer judges new examples as usual.
- Behaviour tests: US-1/2/3 (rules + report reading with `develop`, unknown default), US-4/5 (router stubbed: OpenAI+Google of several
  strengths; one usable model that is the writer's; none usable), US-6 (reap selection with a marked and an unmarked "knowledge:" session),
  US-8 (built-in flag), US-10 (upgrade verify step with a routed model, with none). Checks run on the remote VMs (`fs-run.sh` equivalent for
  MantaUI), not on this box.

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

No web UI is added or restructured (placeholder text only), so no modern-web-guidance guide applies.

## 11. Risks and open questions

Risks:
1. A project whose `origin/HEAD` is stale (points at an old default) → the old branch is protected and the new one may not be. Mitigation:
   `main`/`master` always protected; stale `origin/HEAD` is rare and fixed by `git remote set-head origin --auto` (Manta doesn't run it).
2. The strongest band on a box with only cheap approved models, or the same model as the writer → the check is weaker or less independent than
   today. Accepted (§0.1): the check is "a second pair of eyes"; the alternative was a forced click.
3. Re-recording the request-sorting cases costs live model calls and can surface unrelated drift. Do it last; if it drifts, ship without
   FR-009 and keep the exemption (§0.4).
4. The upgrade's verify step runs right after V2 first starts; if the router can't read the approved models yet, the test turn is skipped
   (FR-011), so the step proves less than today on such a box. Accepted: skipping is today's behaviour without a Claude login.

Open questions: none (all answered 2026-12-05, §0).

Assumptions: [NEEDS CLARIFICATION: that `listSessions` returns session metadata so the reaper can read the marker; Manta's one-shot sessions
are created with it — @dev checks.] [NEEDS CLARIFICATION: that the router's approved-model list is readable during the upgrade's verify step
— @dev checks; if not, US-10's skip path applies.]

## 12. Hand-off

- **Goal:** remove every remaining behaviour, default and example in product code that is tuned to the founder's setup (§4 items 1–12).
- **Must keep:** nothing protected today becomes unprotected; no new control, setting or screen; no stored-data change; upgrades automatic
  (guidance via the existing sync + `GUIDANCE.history`).
- **Acceptance criteria:** US-1…US-10 (US-9 dropped only if the re-recording drifts); the manual wording check of US-7 done and stated in
  the PR; the copy in §9; no fixed model id in any path this spec touches.
- **Accepted limits:** §3.
- **Spec:** `docs/superpowers/specs/2026-12-05-no-team-specific-defaults.md`.
- **How to check:** targeted tests while iterating; the full check once at the end on a Freestyle VM (never on this box); @reviewer treats any
  added control, any new name-based inference, a fixed model id, a check that forces a click only because one model is usable, or a weakened
  branch guard as blocking.
