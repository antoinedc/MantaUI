# Guidance sync (GUIDANCE.md → ~/.config/opencode/AGENTS.md)

Read this on demand: editing docs/opencode-tools/GUIDANCE.md, GUIDANCE.history. Moved out of the root AGENTS.md with the text unchanged.

<!-- from "## Release & CD pipeline — TAG-DRIVEN, one manual step" -->

**Guidance sync (`sync_opencode_guidance`, install + self-update):** a box's `~/.config/opencode/AGENTS.md` section is replaced in place when it is an unedited version Manta shipped, kept (with a warning) when the user edited it, appended when missing; renamed sections follow `docs/opencode-tools/GUIDANCE.aliases`, and a section Manta withdrew is removed when the box copy is a pristine Manta version (`docs/opencode-tools/GUIDANCE.retired`, one `## ` heading per line). **Whenever `docs/opencode-tools/GUIDANCE.md` changes, run `node scripts/release/guidance-history.mjs` and commit `GUIDANCE.history`** (a test fails until you do). **The shipped source is deliberately NOT named `AGENTS.md`** (it was, until 2026-11-30): opencode loads any `AGENTS.md` beside a file the agent reads, so the old name made the same 45 KB load a second time as nested instructions. An already-installed box runs its own old `self-update.sh` for the update that brings the rename and that script still names the old path; `sync_opencode_guidance` follows a call naming a missing `.../AGENTS.md` to the `GUIDANCE.md` beside it (self-update re-sources the new lib after the payload swap), so the box converges in that one update. Do not name anything else under `docs/` `AGENTS.md` unless it is meant to be loaded.

