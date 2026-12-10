# Release pipeline: tags, targets, how to cut a release

Read this on demand: release tags, which workflow a tag fires, how to cut a release. Moved out of the root AGENTS.md with the text unchanged.

## Release & CD pipeline — TAG-DRIVEN, one manual step

**THE MODEL: agents merge to `main` → a human pushes ONE git tag → the matching
release fires automatically.** Pushing the tag is the ONLY manual step. Every
target verifies itself after deploying and fails RED if the result is stale /
down, so "merged but never deployed" (the bug that left BET-174's
`llms-install.md` 404 on prod for days) can't hide.

**CRITICAL DISTINCTION: "done" in Multica ≠ deployed.** `multica-close-on-merge.yml`
flips an issue to `done` the moment its PR merges to `main` — that says NOTHING
about whether it reached prod. Merging is necessary but NOT sufficient; the
deploy is the tag push. If someone reports "issue X is done but not live", the
fix is almost always "it was merged but no release tag was pushed" — check the
live URL / TestFlight against `main`, then push the right tag.

<!-- from "## Release & CD pipeline — TAG-DRIVEN, one manual step" -->

### The six release targets (each its own tag prefix)

| Tag prefix | Target | Runner | What fires | Config |
|---|---|---|---|---|
| `ios-v*` | iOS app → TestFlight | Codemagic `mac_mini_m2` | build + sign + notarize `.ipa` → TestFlight | `codemagic.yaml` `ios-testflight` |
| `mac-v*` | macOS desktop → DMG | Codemagic `mac_mini_m2` | build + Developer ID sign → DMG → publish to `mantaui.com` | `codemagic.yaml` `mac-desktop` |
| `win-v*` | Windows desktop → NSIS installer on a **GitHub Release** (not mantaui.com) | GitHub-hosted (`windows-latest`) | build `.exe` + `latest.yml`, attach the `.exe` to a prerelease on the tag | `.github/workflows/windows-desktop-build.yml` |
| `web-v*` | marketing site + install assets | GitHub-hosted (`ubuntu-latest`) | scp `website/` + `install.sh` + `llms-install.md` → prod webroot (via `PROD_SSH_KEY` secret), verify | `.github/workflows/website-deploy.yml` |
| `server-v*` | Linux box server tarball(s) → `mantaui.com/releases` | GitHub-hosted (`ubuntu-latest` x64 + `ubuntu-24.04-arm` matrix + `ubuntu-latest` publish) | build x64 + arm64 tarballs natively, merge the two per-arch sidecars via `scripts/release/merge-manifest.mjs`, scp both tarballs + the combined manifest to prod (via `PROD_SSH_KEY` secret), verify both arches (200 + sha256 drift) | `.github/workflows/server-tarball-deploy.yml` |
| `relay-v*` | ~~relay service~~ (deprecated 2026-07; replaced by direct mode) | n/a | n/a | `.github/workflows/relay-deploy.yml` (deleted in BET-204) |
| `gateway-v*` | push gateway service (APNs + DNS automation) | GitHub-hosted (`ubuntu-latest`) | `git pull /opt/manta` + restart `manta-gateway` (via `PROD_SSH_KEY` secret), health-poll `/healthz` | `.github/workflows/gateway-deploy.yml` |

Tag-pattern filtering means only the matching workflow runs — an `ios-v*` tag
never triggers a mac/web/gateway deploy and vice-versa. All targets live in
the ONE monorepo; the tag prefix is what routes.

**How to cut a release (all targets):**
```
# iOS — bump MARKETING_VERSION in project.pbxproj first, merge, then:
git tag ios-v1.0.8 && git push origin ios-v1.0.8
# (the ios-release-tag.yml workflow also AUTO-tags ios-v<MARKETING_VERSION> on
#  merge to main, so iOS often needs no manual tag — just the version bump.)

# Desktop — bump package.json version if you want, then:
git tag mac-v0.0.2 && git push origin mac-v0.0.2

# Windows desktop — bump package.json version if you want, then tag. The tag
# publishes a PRERELEASE on GitHub with the .exe attached; nothing reaches
# mantaui.com. (workflow_dispatch also works, but produces only an artifact.)
git tag win-v0.0.13 && git push origin win-v0.0.13

# Website / install.sh / llms-install.md:
git tag web-v2 && git push origin web-v2

# Linux box server tarballs (x64 + arm64):
git tag server-v1 && git push origin server-v1

# Push gateway (only when the gateway service code changed — APNs, DNS, store):
git tag gateway-v2 && git push origin gateway-v2
```
`web-v1` / `relay-v1` are already used (bring-up tests for the now-deprecated
relay) — real releases bump the number. Codemagic builds can ALSO be triggered
by API without a tag (see the iOS section's "Triggering a release" for the
`curl` + `CODEMAGIC_API_KEY` recipe) — useful for re-running a build without a
version bump.

**PUSH RELEASE TAGS ONE AT A TIME — NEVER MORE THAN THREE IN ONE PUSH.**
GitHub silently drops the `push` event when a single push creates **more than
three tags**: the refs are created, `git push` prints `[new tag]` for each, and
**not one workflow runs**. Nothing anywhere reports an error — the only symptom
is that `gh run list --workflow <target>.yml` shows no run for the new tag. This
bit the 2026-07-28 release: `git push origin mac-v0.0.17 win-v0.0.15 server-v10
web-v16` created all four tags and triggered zero deploys (Codemagic's own tag
webhook was suppressed for the mac tag too, so it is not Actions-specific).

A re-push of an already-existing tag is a no-op and fires nothing, so recovery
is **delete the remote tag, then push it again alone**:

```
git push origin :refs/tags/<tag>   # delete remote
git push origin <tag>              # re-push alone → event fires
```

Push each release tag in its own `git push`, and confirm each one actually
started a run before pushing the next:
`gh run list --workflow <target>.yml --limit 1`.

