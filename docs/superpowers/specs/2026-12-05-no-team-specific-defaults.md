# No defaults tuned to one user's setup — spec

Status: for @dev and @reviewer; no screen work, so @product-designer is not needed (wording changes only, listed in §9). **Draft 3**, written
from main at `5eabb922`. Draft 2 (`b9a2a3fb`) is being built in PR #1836; draft 3 changes what that PR must do (§12 "Effect on PR #1836").
The founder approves this draft before anything in it is built.

**Decided (2026-12-05, founder):** §0. Draft 3 adds decisions 9–14 and replaces decision 3. Open questions that remain are in §11; the stories
below are written for the recommended answer of each.

Builds on:
- `docs/superpowers/specs/2026-12-05-request-tracking-without-workflow.md` (same principle, applied to request tracking).
- The repo `AGENTS.md` rules "NEVER ADD A CONTROL OR WORKFLOW STEP THE USER DIDN'T APPROVE" and "REQUEST TRACKING RECORDS FACTS, NEVER A
  WORKFLOW".
- The audits behind drafts 1–2, re-checked on `5eabb922`, plus the code read for draft 3 (§4 items 13–16).

The user's words (2026-12-05):
- "when a user set up manta, the only thing that are hardcoded are the architect, dev and manta agents. the rest is his to setup. when talking
  with manta hsi model will decide how to setup the workflow"
- "I don't want a default setup to be overgitting the current setup"
- On the audit list: "yeah those need to be fixed, see if there are more, follow the same workflow"
- "Yeah that's what I want no assumptions at all about any kind of user setup." (asked: should Manta make no assumptions about git branches at all)
- "It should cover deploy detection, merge detection is ok for now, can we do model size guessing using models.dev ? I think we use that list
  somewhere already"
- "6 is ok" (the autonomy settings "merge" and "deploy" keep relying on detection)

## 0. Decisions (2026-12-05, founder)

1. **Independent checks never force a click because only one model is usable.** A check asks the existing internal model router for a
   *strength*, never a model id, and prefers a model other than the one that wrote the change; if no other is available it uses what is
   available. Learned preferences follow the same rule and are never paused.
2. **"Approved models" = the models ticked for agents in Settings → Subagents.** Every model pick in this spec goes through the router from
   that set; no fixed model id anywhere.
3. **No branch-name logic at all** (replaces draft 2's "protected branches = default + main + master"). Manta does not know, guess or look up
   a project's default branch, and no code path compares a branch name with `main`, `master`, `trunk`, `production`, `prod` or any other
   name: not the new default-branch guard of draft 2 (withdrawn), not the existing push-to-`main`/`master` stop rules, not the branch-name
   reading of a task's own report. No reading of `origin/HEAD` and no recorded-forge lookup for this purpose.
4. **Remove the leftover completion-notification text from the request-sorting prompt now**; re-record its cases; drop that part from the PR
   only if the re-recording drifts.
5. **All wording changes in §9 agreed as listed in draft 2.** The rows marked "new in draft 3" follow from decisions 3 and 9 and are part of
   what the founder approves with this draft.
6. **No tests that look for hard-coded text.** No unit test greps for names or strings. The implementer checks by hand, before handing over,
   that the wording in §4 is gone (§8). Behaviour tests for the logic changes stay.
7. **The one-time upgrade check's fixed model goes through the router too**: the cheapest available model on whatever subscription the user has.
8. **"Suggest a dedicated agent" stays built-in-Dev only, keyed on the built-in flag**, not on the name.
9. **Merge detection: the explicit forge merge commands only, "ok for now".** A task is kept from merging by the user's autonomy setting, given
   to it as an instruction (as today), plus the two existing stop rules for `gh pr merge` and `glab mr merge`. Nothing else about merging is
   detected by Manta.
10. **Deploy detection covers this spec**: no default that matches one box's habits. How a deploy is recognised: §5 item 2 (recommended
    option, confirm in §11 OQ-1).
11. **Model size from the models.dev catalogue the box already caches**, not from words in the model's name.
12. **The autonomy settings "merge" and "deploy" keep relying on detection** ("6 is ok"): their levels stay, and what they can technically stop
    shrinks to what §5 describes. No setting, control or wording on the Settings screen beyond §9 changes.
13. **Kept from draft 2:** router-based checks preferring a model other than the one that wrote the change (the job records it), same-model
    fallback; leftover notification text removed; all wording changes; marker-only reaper; built-in Dev flag; upgrade check via router.
