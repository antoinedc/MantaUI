# Review r2 — consolidated request-centric Fleet pilot spec

Reviewer: Opus 5.5, round 2, read-only. Spec: `db00a5a6:docs/superpowers/specs/2026-12-03-request-centric-fleet-pilot.md`
(392 lines; the addendum path is a redirect). Code baseline read: `e5fd8c1e`. Round 1: `5a3cb8ea`.

## Verdict: APPROVE WITH NOTES — implementation by OpenAI Dev may start

All five round-1 blockers are closed in the normative sections (not only in the §14 map). No new Blocking spec defect.
Two Should-level spec gaps must be settled in Dev's implementation plan **before the slice they touch** (fixture harness;
root `task` refusal); the rest are implementation test obligations already covered by gates A/B/G.

## 1. Round-1 findings, re-checked against normative text and code

| # | Status | Normative evidence | Code check |
|---|---|---|---|
| 1 contradiction jobs/notify/vocabulary | Fixed | §1 success, §2 In/Out, §4.1 types, §7.3 notify, §8.1 `RequestRow` carries `state` + `delivery`; "zero jobs" scoped to Script A only | — |
| 2 lead can't learn/pass request | Fixed (different design: no sole-open fallback) | §4.4 `request_context` read + mandatory `source:SourceSpan`; pending classification → durable `pending_binding`, launch none until resolved | `HANDOFF_VERIFY` (`agents.mjs:719`) and in-memory `consume` (`agents.mjs:1282-1286`, `:2586`) — §5.1 puts the durable duplicate lookup before it, which is required because the consume set is lost on restart |
| 3 Blob/srcdoc vs renderer CSP | Fixed | §6.3 HTTPS ticket route, own CSP, `sandbox="allow-scripts"` only, HTTP boxes report unsupported | `index.html:26` `frame-src https:`; `WidgetBody.tsx` precedent; `sandboxedHtmlHeaders(csp)` exists (`htmlHeaders.mjs:14`) |
| 4 autonomy denies publish/deploy in jobs | Fixed | §6.2 private HTML via `send_file` (not a gated tool), §10.2 human-terminal activation, denied jobs stay denied | `autonomy.mjs` publish tools = `serve_page` only; deploy = `*deploy.sh*` etc.; balanced = Ask |
| 5 staging box lacks sign-in | Fixed | §10.1 founder's signed-in box, loopback fixture, `requests:target-view` through HTTPS ticket | — |
| 6 live-model CI | Fixed | §11 prerecorded two-pass fixtures, offline replay | — |
| 7 non-human messages stall extraction | Fixed | §4.3 never classified/never waited on; bound results → terminal evidence | — |
| 8 racy fault injection | Fixed | §10.2 one-shot barrier on the first review reservation, ≤60 s, effective-launch-input record | — |
| 9 twins/inventory | Fixed | §12 body twins, `V2_ONLY`, matcher/count tests | `plugin-pack.test.mjs:67` `V2_ONLY` list |

## 2. Founder paths traced through the normative sections

- **A — mockup + CSV/finding in a reused chat.** §4.3 intake on delivered human messages → §5.3 extraction →
  §6.2 receipts from `send_file` (V2 tool already forwards `messageID`; `callID` is in `lib/context.ts`) → §8.1 one read →
  §6.3 viewer. Revision → same id, numeric +1 (§4.1, A3). No job anywhere. Holds.
- **B — delegated review/fix/activation/verification.** Source-bound first dispatch (§4.4) → operation reservation on both
  stores (§5.1) → barrier + C1 (§10.2) → Reviewer on C1 → fix from C1 → C2 → human activation → verification (§7.1) →
  notify on opt-in (§7.3). Holds, with gaps S1 and the obligations below.
- **Reconnect.** Client: §8.2 single `agentFleet` hint + `(box, connectionGeneration, projectionRevision)` fence.
  Server: §5.2 checkpoint that refuses to skip an `olderNotRead` gap (`opencode.mjs:572-621` confirms the flag). Holds.

## 3. Remaining items

### S1. Should (spec gap) — how the trusted verifier exercises a sort that only exists in the page's script
- §7.1/§10.2/B4 require sort-asc, sort-desc and reload-default to be checked by "trusted runner code", with "no added
  test library" (§9) and a helper that runs "without npm install/build" (§10.1). The founder's in-viewer sort must be
  client-side (the viewer denies navigation and `connect-src 'none'`), but `jsdom` and `@playwright/test` are only
  devDependencies (`package.json` lines 90–113), so the shipped harness has no DOM to run that script in.
