# Brief for @dev: the own-server pilot takes only marked tasks (#486)

- **Goal:** with `MANTA_OWN_SERVER_TASKS=os486-`, only tasks whose name starts with `os486-` can go to the user's own server. Every other task behaves as if that server took nothing.
- **Start from:** main. Size: a few lines plus tests.
- **Read first:** `src/server/workers.mjs` (`ownTasks`), `src/coordinator/runs/remoteJobs.mjs` (`onServer`, `free`, `nextRound`).
- **Build**
  1. Unset = off. `1` = every suitable task, as today. A value of 4 or more characters of `a-z0-9-` = the prefix. Anything else = off, logged once. Tests may keep passing booleans.
  2. A task is marked when `job.branch ?? job.name ?? ""` starts with the prefix. (The branch survives a follow-up, while the name is replaced by the follow-up's title. `place` can be missing in `room`, so don't use `branchOf`.)
  3. `onServer`: an unmarked task gets `{ on: "box", why: "not one of the pilot's tasks" }` before `prepare` or `capacity` is asked. Freestyle's own decision then goes on as today.
  4. `free()`: with a prefix, the server's room is not counted.
  5. `nextRound`: the server is named only for a marked task.
- **Tests**
  - Unmarked launch, `room` and follow-up never ask the link about the server.
  - Marked ones reach it, also a follow-up with another name but a marked branch.
  - `free()` is false when only the server is on.
  - Freestyle on, task unmarked: the same calls as with no server.
  - A job without a name: no throw.
  - **Independent case:** a Freestyle task's follow-up, with workers off, is not sent to the server. Today it is.
- **Must not change:** the switch unset or `1`; Freestyle's and the local worker's tests, unedited.
- **Out of bounds:** any setting, screen or tool parameter; choosing between servers; the 10-minute wording. A comment says PR 3 removes the prefix.
- **Checks:** related tests while building, the full check once at the end through `~/.local/bin/fs-run.sh`.
- **On return:** send the branch to @tech-lead for owner review.