14. **Out of scope, own spec later:** the assumption that every project is a git repository (agents work in git worktrees, a code version is a
    commit, Fleet's "is this branch in the project yet" verdict, the knowledge writer's and the learner's reading of `origin/HEAD`).

## 1. Problem

**Story.** A new user installs Manta. Their projects keep finished work on `develop`, release by pushing to a `release` branch that CI deploys
with `kamal deploy`, they sign in to OpenAI and Google but not Anthropic, and they never heard of Ronda, Multica or Bookface. Today:
- Manta's "never merge" rules for a task know only `main` and `master`; the task's own report is read for `main`/`master`/`trunk`/`prod`. Draft 2
  answered this by guessing the default branch; the founder's answer is that Manta should not reason about branch names at all.
- The deploy rules a task gets are this box's habits: `./scripts/deploy.sh`, `bash …deploy.sh`, `fly deploy`, release tags shaped `server-v12`,
  and any script whose name contains deploy/release/publish/ship/rollout/promote. The user's real `kamal deploy` can never be recorded for the
  project, because the per-project scan only accepts commands that start with one of 49 tool names Manta knows.
- When opencode doesn't report a model's context window, the automatic handoff budget guesses "frontier" or "small" from words in the model's
  name (opus, sonnet, gpt-5, mini, flash…), although the box already caches the models.dev catalogue that lists the real window.
- Every agent change the Architect makes with a script waits for a click with "the independent script check couldn't run", and no learned
  preference is ever saved, because both checks are wired to two Anthropic models this user doesn't have.
- The model is shown "I'll do this in **Ronda**", an agent called "seo" and "multica CAPO-123 done" as examples; Settings → Research sources
  shows `/home/dev/.yc/bin/yc` and Bookface; a chat they name "knowledge: …" is deleted after 30 minutes.

What they do today: nothing they can do. Most of it is invisible until something goes wrong, the rest reads as someone else's product.

**Who has it.** Every user except the founder; the founder too for any project that doesn't look like this repository.

**How we'll know it worked.**
- Outcome, on a box with no Anthropic login and no agent but the three built-ins: (a) no code path reads a branch name, and a task's limits
  and report reading say the same thing whatever the project's branches are called; (b) the deploy commands a task is stopped from running
  are exactly the ones the project's own files declare (plus none built in), including a command Manta has never heard of; (c) an automatic
  handoff budget comes from the opencode-reported window, else the catalogue, else there is none; (d) a script change and a learned
  preference are checked by a model the router picks from the approved models, even when only one is usable; (e) no product text or example
  names the founder's projects, tools, people or paths. (a)–(d) are checked by the behaviour tests in §8, (e) by the implementer's manual
  check; nothing is measured after release (no metric would move on the founder's box).
- Failure signal to watch on the founder's box after release: Architect script reviews ending "couldn't run" (`verdict === "error"` across
  the change store in `~/.manta/agents`, 7 days before vs 7 days after the update; any rise above 2 records/week → @dev looks at the routing).
- Guardrails: no new control, setting or screen; no stored data changes shape. **This spec does reduce what is technically blocked** — listed
  in §3 "No longer technically blocked" — by the founder's decision 3 and 9–10.

## 2. Appetite

**Judgement call:** one PR, about **3 engineering days** (draft 2's estimate; draft 3 removes the default-branch guard and adds three small
changes of similar size: deploy defaults, the scan's tool list, the catalogue lookup).

That rules out:
- any new control, setting, screen or "set up your team" step;
- asking the git host for anything (branch protection, default branch, deploy environments);
- a new model-picking mechanism (the router and approved-model list exist) or a new catalogue (models.dev is already cached);
- making the per-project scan run when shared knowledge is off (§11 OQ-2), and widening which files the scan reads (§11 OQ-3);
- anything in decision 14 (git-repository assumption).

## 3. Scope

**In:** items 1–16 of §4 (item 16 only if the founder agrees, §11 OQ-4).

**Out (no-gos), each with a reason:**
- The three built-in agents' own names, opencode's own agents, `mantaui.com`, the app ids, the default skill registry and the CHANGELOG link:
  the product's own, not one user's setup.
- The model catalogue text (`modelGuide`), provider usage adapters, the `manta-claude-max` plugin and the model-name checker for agent files:
  they describe providers in general.
- Release, CI and Codemagic scripts: they build the product; users never run them.
- The stop rules for the other kinds (publish: `gh gist create`, `gh repo create`; send outside: `gh issue comment`…; delete data: `dropdb`,
  `DROP TABLE`…): not raised by the founder; each names what a command does wherever it runs. Whether decision 10's rule should reach them is
  §11 OQ-5.
- Everything in decision 14.

**No longer technically blocked after this spec** (each still governed by the user's level, given to the task as an instruction, and still
reported when the task lists it in its "Actions from your list"):
- A task's `git push origin main`, `git push origin master`, `git push origin HEAD:main` / `HEAD:master` — unless the project's page lists that
  push as a deploy (the scan adds "git push origin <branch>" when CI deploys on a push to that branch).
- `./scripts/deploy.sh…`, `bash …deploy.sh…`, `sh …deploy.sh…`, `fly deploy`, `flyctl deploy`, and pushes of tags shaped `…-v…` / `v…` —
  unless the project's page lists them.
- With the recommended answer to OQ-1, also `vercel --prod`, `wrangler deploy`, `wrangler pages deploy`, `npm publish`, `gh release create`,
  `git push --tags` and `git push … refs/tags/…` — unless the project's page lists them.
- On a box with shared knowledge off the scan never runs, so no project command is blocked at all; today such a box still blocks the
  name-matched scripts. Only the merge stop rules (`gh pr merge`, `glab mr merge`) remain there.

**Accepted limits (case → what happens → why acceptable):**
- A task writes "Did: merge — merged origin/develop into my branch" → it is reported as a merge (the report is taken at its word) → the limits
  text tells a task that bringing another branch in is not a merge and not to list it; a false "merge" line is visible and harmless; the
  alternative is reading branch names, which decision 3 rules out.
- A project whose deploy isn't described anywhere the scan reads (no CI file, script or README mentioning it) → no deploy command is blocked
  in that project → decision 10: Manta only knows what the project declares; the instruction and the report still apply.
- A deploy triggered by pushing a tag → blocked only if the scan listed that exact push (the scan's command form has no wildcards) → tag
  names are the project's own choice; the instruction still applies.
- A model the catalogue doesn't list, or lists ambiguously, and whose window opencode doesn't report → no automatic handoff budget, so no
  automatic handoff for that conversation; manual handoff (`/handoff`, the button) works → no name guess (decision 11); opencode reports the
  window for nearly every model it serves.
- The catalogue has never been fetched on this box (first start offline) → same as "not listed" until the first fetch succeeds → the cache
  survives restarts after that.
- An independent check that ends up on the same model that wrote the change (only one usable model) → it runs and its verdict counts → §0.1.
- No approved model is usable at all → a check returns "couldn't run" and a script change waits for a click, as today; a learned preference is
  not stored that time → there is nothing to run it on.

## 4. What the audit found

Severity: **High** = a different user loses data or a protection, or a feature silently stops working for them. **Medium** = every user sees
or is steered by the founder's things. **Low** = narrow or cosmetic. "New" = not in draft 2.

| # | Where (today) | What goes wrong for a different user | Severity |
|---|---|---|---|
| 1 | **Changed in draft 3.** Branch names in the "never merge" logic: push stop rules for `main`/`master` (`autonomy.mjs` merge patterns ~187–194); the report reader's branch-name pattern `main\|master\|trunk\|default branch\|production\|prod` (~617–634); the limits wording (~568–569) and the merge definition, label and title (`shared/autonomyShared.mjs` ~42, ~57, ~75); the hard-coded `main`/`master` fallbacks in `knowledge/repoWriter.mjs` ~150 and `agentLearning.mjs` ~391 | Manta reasons about branches by this repository's names: a `develop` project gets rules and report reading that don't describe it. Decision 3: remove the names, don't replace them with a guess. | High |
| 2 | Independent checks (`agentScriptReview.mjs` ~15–28, ~176–179; used in `agents.mjs` ~5003–5015 and `index.mjs` ~2780) | Always `anthropic/claude-opus-5-5` / `-sonnet-5-5`. Without an Anthropic login every script or routine change waits for a click and no learned preference is saved. | High |
| 3 | Dedicated-agent suggestion compares the slug with `"dev"` (`agents.mjs` ~2809, ~5501) | Always the built-in Dev today; the flaw is the literal name in the logic. | Low |
| 4 | "Ronda" in every agent conversation's brief (`agents.mjs` ~1100–1103); `(e.g. "seo")` in `routine_create`/`routine_update` | The model copies examples. | Medium |
| 5 | Title-prefix rule for Manta's background sessions: the reaper deletes any session titled `knowledge:…` older than 30 min; capture and the session map skip such titles | A user chat titled "knowledge: …" is deleted, and never captured before that. | High (unrecoverable; unlikely) |
| 6 | Multica in the webhook tool (V1 and V2), the installed guidance and the webhooks card's empty state | Every user's model and card read "have Multica ping…", "multica CAPO-123 done". | Medium |
| 7 | Bookface / YC and `/home/dev/.yc/bin/yc` in Settings → Research sources and the Architect's source tool example | Every user sees the founder's private forum and a path from this box. | Medium |
| 8 | Custom provider placeholders "e.g. VoskaAI", `https://api.voska.org/v1` | One vendor as the example. | Low |
| 9 | "a review of work a Claude model wrote" in the lead brief and the `agent_handoff` description | Assumes Claude and a review step. | Low |
| 10 | Leftover completion-notification text in the request-sorting prompt and schema (`requests/extraction.mjs`) | Inert, paid for in tokens on every sorting call. | Low |
| 11 | Source comments naming Ronda, Leasebot, CAPO | No behaviour; cleaned so the next agent doesn't copy them. | Low |
| 12 | The upgrade's verify step uses the fixed `anthropic/claude-haiku-4-5` (`opencodeUpgradeCalls.mjs` ~73, `upgradeV2.mjs` ~503) | No test turn without Anthropic; a misleading warning where the plan lacks that model. | Low |
| 13 | **New (draft 2 kept it).** Default deploy stop rules (`autonomy.mjs` `KIND_PATTERNS.deploy` ~201–221): `./scripts/deploy.sh*`, `bash *deploy.sh*`, `sh *deploy.sh*`, `fly deploy*`, `flyctl deploy*`, release-tag shapes `* *-v*` / `* v*`, plus public-tool ones (`vercel --prod`, `wrangler (pages) deploy`, `npm publish`, `gh release create`, `git push --tags`, `refs/tags/*`); and the name-only scan (`projectActions.mjs` `NAME_RE` ~461, `nameBasedEntries`, used at ~717 and ~906) | Every task in every project is stopped on this box's commands and naming habits, and told that's what a deploy is; a project's real deploy is only known if the scan finds it. | Medium |
| 14 | **New.** The per-project scan accepts a command only if it starts with a script path or one of 49 known tool names (`projectActions.mjs` `KNOWN_TOOLS` ~20, checked in `validateEntry` ~63) | A deploy with any other tool (`kamal`, `dokku`, `cap`, `ansible-playbook`…) is dropped even when the project's files name it, so it can never be blocked. | Medium |
| 15 | **New (draft 2 kept it).** Handoff budget guesses model size from name words when opencode reports no window (`handoff/policy.mjs` `FRONTIER_RE` / `SMALL_RE` ~61–62, `modelClass`, `handoffBudget`) | A model whose name has none of the words gets no budget; a model whose name happens to contain "mini" or "sol" gets the wrong one. The real window is in the cached catalogue. | Low |
| 16 | **New.** Shipped research library entries framed for the founder's market (`researchLibrarySeed.json`): "B2B cold email consent law in Germany, Austria and Switzerland…", "SEO and GEO … for a B2B website…", "B2B cold outbound and prospecting run by AI agents…", "B2B go-to-market strategy craft…" | Library entries are data the model finds only when it searches that topic, so they don't steer a setup; but these four presume one business (B2B, German-speaking market). Recommendation in §11 OQ-4. | Low |

## 5. Options (decided unless marked)

**Item 1 — branch names.** *Decided (decision 3): A.*
- A. No branch names anywhere: remove the `main`/`master` push rules, the report reader's branch pattern and the literal fallbacks; tasks
  are told by their limits what a merge is; `gh pr merge` / `glab mr merge` stay stopped. Consequence: §3 "No longer technically blocked".
- B. Guess the default branch from `origin/HEAD` (draft 2). Withdrawn by the founder.

**Item 2 — how a deploy is recognised.** *Recommended: A (confirm, §11 OQ-1).*
- A. **Only from what the project declares**, through what already exists: the per-project "Actions in this project" scan (the model reads the
  project's own CI workflows, package scripts, make/just targets, hosting config, scripts folders and README/AGENTS; every command it lists
  must be found in the file it cites; the user can edit the page) turns those commands into stop rules; the task's limits give it the user's
  deploy level and a definition of deploy in general words (§9), and its own report says what it did. Built-in deploy defaults: none. The
  scan's tool-name list goes (item 14); the command form (≤ 8 plain words, no `..`, no shell characters) and the "found in the cited file"
  check stay. Consequence: one rule — Manta recognises a deploy from the project or from the model's own judgement, never from a list of its
  own; a project's unusual tool can be blocked; a box with knowledge off blocks no deploy command.
- B. A, but keep the public-tool defaults (`vercel --prod`, `wrangler deploy`, `npm publish`, `gh release create`, tag pushes) and remove only
  this box's habits. Consequence: more blocked by default; still a list Manta chose for the user.
- C. Keep the name-only scan (deploy/release/publish/… in a script name) as a fallback when the model scan can't run. Rejected by the founder's
  request (it is one of the named defaults).

**Item 15 — model size.** *Decided (decision 11): A.*
- A. Window from opencode when it reports one (as today); else the catalogue entry's context limit when the model's id matches exactly one
  catalogue entry (the existing matcher); else no budget. The frontier/small ceilings and name patterns go. The budget stays 60% of the
  window.
- B. Use the catalogue's price to sort models into bands. Not needed: the budget is a token count, and the catalogue holds the window itself.

**Item 2 of draft 2 — which model runs the independent checks.** *Decided: router over the approved models, prefer another model (§0.1).*

## 6. User stories

**US-1 (P1) — merging: no branch names, forge merges still stopped.**
Given a task with merge at any level below Auto, in a project whose branches are `main`, `develop` or `trunk` (three test cases) /
When the task runs `gh pr merge 12` / Then it is stopped as today (label "gh pr merge"); `glab mr merge 3` likewise.
When the task runs `git push origin main` (or `develop`, `master`, `HEAD:main`) and the project's page doesn't list it / Then Manta does not
stop it; And the task's rules contain no rule that names a branch; And the three projects get identical rules and identical limits text.

**US-2 (P1) — a task's report is read the same whatever the branches are called.**
Given a task's final report / When it contains "Did: merge — merged PR #12" / Then the task is reported as having merged.
When the line names `main`, `develop`, `trunk` or `prod` in place of one another / Then the result is the same for each;
And a report with no merge line reports no merge.

**US-3 (P1) — a deploy the project declares is stopped, whatever the tool.**
Given a project whose CI workflow runs `kamal deploy` on a push to `release`, the scan has run, and deploy is at Ask /
When the task runs `kamal deploy` / Then it is stopped with the page's label; When it runs `git push origin release` / Then it is stopped too;
And the project's "Actions in this project" page lists both, citing the workflow file.

**US-4 (P1) — nothing is a deploy because of Manta's own list.**
Given a project with a file `scripts/deploy.sh` that no CI file, script or README describes, and a page that doesn't list it, deploy at Ask /
When the task runs `./scripts/deploy.sh` or `fly deploy` / Then Manta's rules don't stop it; And the task's limits still say deploying needs
the go-ahead; And if the task reports "Did: deploy — …", that is shown as exceeded, as today.
Given a box with shared knowledge off / When a task starts / Then its rules hold no deploy command and the task starts normally.

**US-5 (P2) — a command whose tool Manta doesn't know can be recorded.**
Given the scan model lists `{kind: deploy, command: "kamal deploy", file: "config/deploy.yml"}` and that file contains `kamal deploy` /
Then the entry is kept; Given a listed command that isn't in the cited file / Then it is dropped as today;
And a command with shell characters, more than 8 words or `..` is dropped as today.

**US-6 (P2) — handoff budget from the catalogue.**
Given a conversation on a model whose window opencode doesn't report and whose id matches exactly one catalogue entry with a 400,000-token
context / Then its automatic handoff budget is 240,000.
Given a model the catalogue doesn't list, or matches ambiguously / Then there is no automatic budget; manual handoff still works;
And a model id containing "mini", "opus" or "flash" that the catalogue doesn't list gets no budget either (no name guess).
Given opencode reports the window / Then the catalogue isn't consulted (as today: 60% of that window).

**US-7 (P1) — checks run on the user's own models.** (draft 2 US-4, unchanged)
Given approved models from OpenAI and Google of several strengths, and the Architect proposes a skill with a script / When the script check
runs / Then the router picks an approved model of the requested strength other than the one the Architect's round used, and a clean verdict
releases the change by the user's "Change an agent" level; And no request goes to an Anthropic model; And the check names a strength, not a
model id.

**US-8 (P1) — only one usable model.** (draft 2 US-5, unchanged)
Given exactly one usable approved model, the one the Architect's round ran on / When a script or routine change needs its check / Then the
check runs on it and its verdict applies as any other; And nothing waits for a click only because no second model exists.
Given the same box / When a finished task yields a candidate learned preference / Then the learned-rule check runs on that model and a clean
rule is stored; And nothing is paused or logged as paused.
Given no usable approved model / Then a check returns "couldn't run" as today.

**US-9 (P1) — a chat titled "knowledge:" is never touched.** (draft 2 US-6, unchanged)
Given a user chat renamed "knowledge: onboarding notes", 31 minutes old, not running / When the reaper sweeps / Then it is not deleted, and
capture and the session map treat it like any other chat; And a Manta background session (internal marker set) titled "knowledge:capture"
left behind by a crash is still deleted.

**US-10 (P2) — nothing the user or the model reads names the founder's setup.** (draft 2 US-7, plus the branch and deploy wording)
Given the PR before hand-over / When the implementer searches product source, agent templates, plugin and tool descriptions and the installed
guidance by hand for Ronda, Multica, CAPO, Bookface/YC, `/home/dev`, Voska, `"seo"`, "a Claude model wrote", `main or master`,
`./scripts/deploy` / Then none is left outside tests, fixtures and demo data, the copy in §9 is what users see, and the PR description says
the check was done. A manual check, not a test (§0.6).

**US-11 (P3) — the suggestion counts the built-in Dev by fact.** (draft 2 US-8, unchanged)

**US-12 (P3) — the request-sorting prompt carries no notification process.** (draft 2 US-9, unchanged; dropped if the re-recording drifts)

**US-13 (P3) — the upgrade's test turn uses the user's own cheapest model.** (draft 2 US-10, unchanged)

**US-14 (P3, only if OQ-4 is accepted) — the shipped research has no entry framed for one market.**
Given a box after the update / When the Architect searches the library for cold email, SEO or go-to-market / Then the four entries of §4
item 16 are not returned, the other shipped entries are; And an entry the box saved itself under one of those topics is kept.

## 7. Requirements

- **FR-001** No code path compares a branch name with a fixed name. Removed: the `main`/`master` push stop rules for tasks, the report
  reader's branch-name pattern, and the `main`/`master` fallbacks in the knowledge repository writer (no `origin/HEAD` → its existing
  "Couldn't tell the repository's default branch" refusal) and in the learner's commit reader (no `origin/HEAD` → it reads no user commits
  for that task, rather than reading commits merged in from elsewhere). Reading `origin/HEAD` where it is read today stays (decision 14).
- **FR-002** A task's merge stop rules are exactly `gh pr merge` and `glab mr merge` (plus whatever the project's page adds as other kinds).
- **FR-003** A task's own report is taken at its word: a "Did/Blocked: merge" line counts as a merge. The "it was only an update" exception
  goes with the branch pattern; the limits text (§9) tells the task not to list updates.
