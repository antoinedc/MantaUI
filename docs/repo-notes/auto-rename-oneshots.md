# Auto-rename and model one-shots (generateText)

Read this on demand: a model one-shot (title, summary, label); hidden-session rule. Moved out of the root AGENTS.md with the text unchanged.

## Auto-rename (session titles) — BET-1018

When `autoRenameSessions` is on, a chat-mode window gets its **first name on
its first turn** from opencode's own session title **when opencode has one**
(the session list, read via `opencodeListSessions(cwd)` → `findSessionTitle`).
A manta-created chat session is created with an EMPTY title, so for a fresh
window that title is "". The first-name path therefore **falls through to
generation** (`opencodeGenerateTitle`) so the first turn still produces a
sensible rename instead of keeping the creation-time first-word placeholder.
If generation also fails/times out the effect retries on the next turn; never
blank a window name.

Subsequent **re-titles** (every `AUTO_RENAME_EVERY_N_TURNS` = 5 turns) and the
first-name fallback use V2's session-less one-shot `POST
/api/experimental/generate` (`generateText` in `src/server/opencode.mjs`): no
hidden session is created, prompted, polled or deleted. V1's `title` agent no
longer exists, so the model is picked explicitly: `summaryModel.resolveCheapWriter(sessionId)`
(the Summary model, else the conversation's own — the old `pickCheapModel` is gone; V2's own
default is the free tier, which refuses calls from outside opencode). It returns "" on any failure/timeout so the caller skips rather
than errors. `sanitizeGeneratedTitle` stays as a safety net on both paths.

**EXCEPTION — an ANTHROPIC or OPENAI one-shot (both are hooked by the plugin) runs on a hidden session, not `/api/experimental/generate`
(`generateTextStrict`, `SESSION_SIGNED_PROVIDERS`).** The session-less endpoint calls OpenCode's model client
directly, so the `manta-claude-max` plugin's `http.request` hook (seat routing + Claude Code identity) never
sees it and OpenCode signs with its OWN stored Anthropic credential, which on a seat box is a revoked one
(`503 … OAuth access token has been revoked` while chat turns on the same model worked; every title, handoff
label, learned-preference call and Fleet project summary failed silently). The session-scoped
`POST /api/session/{id}/generate` goes through the same hooks as a chat turn, so Anthropic one-shots create an
empty, tool-less, internal-marked session on the model, generate, and delete it. Do not move them back.
The Fleet summary writer calls the strict form, records the model's own refusal as the failure reason, and when
the Summary model is refused tries the newest running session's own model once (`resolveCheapWriter(sid,
{sessionOnly:true})`).

Do not change `AUTO_RENAME_EVERY_N_TURNS` (cadence is a separate concern); the
session title is first-name-only and never updates, which is why re-titles are
generated rather than read.

