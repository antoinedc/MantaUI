# Fix design — Codex seat routing does not reach OpenAI WebSocket requests

Tracker #63 (found reviewing PR #1937). Tech check by @tech-lead, 2026-12-16. Branch `needs-tech-check-check-whether-c` (main at `dc2e7be5`).

## Verdict

**CONFIRMED, and buildable with a small change.** On OpenCode 2.0.30 every *primary* turn of a ChatGPT-signed-in OpenAI conversation goes
over a WebSocket. The plugin's seat routing lives only in the HTTP request hook, so those turns are signed with OpenCode's own ChatGPT login,
never with the conversation's assigned Codex seat. Only compaction, title/generate requests and the HTTP fallback are seat-routed.

The filing's premise "the plugin has no hook on the WebSocket opening" is **wrong**: OpenCode 2.0.30 exposes `experimental.ws.handshake`,
called before **every** request with the URL and headers, and its result decides which socket is used. The built-in Azure plugin signs
its WebSocket exactly this way, and our own e2e harness (`scripts/opencode-v2/harness-ws-redirect-plugin.ts`) already uses this hook on the
pinned binary. The fix: register that hook and apply the same seat decision the HTTP path already makes.

**Impact today on this box: none.** There is a single Codex seat (`seat-1`), and it is a copy of OpenCode's own ChatGPT login (created by
`discoverCodex`, `src/server/accounts.mjs:891`). The server answers "live" for it, so the WebSocket requests already use the right account.
The "Codex seat at 100%" is that one account either way: no routing can spread quota with one seat. **The gap matters as soon as a second
ChatGPT seat is added.** Then about every primary OpenAI turn ignores the assignment, quota spreading and the moves the usage poller and the
limit signal decide, and the Accounts screen shows conversations on seats they are not using.

## Evidence

| Claim | Where | Status |
|---|---|---|
| Primary turns ask for the session WebSocket (`webSocket:"session"`); compaction / generate / title do not | opencode 2.0.30 binary (`~/.opencode/bin/opencode`, strings), session runner `request.primary({... webSocket:"session"})` | CONFIRMED |
| ChatGPT sign-in sets the OpenAI provider to `transport:"websocket"` and the base URL `https://chatgpt.com/backend-api/codex`, with a static `chatgpt-account-id` header | same binary, the OpenAI OAuth provider plugin (`transport:O.settings?.transport??"websocket"`, `baseURL:t4`) | CONFIRMED |
| The HTTP hooks wrap only the HTTP path; the WebSocket path calls `experimental.ws.handshake` (url, headers), `.send` (frame), `.receive` (frame) | same binary, session request builder: `options:{http: fH, webSocket: hH}` | CONFIRMED |
| The handshake hook runs **per request**, before the socket choice. The socket key is the URL plus a hash of the sorted headers; a different key closes the old socket and opens a new one, dropping the continuation checkpoint (the next frame is a full request) | same binary, `SessionModelTransport.start` (`affinity` rotation) | CONFIRMED |
| A failed WebSocket connect switches that session to HTTP for good (the `http` hook path, which the plugin already signs) | same binary, `session websocket connect failed; using http` | CONFIRMED |
| The plugin registers `http.request` / `http.response` and, since #1937, only the `send` / `receive` frame hooks (observation only); it hard-codes seat `live` on WebSocket lines | `docs/opencode-plugins-v2/manta-claude-max/index.ts:66-69,107-115`, `lib/exchange.ts:843-870` | CONFIRMED |
| The server returns `live` for the seat that IS OpenCode's ChatGPT login (account id match), with no credential file | `src/server/accounts.mjs:1023-1048` (`resolveSeats`, `pathForSource`) | CONFIRMED |
| Production log (`~/.manta/request-fingerprints.jsonl`, 10 323 lines, pre-#1937 plugin): 4 OpenAI lines, all HTTP (3 compaction, 1 generate), all `live`; 0 primary. Codex store: 1 seat, `mode: manual`, `status: expired` (the copy; OpenCode refreshes its own) | read-only on this box, 2026-12-16 | CONFIRMED |
| A WebSocket usage-limit error still moves the conversation: the server's limit signal re-places a conversation whose turn failed on a limit | `src/server/seatLimitSignal.mjs` | CONFIRMED (server side); the WebSocket error-frame shape that triggers it is HYPOTHESIS, verify in the e2e |

General cause, one sentence: **every per-request change the plugin makes to OpenAI traffic (seat signing, the system-as-developer rewrite)
is wired only to the HTTP hooks, and OpenCode 2.0.30 moved the bulk of that traffic to a WebSocket with its own hooks.**

## Options

1. **Sign the handshake (chosen).** Register `experimental.ws.handshake` for `openai`. For a Codex URL, run the existing Codex seat decision
   for the session and, for a seat identity, replace the authorization, ChatGPT account and residency headers the way the HTTP path does.
   Live login or no answer: leave the headers untouched (Codex fails open today, keep it so). OpenCode's affinity rotation already handles a
   seat move: new socket, full first frame. About 40 lines plus tests, no new dependency, same cost as today (one cached seat lookup per
   request, already paid on HTTP).
2. **Force HTTP for OpenAI** (provider transform `transport:"http"`). One line, and the existing HTTP hooks cover everything. Rejected: it
   gives up the WebSocket continuation (`previous_response_id`: only the new messages are sent per turn), which is OpenCode's main
   bandwidth and latency gain on long OpenAI conversations, to work around a hook we can use.
3. **Sign in `send` (per frame).** Not possible: a frame carries no headers, so auth is fixed when the socket opens.

## The fix (bounded)

- `index.ts`: register `experimental.ws.handshake` (providerID `openai`) in its own try/catch, **before** the frame hooks, like the others.
- `lib/exchange.ts`: `onWsHandshake(event)`. It never throws.
  - Target only the Codex endpoint (`wss://chatgpt.com/backend-api/codex/...`; `matchTarget` today requires `https:` and `POST`, so add a
    WebSocket matcher rather than loosening it). Leave any other URL (API-key OpenAI, Azure, a harness redirect) alone.
  - The ids are the same as on HTTP: the session id, its parent (`parentOf`), and the model from `event.model.id`. Use the same Codex branch of
    `pickDecision`, so refresh-before-expiry and the "live" answer behave as on HTTP.
  - Seat identity: set `authorization`, `ChatGPT-Account-Id`, and the residency header on the plain header object, **removing any other-case
    duplicate first** (OpenCode sends `chatgpt-account-id` lowercase; a duplicate with different case would be two headers). Reuse
    `codexHeaders` through a `Headers` round trip, so the header rules stay in one place.
  - Remember the identity per session, and have `onWsSend` log that seat on the line instead of the hard-coded `live`. A follow-up
    continuation frame reports the same seat.
- Out of scope: the plugin's own 429/401 resend ladder over WebSocket (a WebSocket failure goes to OpenCode's retry, and the server's limit
  signal moves the conversation; the next handshake picks up the move). Also out of scope: the system-as-developer rewrite on WebSocket
  frames (filed separately). No user-facing control or step.

