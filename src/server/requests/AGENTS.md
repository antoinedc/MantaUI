# Request tracking: pinned code versions (src/server/requests/)

Notes for `src/server/requests/`, moved out of the root AGENTS.md with the text unchanged. OpenCode loads this file when you read a file under `src/server/requests/`.

<!-- from "## REQUEST TRACKING RECORDS FACTS, NEVER A WORKFLOW" -->

**Code versions are pinned commits (`src/server/requests/snapshots.mjs`, README there).** A new snapshot is a ref `refs/manta/snapshots/<hash>` in the source repository, no copy of the files; `prepare` makes a temporary worktree under `<snapshots root>/checkouts/` (under `$MANTA_WORKTREE_ROOT/.manta-snapshot-checkouts/` when the box has a data volume) only when work needs files, and `maintain` removes it when that work is over (an ended job's chat is moved off it first); retention drops a pin 90 days after its work ended, once its request has nothing going, and never from a repository it can't open. **Older snapshot directories (receipts that name a `directory`, made before refs) are left in place on disk: there is no boot migration, marker or cleanup for them, and nothing may be added that moves, pins, removes or edits one** (`snapshots.test.mjs` and `delivery.test.mjs` pin this). Their receipts keep validating and preparing from the directory as before. They are not reclaimed automatically; a person can delete one with `git worktree remove`.

