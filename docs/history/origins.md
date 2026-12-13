# Origins of two rules (stub controls, unapproved controls)

Background and history, moved out of the root AGENTS.md with the text unchanged. Not loaded into any session: read it only to learn why something is the way it is.

<!-- from "## NEVER STUB A CONTROL TO DO NOTHING" -->

**Former violation, fixed (file explorer):** `peekRemoteFile` in `httpApi.ts`
used to fall through to an RPC no-op, so clicking an absolute path in the
terminal did nothing at all. It now dispatches the `PREVIEW_PATH_EVENT` window
event, which App turns into the artifact preview overlay for that path (its own
loading / error / Download states). Keep it a real action.

<!-- from "## NEVER ADD A CONTROL OR WORKFLOW STEP THE USER DIDN'T APPROVE" -->

**Origin (2026-12-04):** the Fleet request pilot shipped a "Track requests"
conversation-menu action and an enrolment dialog that no approved spec had asked
for, so tracking silently did nothing in every conversation nobody had opted in.
The user's correction: no manual tracking, every project and conversation tracked
automatically. Request tracking is now automatic on the box
(`src/server/requests/scope.mjs`, `engine.mjs` `track`).

