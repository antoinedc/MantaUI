# Fix design: only the owner can create release tags (2026-12-24)
Item #441. Reviewed: main @ e332a9fe, and the repository's GitHub settings through the public API on 24 Dec.
**Choice: two tag rules on GitHub.** One locks every release tag that a person pushes. The other stops iOS tags being moved or deleted, but leaves their creation open, because the automatic iOS release needs it.

## Problem and root cause
- **CONFIRMED: no tag rule exists.** The only ruleset is `main` (id 19571599), and it covers branches only. Any login with write access can create, move or delete a release tag.
- Six tag families start something: `server`, `mac`, `win` (with `win-staging`), `web`, `gateway`, `ios`. The item names three; `web` and `gateway` also reach production.
- **The urgency has gone.** Decision 1 of the 23 Dec worker plan (`docs/proposals/2026-12-23-manta-workers-rev3.md`) says a machine gets no GitHub login. Checked on this task's own machine: the remote has no address and `gh` is signed out. Manta's publish tool only pushes to a branch (`src/server/agentPublish.mjs:300`), never a tag.
- It is still worth doing: it takes minutes, and it covers any other account or app with write access.

## What the rule does not do
**It can't tell the owner from an agent using the owner's login.** GitHub sees one person. The latest runs of all five person-pushed release workflows were started by `antoinedc`. The rule protects against a sandbox only if the sandbox has a different identity.

If a machine is ever given a GitHub login, all of these must hold first:
1. It is a GitHub App token limited to this repository, never the owner's token.
2. It has contents and pull-request rights only: no Actions, workflows or administration. With Actions rights it could start the server, website or gateway deploy by hand, without a tag.
3. The production key and the Codemagic key sit in a tag-limited Environment (filed separately).
4. Creation of iOS tags is closed too (filed separately).

## Options
| Option | Right on the case and its neighbours | Cost | Verdict |
|---|---|---|---|
| One rule on all six families, owner only | Breaks the automatic iOS release: it creates its tag as GitHub Actions, which can't be exempted on a personal account (error 422, reported by several repositories in 2026) | minutes | No |
| **Two rules, iOS creation left open** | Closes five families fully; iOS tags can't be moved or deleted | minutes, free on a public repository | **Chosen** |
| Approval click on every release | Also stops misuse of the owner's login | a new step in every release | Not proposed: not approved by the user |
| Environment for the release keys only | Stops a branch's own workflow reading the keys, but not a tag push | about half a day, plus re-entering the keys | Complement, filed separately |

## Build brief
**Apply (the lead, with the owner's GitHub login on the box, as for #129; a task machine can't).** From this branch:
```
gh api -X POST repos/antoinedc/MantaUI/rulesets --input docs/reviews/evidence/441/release-tags.json
gh api -X POST repos/antoinedc/MantaUI/rulesets --input docs/reviews/evidence/441/ios-tags.json
```
Bypass is the repository admin role (id 5). On a personal repository that is the owner only. GitHub doesn't document the id, so check that the settings page shows "Repository admin". **Id 4 would be everyone with write access.**

**Check, in this order:**
1. `gh api 'repos/antoinedc/MantaUI/rulesets?targets=tag'` lists both rules as active.
2. As the owner, push a tag `rule-probe-v1`. No workflow listens to that name. The push succeeds, and `gh api 'repos/antoinedc/MantaUI/rulesets/rule-suites?ref=refs/tags/rule-probe-v1'` shows a **bypass**: the rule matched and only the exemption let it through. Delete the tag.
3. If a second account has write access, the same push from it is refused. **Never test with a real release name**: if the rule failed, it would ship.
4. Next real release: the owner's tags go through as before. Next iOS version bump: its tag is still created automatically.

**Then @dev (small, docs only):** in `docs/repo-notes/release-pipeline.md`, say who can create which tags, why iOS differs, and that the two JSON files are the source of the rules. Merge only after check 2 passes.

- Out of bounds: the `main` rule, any workflow file, any approval step.
- Undo: delete the two rules; nothing else depends on them.
- Size: small.
- On return: send the output of checks 1 and 2 to @tech-lead.

## Decisions for the user
None needed to apply this. For information: releases that Manta pushes with your login keep working, and are not restricted by this rule.

## Sources (read 24 Dec 2026)
- GitHub docs, available rules: "only users with bypass permissions can create branches or tags whose name matches the pattern you specify".
- GitHub docs, creating rulesets: free on public repositories; `*` doesn't match `/`, hence the second pattern per family.
- github.com/firemanxbr/omarchy-pool/issues/351: the 422 refusal on a user-owned repository.
- github.com/github/rest-api-description/issues/7111: role ids maintain 2, write 4, admin 5.

## Unverified
- Who has write access today, and which exemptions the `main` rule has: neither is readable without the owner's login.
- The rules were not applied or tested against GitHub: this task has no GitHub login.
- That the iOS automatic tag is refused by a creation rule here: inferred from the reports above, not tried.