- **FR-004** No built-in deploy stop rules (with OQ-1's recommended answer; with option B, only the public-tool ones listed in §5 remain).
  The name-only scan of scripts and targets is removed; the project's page is built from the model scan and the user's edits only.
- **FR-005** The scan keeps a listed command when it has the allowed form and is found in the file it cites; the known-tool list is not a
  condition any more.
- **FR-006** The handoff budget: opencode's reported window, else the context limit of the single catalogue entry the model's id matches,
  else none. No word in a model id changes the budget.
- **FR-007–FR-012** (draft 2 FR-004–FR-009, FR-011, FR-012, unchanged): checks pick their model through the router over the approved models,
  strongest band for the script and routine-change checks, middle band for the learned-rule check, first excluding the model being checked,
  then without the exclusion; "error" only when no usable approved model; reaper by internal marker only, capture and session map without
  the title list; copy of §9; built-in Dev by its flag; notification text removed from request sorting (or dropped with the exemption kept);
  upgrade verify step on the router's cheapest usable approved model, skipped with none; no model id in any touched path.
- **FR-013** (only if OQ-4 accepted) The four seed entries of §4 item 16 are removed from the shipped file. No migration: shipped entries are
  merged in at read time, and a box's own entries of the same topic are untouched.
- **FR-014** Existing boxes need nothing: every change is code shipped by the normal update (server, plugin, guidance through the existing
  sync). Stored data keeps its shape; existing project pages keep their entries (including name-found ones from before) until the next scan
  rewrites the scan section.

## 8. Technical approach (high level) and tests

- Merge: delete the four push patterns; drop the branch-name pattern and the update exception from the report reader; drop the two literal
  fallbacks (FR-001). The draft 2 helper for protected branches is not built.
- Deploy: empty the built-in deploy list (or reduce it, OQ-1); delete `nameBasedEntries` and its two call sites; drop the known-tool condition
  in the entry check. The page's existing "only adds restrictions" property is unchanged.
- Model size: `handoffBudget` takes a catalogue lookup (exact single match → `limit.context`) as its second source; the ceilings and the
  name patterns go. The catalogue module already exposes the matcher and is fed by the existing 6-hour poller.
- Checks, reaper, upgrade, suggestion, request sorting, copy: as draft 2 (already built in PR #1836, see §12).
- Copy: §9. `GUIDANCE.md` change → run `node scripts/release/guidance-history.mjs` and commit `GUIDANCE.history`.
- **No test that searches for text** (§0.6).
- Behaviour tests: US-1 (rules and limits for three branch layouts are identical and stop only the forge merges), US-2 (report lines),
  US-3/4 (rules from a page with `kamal deploy` and `git push origin release`; a project with an undeclared `scripts/deploy.sh`; knowledge
  off), US-5 (entry check), US-6 (budget with reported window, single catalogue match, no match, ambiguous match), plus draft 2's US-7–US-13
  tests. Run on a Freestyle VM, not on this box.

## 9. Copy (no new controls; these replace existing text only)

| Where | Today | Proposed |
|---|---|---|
| **New in draft 3.** Task limits, merge sentence (`autonomy.mjs` ~568) | "Putting your work into another branch (merging a pull request, pushing to main or master) is a merge. Bringing main into your own branch (git merge origin/main, git pull, rebasing onto main) is allowed and is not a merge." | "Putting your work into a branch other than the one you work on (merging a pull or merge request, pushing your commits onto another branch) is a merge. Bringing another branch into your own (git merge, git pull, a rebase) is allowed and is not a merge; don't list it." |
| **New.** Merge definition (`autonomyShared.mjs` ~75) | "merge = anything that puts changes on the main/default branch: merging a pull request, pushing to main or master, fast-forwarding them. It is not bringing main into your own branch (git merge origin/main, git pull, a rebase onto main)…" | "merge = putting work into a branch other than the one it was made on: merging a pull or merge request, pushing commits onto another branch, fast-forwarding another branch. It is not bringing another branch into your own (git merge, git pull, a rebase): that is just updating your branch." |
| **New.** Merge label and Settings row title (`autonomyShared.mjs` ~42, ~57) | "merge changes into the main branch" / "Merge into the main branch" | "merge work into another branch" / "Merge work into another branch" |
| **New.** Deploy definition (`autonomyShared.mjs` ~77) | "…: deploy or release scripts (npm run deploy, make ship, ./scripts/deploy*.sh), hosting tools and their APIs (fly, vercel, wrangler, netlify, a curl to a hosting API), pushing a release tag…" | "…: the project's own deploy or release commands, a hosting provider's command-line tool or API, pushing a release tag…" (rest unchanged) |
| Agent-conversation brief examples | "I'll do this in **Ronda**…" (×3) | "**<project>**" in place of "Ronda" |
| `routine_create` agent field | `(e.g. "seo")` | `(a slug from the roster)` |
| Webhook tool, guidance, card empty state | "have Multica ping this session…"; "multica CAPO-123 done"; "Pull the Multica run output…" | "have CI ping this session when the build finishes"; "CI build done"; "Read the posted result and summarize it." |
| Research sources help / older-box line | "Bookface and any forum…" / "…searches Bookface and other sources of your own." | "Any forum…" / "…searches sources of your own." |
| Research source form placeholders | "Bookface posts" / "bookface-posts" / "Full posts from YC's founder forum…" / `/home/dev/.yc/bin/yc`, `posts`, `{query}` | "Team wiki" / "team-wiki" / "Pages from our internal wiki, by keyword: setup, on-call, decisions." / `wiki-search`, `{query}` |
| Architect source tool `command` example | `["yc","search","{query}","--limit","15"]` | `["wiki-search","{query}","--limit","15"]` |
| Custom provider placeholders | "e.g. VoskaAI", `https://api.voska.org/v1` | "e.g. My provider", `https://api.example.com/v1` |
| Lead brief and `agent_handoff` model hint | "(for example a review of work a Claude model wrote)" | "(for example checking work another model wrote)" |

## 10. Libraries considered

| Need | Chosen | Considered | Why rejected |
|---|---|---|---|
| Recognise a project's deploy commands | The existing per-project scan and page | A built-in command list (today's) | Decision 10. |
| A model's context window when opencode doesn't report it | The models.dev catalogue the box already fetches and caches (`modelCatalog.mjs`) | Name patterns (today's) | Decision 11. |
| Pick a model for a check | The existing background-model router + approved-model list | — | Already does strength bands and "a model other than X". |

No new dependency: every need is met by infrastructure the box already runs, so no package numbers were fetched for this draft. Draft 2's
row on reading a default branch is gone with the feature. No web UI changes beyond placeholder and label text, so no modern-web-guidance
guide applies.

## 11. Risks and open questions

Risks:
1. **Less is technically blocked** (§3): a task that ignores its instruction can push to a shared branch or run an undeclared deploy. Mitigation:
   the instruction, the task's own report (shown as exceeded), the project page for deploys CI triggers. Decided by the founder (3, 9, 10, 12).
2. The scan finds fewer deploy commands than the name-only scan on some projects (a `deploy.sh` nothing describes). Accepted with option A.
3. A self-reported update written as "Did: merge" now shows as exceeded. Mitigation: the new limits sentence; watch the founder's box for such
   lines in the first week (task reports with a merge line whose text says "into my branch").
4. Re-recording the request-sorting cases may drift (draft 2 risk 3). Do it last; ship without it if it drifts.
5. The checks may run on a weaker or the same model (draft 2 risk 2). Accepted (§0.1).

Open questions:
- **OQ-1 (blocking for FR-004): keep any built-in deploy rules?** A: none — the project declares, the model judges (recommended: one rule, no
  list Manta chose). B: keep the public-tool ones (`vercel --prod`, `wrangler deploy`, `wrangler pages deploy`, `npm publish`,
  `gh release create`, `git push --tags`, `refs/tags/*`). The founder named only this box's habits; B is the smaller change.
- **OQ-2 (not blocking): should the scan also run when shared knowledge is off?** Today it only runs with knowledge on (its page lives in the
  knowledge store), so with option A a knowledge-off box blocks no deploy command. Recommendation: not in this PR; a follow-up spec if the
  founder wants knowledge-off boxes covered (it needs somewhere other than the knowledge store to keep the page).
- **OQ-3 (not blocking): the scan reads a fixed list of well-known files** (CI configs, `fly.toml`, `vercel.json`, `Dockerfile`, README/AGENTS…)
  and the `scripts`/`bin`/`deploy`/`ops`/`tools` folders. That is a list of where to look, not a decision; a deploy described elsewhere is
  missed. Recommendation: keep for now (accepted limit); a later change could let the model pick files from a listing of the project.
- **OQ-4 (not blocking): the shipped research library.** Checked against the rule: entries are data the model finds when it searches a topic,
  not a setup, so the library itself passes. Four entries are framed for the founder's own market (§4 item 16). Recommendation: remove those
  four (FR-013, US-14); keep the rest, including "SEO and content craft" and "Cold outbound craft", which are general. Rewriting them for any
  market would need fresh research; not in this PR.
- **OQ-5 (not blocking): should decision 10's rule reach the other kinds' built-in rules** (publish, send outside, delete data)? They name what
  a command does wherever it runs (`DROP TABLE`, `gh issue comment`). Recommendation: keep them; revisit with the git-repository spec.

Assumptions: [NEEDS CLARIFICATION: that `listSessions` returns session metadata so the reaper can read the marker — already resolved in PR
#1836 if its tests pass; @dev confirms.] [NEEDS CLARIFICATION: that a model id reaching the handoff budget is the local `providerID/modelID`
the catalogue matcher accepts (the same one model routing already matches) — @dev checks.]

## 12. Hand-off

- **Goal:** remove every remaining behaviour, default and example in product code that is tuned to the founder's setup (§4 items 1–15; 16 if
  OQ-4 is accepted), with no branch-name logic at all and deploy recognised only from the project and the model's judgement.
- **Must keep:** no new control, setting or screen; no stored-data change; upgrades automatic; `gh pr merge` / `glab mr merge` stopped; the
  project page only ever adds restrictions.
- **Acceptance criteria:** US-1…US-13 (US-12 dropped only if the re-recording drifts; US-14 only with OQ-4); the manual wording check of
  US-10 done and stated in the PR; the copy in §9; no fixed model id and no fixed branch name in any path this spec touches.
- **Accepted limits:** §3, including "No longer technically blocked" — @reviewer does not treat those as regressions.
- **Effect on PR #1836** (`build-no-team-specific-defaults`, fix round on `fix-round-pr-1836-review-finding`): drop the default-branch guard
  (commit `ce07a353`, `protectedBranches.mjs` and its tests, the `develop` wording in task limits) and the tests that assert it; keep the
  router checks, reaper, upgrade, suggestion flag, wording and request-sorting commits; add FR-001–FR-006 (and FR-013 if accepted) and the §9
  rows marked new.
- **Spec:** `docs/superpowers/specs/2026-12-05-no-team-specific-defaults.md`.
- **How to check:** targeted tests while iterating; the full check once at the end on a Freestyle VM (never on this box). @reviewer treats as
  blocking: any added control, any new name-based inference (branch, model or tool), a fixed model id, a check that forces a click only
  because one model is usable, or a built-in deploy rule beyond what OQ-1 decides.
