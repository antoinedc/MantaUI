# Fix design: ChatGPT-plan tasks on a Freestyle machine (2026-12-24)

Tracker #440, by @tech-lead. Reviewed: main `e332a9fe`, OpenCode `v2.6.7` source (`e78283a2`), Freestyle's outbound TLS page (read 2026-12-24).
**Choice: OpenCode's own setting `transport: "http"` on task machines, plus a ChatGPT login rule at the edge.** Don't wait for Freestyle.

## Problem and root cause

Two separate causes; the item named only the first.

1. **The edge breaks WebSockets on rules that add a header.** Observed in the 23 Dec trial (3 of 3 servers, close 1006 in about 2 ms); not re-run
   here (no Freestyle access from this task). Why it happens inside Freestyle: unknown. Their page rules out WebSockets only for JSON-patch rules and
   is silent about header rules. OpenCode uses a WebSocket for a Codex login unless told otherwise (`packages/core/src/plugin/provider/openai.ts`:
   `transport: provider.settings?.transport ?? "websocket"`). The OpenCode part is CONFIRMED in source.
2. **Manta has no ChatGPT path to a machine at all.** CONFIRMED: `src/coordinator/runs/placement.mjs` keeps every non-Claude model on the box;
   `src/coordinator/machines/edge.mjs` has no ChatGPT host and `checkRules` accepts only `authorization`; `loginFor` (`src/server/workers.mjs:134`)
   reads Claude seats only; `scripts/worker/snapshot/provision.sh` plants a Claude placeholder only. A Freestyle fix alone would change nothing for
   the user.

Correction to the title: OpenCode 2.6.7 does recover from the drop. After 5 lost sockets it stays on plain requests for that session.

## Measured

Pinned OpenCode 2.6.7, fake login, a loopback stand-in that copies the trial's symptom (one run each; probe and output in
`evidence/2026-12-24-chatgpt-sandbox-http/`). It is not Freestyle and not OpenAI.

| Case | First answer | WebSocket tries | Turn 2, compaction |
|---|---|---|---|
| A. Default, socket dropped after 2 ms | **34.8 s** | 5 | fine, plain requests |
| B. Default, upgrade refused with 401 | 0.3 s | 1 | fine, plain requests |
| C. `transport: "http"` | 0.4 s | **0** | fine |
| D. C + the Claude add-on a machine carries | 0.5 s | 0 | fine |
| E. D, login only a placeholder file in the image | 1.0 s | 0 | fine |

In C to E every model request, compaction included, was `POST /backend-api/codex/responses`: one exact path, which is what an edge rule can match.

## Options

| Option | Right? | Cost | Verdict |
|---|---|---|---|
| **1. `transport: "http"` + edge rule** | Yes, whatever the edge does to sockets | Each step uploads the whole conversation instead of the new part. No extra model calls | **Chosen** |
| 2. Wait for Freestyle | Only cause 1; no date | Unknown wait | Report it, don't depend on it |
| 3. Rely on OpenCode's own recovery | Works, but about 30 s lost per session, and again after an engine restart | Slow first message (M1 target: 6 s p50) | No |
| 4. Real token on the machine (untouched relay rule) | WebSocket would work | Breaks "no login on a machine" | No |

Upload size: a 200,000-token conversation is roughly 0.8 MB per step before compression (assumed 4 bytes per token). Going back to WebSockets later
means removing one setting.

## Build brief for @dev

Build in this order; step 4 waits for the live test.

1. **Image** (`provision.sh`): beside the Claude placeholder, write OpenCode's legacy login file with a placeholder entry for `openai`, in the shape of
   the probe's case E (expiry 2100, mode 0600, owned by the worker). Set `providers.openai.settings.transport = "http"` for the engine in a place
   the task's files can't replace: the pack may write under `.config/opencode/`, so prefer `OPENCODE_CONFIG_CONTENT` in the worker's engine
   environment, and check that it merges with the project's config. The box's own OpenCode keeps its WebSocket.
2. **Edge** (`edge.mjs`): add an `openai` host: `chatgpt.com`, `POST`, `/backend-api/codex/responses`. It overwrites `authorization` **and**
   `chatgpt-account-id`, plus the residency header when the token names one (rule: `codexHeaders` in the add-on). `checkRules` compares the header
   names expected for that host. Test that the new header values are masked in Freestyle errors too.
3. **Login**: `loginFor` resolves the `codex` seat for an OpenAI model and returns `{ token, accountId }`. The live Codex login has no file path (it is
   null): use the accounts service's `readToken`. Renewal must follow both values; `renew` compares the token alone today. Choose the provider
   **per run** and store it on the machine's record: `plugin.mjs` fixes one provider for the whole coordinator today. A machine gets only its own
   model's rule.
4. **Placement** (`placement.mjs`): accept `openai` only when the login is a Codex plan login. Separate commit, merged only after the live test passes.

- **Out of bounds:** a relay of our own, a WebSocket path, API-key OpenAI, Kimi, OpenCode's newer "Sign in with ChatGPT" login (other host, already
  plain requests), any new user-facing setting. Those tasks stay on the box.
- **Must not change:** Claude machines (rule, placeholder, first message time), the box's own OpenAI traffic, every fallback to the box.
- **Tests:** the edge, placement, machines and remoteJobs suites with an OpenAI run; a Claude run beside it gets no ChatGPT rule and vice versa; a
  renewed token and a changed account both reach the machine; no login means the box; the probe's cases C to E as an e2e on the pinned binary.
- **Check, not settled:** OpenCode's source says ChatGPT refuses uncompressed bodies over about 1 MiB and asks for zstd, but the probe's requests
  arrived uncompressed. Find out why (the harness's redirect is a suspect) and prove that a body over 1 MiB is compressed. If it isn't, set
  `encoding: "zstd"` beside `transport`.
- **Size:** M. On return, send the branch to @tech-lead for review.

## Live test before step 4 (lead; needs the Freestyle key and a real ChatGPT login)

One machine, deleted at the end, through `scripts/worker/join/run.mjs` extended with this provider:

1. Two turns with a tool call, one compaction, one conversation over 1 MiB. All end; no WebSocket is tried.
2. Cached tokens above zero from the second step on.
3. A renewed token is used within 10 s (Freestyle says cached rules refresh in about 5 s).
4. A search of disk, process memory and logs finds neither the token nor the account id.
5. First message no more than 2 s slower than on a Claude machine.

If ChatGPT refuses requests coming from Freestyle, stop: these tasks stay on the box and this comes back to @tech-lead.

## Report for Freestyle (not sent)

> With an outbound TLS rule that has a `headers` transform and `destination: { public: true }`, WebSocket upgrades from the VM open and then close with
> 1006 within about 2 ms. 3 of 3 servers, with and without compression. The same servers work without the rule, and plain HTTPS requests through the
> rule work. SDK 0.2.20, 23 Dec 2026. Is WebSocket supported on terminated egress rules with header transforms? The docs mention it only for
> `jsonPatch`. If not, a 4xx on the upgrade would let clients fall back at once.

Attach the repro first: `ws9.mjs`, named in #440, is not on main or on any branch available here.

## Decisions for the user

None to build. rev. 3 planned Claude only for the first milestone; step 4 widens that, behind the existing machines switch, which is off by default.

## Unverified

Freestyle's behaviour today; ChatGPT accepting this path from a machine; speed and cache use against the real service; the exact rule the trial used
(with a POST-only rule the socket may be refused at once, as in case B).