## Gate (what must change, what must not)

Must change:
1. Unit tests (`scripts/opencode-v2/claude-max.test.mjs`): a handshake for a session assigned to a non-live Codex seat gets that seat's
   token and account id (compared by sha12). A mixed-case pre-existing account header ends up as a single header.
2. **Pinned-binary e2e** (extend `scripts/opencode-v2/openai-ws-fingerprint.e2e.mjs`; the fake manta-server already serves seat answers).
   The mock WebSocket server records the sha12 of each handshake's `authorization`. Two seats: conversation A on seat X and B on seat Y show
   two different handshake tokens, both different from OpenCode's own fake login. Then move A to seat Y in the fake server: A's next turn
   opens a **new** socket with Y's token and a full (non-continuation) frame. The harness redirect plugin strips `authorization` today:
   make it stop doing that, and check the hook order (the redirect must not undo the seat headers).

Must not change (the independent case, not the trigger):
3. **This box's shape: one Codex seat that is the live login.** The handshake headers are byte-identical to what OpenCode built, and no
   socket rotation happens between turns (the continuation frames stay incremental). This is the regression that would cost money: a
   header that changes per turn would break continuation on every request.
4. HTTP fallback in the same conversation (force a connect failure in the mock) is signed with the **same** seat as the WebSocket was.
5. The resolver unreachable or slow: the handshake goes out with OpenCode's own headers, no throw, and no added delay beyond the existing
   resolve budget.
6. Anthropic and API-key OpenAI requests: unchanged (the existing claude-max unit, e2e and cache-breakpoint suites stay green).

## Brief for @dev

> Build tracker #63 per `docs/reviews/2026-12-16-fix-design-codex-ws-seat-signing.md` (read it first, then
> `docs/opencode-plugins-v2/manta-claude-max/index.ts`, `lib/exchange.ts`, `lib/codex.ts`, and
> `scripts/opencode-v2/openai-ws-fingerprint.e2e.mjs` + `harness-ws-redirect-plugin.ts`). Goal: OpenAI primary requests that go over
> OpenCode 2.0.30's WebSocket are signed with the conversation's assigned Codex seat, by signing the `experimental.ws.handshake` hook with
> the same Codex seat decision the HTTP path uses. Keep the bounds in the "The fix" section: no transport change, no new resend logic, no
> user-facing control or step. Done = gate items 1-6 green on the pinned binary. Run the targeted tests and the e2e on a Freestyle VM (box
> rule: heavy work runs on Freestyle, `~/.local/bin/fs-run.sh`), targeted tests while iterating, full check once at the end. Never log a token
> (sha12 at most). Commit to your branch, never merge. Report the e2e output verbatim.
>
> On return: send the branch to @tech-lead for owner review.

## After merge — live check for the lead

Deploying changes nothing on this box (one Codex seat = the live login). The day a second ChatGPT seat is connected, check the request log
(`~/.manta/request-fingerprints.jsonl`, read-only): OpenAI `primary` lines must show the assigned seat ids, spread across seats as the
Accounts screen shows. Lines marked `inc` (continuations) must still be the majority of primary lines in a long conversation; if they drop
to near zero, headers are changing between turns.

## Decisions for the user

- None needed to build. If you want the gap to matter now, connect a second ChatGPT seat. Without one, this fix is insurance.