- Path: Dev builds B4 and must either add a runtime DOM dependency (against §9) or verify something weaker than
  "behaviour"; a reviewer can reject either.
- Weighing: certain when building B4 / B4's meaning is in dispute / one paragraph.
- What would pass (choose one in the implementation plan, before fixture work): (a) the fixture embeds its sort as one
  pure module behind a fixed marker; the harness checks the served HTML's digest against the build, extracts that module
  and runs it under `node:vm` against the pinned dataset, and reads the initial row order from the served HTML for
  reload-default; the founder's click in the viewer covers the click itself. Or (b) a pinned runtime DOM dependency
  with its lockfile diff, shipped and tested in every tarball. Also say plainly that the verifier is the controller
  process recorded as a `fixture-verifier` attempt, not an agent session ("attempt/session" in §10.2 reads both ways).

### S2. Should (spec defect) — every direct `task` call is refused in an enrolled lead chat
- §4.4 last paragraph: root `task` launches "without an instrumented source binding are refused". `task` is OpenCode's
  built-in tool; the plugin can block it (`ctx.tool.hook("execute.before")`, `index.ts:28`) but cannot add a `source`
  argument to it, so in practice every subagent call in an enrolled chat is refused, including read-only exploration
  nobody asked to track. §1 says ordinary chat must not get worse.
- Weighing: realistic (Manta uses `task` routinely) / visible, recoverable loss of capability in opt-in chats / tiny.
- What would pass: either allow root `task` as untracked navigation ("Not linked to a request", never request
  membership), or list the refusal in §2 Limits as an accepted pilot cost with the exact refusal copy.

## 4. Implementation test obligations (not spec defects; each must be shown with evidence at code review)

1. **Refusal text drives the retry.** `REQUEST_REQUIRED`/`SOURCE_AMBIGUOUS` from `agent_handoff` must tell the lead to
   call `request_context` and pass `source`; the lead's guidance/tool description must say the same (it arrives through
   the guidance sync, not the cached lead brief). Test: enrolled chat, handoff without source → refusal → retry with
   source → one launch (G1).
2. **Worktree from a given commit.** Review on C1 and the fix round "from C1" need a start-point; `gitAddWorktree`
   (`local.mjs:318`) has none today. Rule to implement: a review/fix dispatch whose input evidence names revision X
   starts its worktree at X's commit. Test in B2/G5.
3. **Clean committed tree.** Revision evidence requires `dirty:false`; the bound dispatch prompt must tell the agent to
   commit, and an uncommitted end must show "blocked — output not committed", not hang (B2).
4. **Ticket route.** Add `/api/requests/view/<ticket>` to `isExemptPath`, upgrade-mode handling, log redaction; tests
   for copied/expired/wrong-scope tickets and a descriptive iframe `title` (guide `accessibility`: iframes need a
   title). G7.
5. **Durable invocation lookup before `consume`.** Restart between a handoff call and its reply must return the same
   operation, never `notLead` (G2).
6. **B3 depends on the box's real policy.** On a box where Deploy/Publish are Tell/Auto, "a job deploy attempt is
   refused" will not happen; record the actual policy in the UAT log and assert the conditional outcome.
7. **Runtime AJV** must be a `dependencies` entry with its lockfile diff and be present in the x64/arm64/darwin tarballs (G8).

## 5. Set aside
- Estimate 14–20 days: a planning judgement, not a defect.
- Viewer response `frame-ancestors`/`Permissions-Policy` (security guide): sandbox + `default-src 'none'` already
  withhold what matters; the desktop's app origin makes `frame-ancestors` awkward. Not required.
- §14 map was used only as an index; every row above was re-read in the normative sections.

## 6. What I ran
- `git show db00a5a6:…` (full spec), `git log` lineage (`db00a5a6 ← 8de18f22 ← 0e5de474 ← e5fd8c1e`).
- Code reads at `e5fd8c1e`: `agents.mjs` (verify/consume), `opencode.mjs` (`listMessagesSince`), `htmlHeaders.mjs`,
  `local.mjs` (`gitAddWorktree`), plugin `index.ts`/`webGuard.ts`, `package.json` dependency sections.
- `DISABLE_TELEMETRY=1 npx -y modern-web-guidance@latest search "isolate iframe content"` and
  `retrieve "security,html,accessibility"`.
- No build/typecheck/tests (documentation only); no Freestyle VM needed.
