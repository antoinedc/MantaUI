# Consolidated work — phased build plan

Spec: `spec.md` (this folder; §12 amends it). Phase-2 brief: `phase-2-dev-brief.md`. Each phase ships alone, leaves the product better than before, and can be turned back by
reverting its PR. Order changed from the lead's suggestion in one way: the migration is split into **plan (phase 2)** and
**apply (phase 3)**, and the background **source tag** moves into phase 1. Reasons are under each phase.

Rules for every phase brief: only approved controls (anything else needs the founder's OK first); front-end work loads the
modern-web-guidance skill first (`DISABLE_TELEMETRY=1 npx -y modern-web-guidance@latest …`) and reviewers check against it;
builds, typechecks and full suites run on Freestyle (`~/.local/bin/fs-run.sh`, `ronda`-style job for this repo), fix loops run
targeted tests only, the full check once at the end; never merge, draft PRs only; upgrades converge automatically on existing
boxes (no manual step).

## Phase 1 — Clean sidebar, trimmed Fleet, background messages tagged

**Ships:** jobs, subagents, routine runs and specialist-agent conversations get no sidebar rows; running work shows as
"Agent work · N" under the chat that started it; empty conversations leave; the Conversations page and agent "New
conversation" go; Fleet keeps only title, first paragraph and Working now; every background sender records its origin.
**Founder sees:** on this box, 128 rows → about 56 (Envie 26 → 2). Nothing is deleted or closed; the rows come back if the
PR is reverted.
**Why first:** biggest visible win, no new data, no model calls, and it builds the session `role` the migration reuses. The
origin tag costs ~30 lines and gives the migration and phase 4 exact data from now on (today 0 of 12,563 records say where a
background message came from).
**Size:** M. Brief: `phase-1-dev-brief.md`.

## Phase 2 — Topic store and the migration in plan mode (box only)

**Ships:** the topic store in its own file (spec §12), `src/server/topics/` store + status computation + the report RPC, the migration planner
(deterministic grouping, the bounded model pass, deterministic fallback), the report (RPC + Markdown file). It plans at
boot and on each sweep; **applies nothing**.
**Founder sees:** nothing changes. Manta (or we) can read the report.
**Why separate:** the grouping quality of long mixed chats is the riskiest part; tuning it on this box's real report before
any screen depends on it is cheap now and expensive after the UI ships. It also proves the schema upgrade on a live box.
**Gate to phase 3:** the report on this box reviewed by the Tech Lead against spec §7.9 (Envie, Manta's folder, Leasebot).
**Size:** L. Brief: `phase-2-dev-brief.md`.

## Phase 3 — One chat per project with topics, and the migration applied

**Ships:** project chat row per project; chips, focus, topic cards with Agent work, outcome cards with PR / report links,
"Since you were here", All topics (Done / Older), Move to topic with Undo (the only correction), "Looks related"; Manta's topic tools, the handoff floor, Done rules, quiet close; the migration applies automatically on update (§11 Q1; no approval step, no undo button).
**Founder sees:** the approved design, with all existing conversations sorted.
**Split (decided):** 3a box engine (membership, channels, floor, Done + outcome, PR lookup, quiet close, apply, sidebar roles),
3b renderer (chips, focus, cards, All topics, Since you were here, Move with Undo), 3c Manta's topic tools + lead rules. Contract:
`phase-3-4-contract.md`. 3b and 3c start now on the phase-1 base against the contract; 3a starts on phase 2's store. No release
between the 3a and 3b merges (3a alone hides migrated conversations).
**Size:** XL (3a L, 3b L, 3c M). Briefs: `phase-3a-dev-brief.md`, `phase-3b-dev-brief.md`, `phase-3c-dev-brief.md`.

## Phase 4 — Background messages to Manta, live cards

**Ships:** background prompts routed to a per-project triage session (§11 Q5: decided, separate session), the four outcomes (quiet ones logged box-side, never shown),
live progress card for recurring check-ins, topic brief appended to check-ins.
**Founder sees:** the chat holds only what they need; repeating check-ins update one card.
**Why last:** it needs topics to attach cards and quiet items to, and phase 1's origin data to test routing on.
**Parallel (decided):** 4a (box routing, own store file) starts now on the phase-1 base, with the topic pieces as optional deps
wired after 3a merges; 4b (renderer) starts after 3b merges. 4a and 4b ship in the same release.
**Size:** L (4a L, 4b S). Briefs: `phase-4a-dev-brief.md`, `phase-4b-dev-brief.md`.

## Not in any phase (follow-ups to file when phase 3 lands)
- iOS: the same project chat and topics (desktop only for now).
- Whether request extraction still runs per message in project chats once topics exist (a cost question, not a behaviour one).
- Closing (not just hiding) old job windows to free tmux holders.
