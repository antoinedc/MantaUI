# Area log: request tracking (owner: tech-lead)

An earlier version of this file, with the #40 rows, is on the unmerged branch `40-dual-attachment-owner-review` (`09608ffed`). Keep both sets of rows when merging.

| date | item | cause group | state | note or branch | next step and who |
|---|---|---|---|---|---|
| 2026-12-21 | #83 chats over 20 requests stop | a size limit stops the whole chat | sign-off withdrawn 2026-12-23, replaced by #294 | `ad1a7c898` (not merged, conflicts with main) | nobody: don't merge |
| 2026-12-24 | #294 same failure, 8 chats | a size limit stops the whole chat | signed off, round 2 (2026-12-24) | `79918f73f1`; `2026-12-23-fix-design-request-cap.md`, `2026-12-24-owner-review-request-cap.md`, `2026-12-24-owner-review-request-cap-r2.md` | lead: merge, deploy, live check in the round-2 note |
| 2026-12-26 | One line per ask, hidden trial, brief 1 (the record) | new feature, no failure group | changes requested, round 2 (one finding) | `73df2d35` on `asks-hidden-trial-1-of-4`; `2026-12-26-owner-review-asks-record.md`, `2026-12-26-owner-review-asks-record-r2.md`; spec `docs/superpowers/specs/2026-12-26-asks.md` | @dev: the one fix; then the lead checks its tests, merges and runs the live check |
| 2026-12-26 | One line per ask, hidden trial, brief 3 (inheritance) | new feature, no failure group | changes requested, round 1 (two small findings) | `ffe9387150`; `2026-12-26-owner-review-asks-inheritance.md` | @dev: the two fixes and note 1; then the lead checks the tests, merges after part 1 and runs the live check |
| 2026-12-28 | Side chats stage 2: lines sort themselves | main-conversation work is not tied to its line (hypothesis) | specified | `docs/superpowers/specs/2026-12-28-lines-sort-themselves.md` | @dev: PR 1 now, PR 2 and 3 after stage 1 merges; each back to @tech-lead |
| 2026-12-29 | #625 re-count after #449 | questions given up after five tries | specced; live count not done (no box access) | `2026-12-29-fix-design-request-give-ups.md`; the positions half of #449 (`a027e66a`) never reached main | @dev: the brief in the note, then @tech-lead reviews; lead: run the count |

## Cause groups

- **A limit on one question to the model stops the whole chat** (3 limits: requests, clarifications, 64 KB). #83: narrow (one limit, and it matched old messages to later requests). #294: general.
  Gate rule: replay with a model that fails as often as the live one, and check that the comparison with main compares something.
  Review rule: when a fix unblocks a queue, replay the real backlog, not only the next new message.
- **Questions to the model given up after five tries** (about 3 in 10 on 2026-12-23). Timeouts (186 in 2 days): #2298, general for messages, answers get only the longer limit. Right quote, wrong positions (up to 144): fix written, not merged. Reworded quotes: share unknown, the log doesn't tell yet.
  Review rule: before closing an item on another PR, check that the PR covers every cause the item's fix named.
- **Asks, part 2 (the lead's side), 26 Dec 2026:** `51681e59` signed off, no blocking findings (`2026-12-26-owner-review-asks-lead-side.md`). Open chats keep their old tool list until the plugin reloads, so changing the trial list needs an OpenCode restart.
