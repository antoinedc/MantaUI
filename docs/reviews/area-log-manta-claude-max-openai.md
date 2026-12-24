# Area log — manta-claude-max plugin, OpenAI path (owner: @tech-lead)

| date | item | cause group | state | note or branch | next step and who |
|---|---|---|---|---|---|
| 2026-12-12 | #35 rewrite fallback on 400/422 | rewrite safety | built, in review | `2026-12-12-fix-design-gpt62-rewrite-fallback.md` | @reviewer review, then lead merges |
| 2026-12-16 | #63 Codex seat on WebSocket turns | HTTP-only hooks vs WebSocket | specced | `2026-12-16-fix-design-codex-ws-seat-signing.md` | @dev builds |
| 2026-12-16 | #64 GPT-6.2 rewrite on WebSocket turns | HTTP-only hooks vs WebSocket | specced | `2026-12-16-fix-design-gpt62-ws-system-as-developer.md` | @dev builds on top of #63; on return @tech-lead owner review |
| 2026-12-23 | #64 GPT-6.2 rewrite on WebSocket turns | superseded upstream | closed (no change): OpenCode 2.6.7 does it natively | `2026-12-23-fix-design-gpt62-rewrite-superseded.md` | lead closes; live check on GPT-6.2 after a day |
| 2026-12-23 | #35 rewrite fallback and pause | superseded upstream | closed (no change): the rewrite never runs on 2.6.7 | same note; branch `35-fix-the-seat-retry-kill-switc` not merged | lead closes |
| 2026-12-23 | #63 Codex seat on WebSocket turns | HTTP-only hooks vs WebSocket | built, not reviewed | `9fe9d8246c` + `fda6e38631`; same note, brief 1 | @dev rebases alone, then @tech-lead owner review |
| 2026-12-23 | Remove the GPT-6.2 rewrite; cache log `sys` empty on OpenAI | superseded upstream | specced | same note, brief 2 | @dev, after #63 |
| 2026-12-23 | #63 Codex seat on WebSocket turns | HTTP-only hooks vs WebSocket | merged (#2186, eae4132) | no owner review recorded in this log | lead: live check once a second ChatGPT seat exists |
| 2026-12-23 | Remove the GPT-6.2 rewrite; cache log | superseded upstream | brief sent, re-checked on c0a514f772 | same note, brief 2 | @dev builds; on return @tech-lead owner review |
| 2026-12-23 | Remove the GPT-6.2 rewrite; cache log | superseded upstream | signed off | `5ba436ef96`; `2026-12-23-owner-review-gpt62-rewrite-removal.md` | lead merges on green CI, then the live check in the review |
| 2026-12-24 | #440 ChatGPT-plan tasks on a Freestyle machine | edge breaks WebSockets; no ChatGPT login path to machines | specced | `2026-12-24-fix-design-chatgpt-on-task-machines.md` | @dev builds steps 1-3; lead runs the live test; then step 4 |

## Cause groups

- **HTTP-only hooks vs WebSocket (2):** every per-request change to OpenAI traffic was wired to the HTTP hooks; OpenCode 2.0.30 sends primary
  OpenAI turns over a chained WebSocket. #63 (seat signing → handshake hook), #64 (system-as-developer → chain-aware frame rewrite). Both general.
- **Rewrite safety (1):** #35, automatic fallback and pause when the endpoint refuses the rewritten shape. General (all rewrite sites).
- **Superseded upstream (3):** #64, #35 and the original rewrite worked around OpenCode 2.0.30's request shape; OpenCode fixed it in 2.3.2. Lesson:
  at every OpenCode version bump, re-run the plugin's e2e files and re-check each workaround against the changelog.
