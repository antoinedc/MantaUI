# Notes for the 3a build, from phase 2's owner review

Source: `docs/specs/consolidated-work/phase-2-owner-review.md` (branch `owner-review-phase-2-topic-store`, commit e7288787). These are the owner's decisions that bear on 3a.

- Stay out of the three planner files phase 2's fix round changes (`background.mjs`, `modelPass.mjs`, `unitPlan.mjs`), and rebase after it lands.
- A second run that re-applies the same topics must be clear about which run owns each row. Otherwise undoing the first run deletes rows the second relies on.
- Use phase 2's new "typed by a person" test (exported from the planner) for the live topic rules too. Don't write a second one.
- Topics the migration marks Done post no outcome card into the chat.
- Tracker work stays unattached in the migration. 3a must keep any running or paused unattached work visible under the project chat's "Agent work" line, as phase 1 does.
