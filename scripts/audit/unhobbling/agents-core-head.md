## Where things live — read the file before you change that area

This file is the short core. The rest of the old AGENTS.md was moved, unchanged, to the files below (`docs/repo-notes/README.md` maps every old section to its new file).
A reference to a section "above" or "below" in a moved text means that heading of the old file. A nested `AGENTS.md` loads only when the `read` tool opens a file there (not for `cat`, `grep`, `edit` or `write`): read a file of the area first.

**Hard rules that live in a moved file, one line each (the file has the reasons and the details):**

- A model one-shot (title, summary, label) on Anthropic or OpenAI runs on a hidden session, never on the session-less `/api/experimental/generate` → `docs/repo-notes/auto-rename-oneshots.md`.
- `opencode.jsonc` has exactly ONE writer (`editConfig`, `src/server/providers.mjs`); a config edit hot-reloads, it never restarts opencode → `docs/repo-notes/chat-mode-server.md`.
- A history read that cannot be answered from an index in ~100 ms belongs in `dbTasks.mjs` behind a time budget, never on the main thread → `docs/repo-notes/opencode-v2-upgrade.md`.
- A per-event observer returns early for sessions it has no state for and never queues a full-store write → `src/server/handoff/AGENTS.md`.
- The V1 tool and the V2 plugin tool share one implementation (`docs/opencode-tools/INSTALL.md`); a V2-only tool is listed in `V2_ONLY` in `scripts/opencode-v2/plugin-pack.test.mjs`.
- Editing `docs/opencode-tools/GUIDANCE.md` needs `node scripts/release/guidance-history.mjs` and the regenerated `GUIDANCE.history`; do not name any other file under `docs/` `AGENTS.md` unless it is meant to be loaded → `docs/repo-notes/guidance-sync.md`.
- A release is one human tag push per target, one tag per `git push` (never more than three at once); an agent never pushes a tag or deploys → `docs/repo-notes/release-pipeline.md`.
- A box limits how many background jobs run at once (its own setting, default 10; read only through `maxRunningJobs()`) → `docs/repo-notes/tool-delegate.md`.
