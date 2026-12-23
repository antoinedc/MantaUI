# Owner review: removal of the GPT-6.2 rewrite (2026-12-23)

By @tech-lead. Spec: `2026-12-23-fix-design-gpt62-rewrite-superseded.md`, brief 2.

```
VERDICT: SIGN OFF (approve with notes)
COMMIT: 5ba436ef96 (on main d43caca561)   CORPUS: the e2e files on the pinned OpenCode 2.6.7 (the request log keeps no bodies to replay)
UNVERIFIED: GPT-6.2 on live traffic with 2.6.7; the full suite (reported by @dev, not re-run; CI runs it); the Anthropic e2e (skipped, note 1)
CHANGES: none
NEXT: lead merges on green CI, then the live check below
```

## Re-run by the reviewer (Freestyle VM)

| Check | Result |
|---|---|
| `gpt62-body.e2e.mjs --plugin` / without | 15/15, 12/12 |
| Same, Codex on gpt-6.1-sol and API key on gpt-5.6-sol | 15/15 |
| `openai-ws-fingerprint.e2e.mjs` | 43/43 |
| `claude-max`, `cachePolicy`, `replay-codex-seats`, `request-fingerprint` tests | 237/237 |
| Typecheck and lint | pass |

Safeguards removed one at a time, each caught:

| Removed | Caught by |
|---|---|
| Continuation = "not sent" | 4 unit tests, and the WebSocket e2e on real frames |
| Last known prompt carried over a continuation | 1 unit test |
| Developer item in a continuation is a message | 1 unit test |
| Body filter in #63's compaction recovery | 1 unit test |

## Spec

- Rewrite, rules, stub, environment variable, both call sites: gone, no reference left in code. No GPT model name is left in the plugin.
- #63: `codexReasoning.ts`, `index.ts` and `seats.ts` are identical to #63's merge; in `exchange.ts` the recovery, handshake and frame hooks are unchanged.
- gpt-6.1-sol for gpt-5.6-sol on the Codex leg: accepted. The sandbox login does refuse gpt-5.6-sol (reproduced). 6.1 is below the old rewrite's
  6.2 floor, so it still proves the shape does not depend on the model; gpt-5.6-sol runs on both API-key legs.

## Notes (not blocking)

1. `claude-max.e2e.mjs` exits 0 because it **skips** without a Claude login; "exit 0" on a VM is no evidence. The Anthropic path rests on
   `body.ts` being unchanged, the diff, and the unit tests. Existing behaviour, not from this branch.
2. The byte-identical e2e check covers the live login and API keys. A seat-signed HTTP body is covered by the unit test only. Enough here.

## Live check (after release, a day of GPT-6.2 use on 2.6.7)

In `~/.manta/request-fingerprints.jsonl`, GPT-6.2 primary lines: `inc` lines have a median `out.in` under ~3 k and `diff` not `system[0]`; full
lines have one `sys` hash. Reference today: GPT-6.3-astra, 116 `inc` lines, median 731.
