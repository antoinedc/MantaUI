# Brief B2 corpus gate: this box's kept records under the old and new cleanup rules (2026-12-22, read-only)

**Correction (2026-12-23, owner review).** The rows "folder already gone: window closed, record closed" were **not** true of the code replayed (`d8500fd3f8`): the replay assumed OpenCode answers an empty command list for a missing folder. The real one answers 404 `LocationNotFoundError` for a folder it doesn't have loaded, which was read as "still working" and asked again every 30 s. Fixed since; those rows hold for the fixed code, checked on real OpenCode 2.0.30 by `scripts/opencode-v2/task-cleanup.e2e.mjs` step 9 (session present and missing), not by a new replay of this box's records.

Every ended record not cleaned up and not superseded, replayed with the branch's code: real job store (read once), real git, /proc and tmux (read only); session and command-list reads were assumed idle and empty (the live OpenCode was not asked), commands are seen through /proc. Nothing was removed.

Still kept, and why: 8 have unsaved changes (B4's job); 2 folders are no git checkout any more (the hourly sweep reports them `not-a-worktree`; to be removed by hand); 1 has a result not yet delivered.

| record | ended as | recorded reason | old rules | new rules, first pass | folder |
|---|---|---|---|---|---|
| job_e1b6a4bf | done | not-a-worktree | kept until the 24 h sweep | KEPT: not-a-worktree | leasebot-needs-review-payment-emails-back-2 |
| job_3abc7a95 | done | not-a-worktree | kept until the 24 h sweep | KEPT: not-a-worktree | leasebot-needs-review-test-snapshot-never |
| job_56d28266 | never-started | kept | kept for ever (never retried) | window closed (no folder) | - |
| job_4db84656 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | envie-needs-tech-check-check-whether-t-5 |
| job_3b4d1594 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | ronda-needs-build-check-whether-freest |
| job_236ca70c | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | better-ui-needs-review-an-agent-pinned-to |
| job_04c0d8dc | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | better-ui-needs-build-worktree-gc-sweep-ma |
| job_00b2a5ea | failed | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | cantina-needs-build-full-suite-ratchet-s |
| job_78b90fb5 | failed | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-48-round-6-model-copies-text |
| job_d4d9e0c4 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | ronda-re-review-c2-fix-round-91dc2714b |
| job_d66c3206 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | better-ui-needs-build-agent-branch-pr-work |
| job_8d67065e | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | leasebot-needs-review-fs-run-sh-add-a-per |
| job_640f865a | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | better-ui-needs-build-docker-image-layers-2 |
| job_af86deca | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | ronda-needs-review-orphan-vm-sweep-one-2 |
| job_834ffe62 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | cantina-needs-build-deployment-citation-2 |
| 467d94ad | stopped | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | envie-triage-3-stale-ready-to-ship |
| job_5a39235a | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | ronda-needs-review-orphan-vm-sweep-one-3 |
| job_cb5909af | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | cantina-needs-build-s38-attest-test-canc |
| job_53250944 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-c3-r-reversal-fact-only-when-the |
| job_855c2693 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | cantina-needs-tech-check-agent-runtime-s |
| job_5e38b268 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | better-ui-needs-review-needs-you-may-miss |
| job_9bfc7702 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | better-ui-needs-build-most-of-the-13-2 |
| job_4f5f46b9 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | envie-needs-tech-check-location-checks |
| job_7258b208 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | envie-delta-review-235-build-2-round |
| job_9c64c44f | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | ronda-needs-build-edit-instruction-rou |
| job_e12b94e9 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | envie-needs-review-name-check-says-uns |
| job_e7c5ae53 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | envie-delta-review-brief-b-fix-round |
| job_263f6281 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | ronda-needs-build-opening-a-still-star |
| job_0d3e534f | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | better-ui-needs-build-shell-output-cap-tri |
| job_09b53b34 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | better-ui-needs-build-code-mode-never-appl |
| job_1a50cdd1 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | envie-needs-review-web-share-page-foun |
| job_315c57f7 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | envie-needs-claims-check-reconcile-lis |
| job_ab81ca64 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | envie-website-redesign-study-real-app |
| job_cf4d2722 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | envie-needs-build-website-mockup-round |
| job_7ce4bac9 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | better-ui-needs-review-request-tracking-re-2 |
| job_61ca62d3 | failed | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | envie-website-round-4-lo-fi-restaurant |
| job_e51f8447 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | cantina-54-round-3-legacy-input-test-thr |
| job_f425bbfa | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | ronda-84-fix-round-query-not-found |
| job_186e92c2 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | leasebot-owner-review-c9-owner-email-turn |
| job_956f5e03 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | envie-website-round-5-motion-redesign |
| job_0547705a | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | better-ui-needs-tech-check-spawn-helper-re-2 |
| job_0412ac47 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | better-ui-needs-build-14-server-tests-dele |
| job_ee41c380 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | envie-needs-build-website-round-5-moti |
| job_52968350 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | better-ui-needs-build-spawn-helper-report |
| job_271d969c | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | leasebot-needs-review-owner-review-c10a-a |
| job_c5657d7e | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | envie-needs-tech-check-google-details |
| 825dd2e1 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | cantina-53-port-re-run-full-cantina-chec |
| job_69d59a03 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | leasebot-needs-review-tenanture-classify |
| job_3163083d | done | (none) | kept until the 24 h sweep | KEPT: unsaved changes (1 files) | ronda-owner-review-145-part-1-a |
| job_e578afef | failed | (none) | kept until the 24 h sweep | KEPT: unsaved changes (22 files) | envie-build-deploy-the-new-homepage |
| job_7b508bc6 | failed | (none) | kept until the 24 h sweep | KEPT: unsaved changes (1 files) | leasebot-rules-saved-broader-than-the-man |
| job_8fa0019b | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | ronda-needs-build-restore-the-inputs-o |
| job_4ddec5db | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | better-ui-needs-build-polymarket-search-pr |
| job_1e0b222d | stopped | (none) | kept until the 24 h sweep | KEPT: unsaved changes (87 files) | leasebot-c12-round-2-merge-main-in |
| job_085f7a88 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | leasebot-owner-review-round-3-short-rule |
| job_494cc52b | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | leasebot-diagnose-c12-contact-replay-fail |
| job_bf168635 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | leasebot-needs-spec-manager-s-emailed-pin |
| job_73eeed68 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | better-ui-needs-build-inline-html-height-a |
| job_25a0c2f1 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | leasebot-needs-review-owner-review-round-3 |
| job_8cb66907 | stopped | (none) | kept until the 24 h sweep | KEPT: unsaved changes (1 files) | envie-reel-01-storyboard-static-shots |
| job_38b11102 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | better-ui-needs-review-inline-html-height |
| job_f2422dc5 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | leasebot-needs-review-i-completed-your-pr |
| job_7a6e377b | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | leasebot-needs-build-output-schema-regist |
| job_336e983c | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | cantina-needs-build-profile-builds-use-t-2 |
| job_0b55ab01 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | leasebot-needs-build-c12-reader-fix |
| job_1abdd7f8 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | leasebot-needs-tech-check-contact-reply-r |
| job_282225d6 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | leasebot-needs-review-owner-review-round-5 |
| job_43933441 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | better-ui-needs-review-inline-html-height-2 |
| job_f73c005a | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | better-ui-needs-review-built-in-websearch |
| job_cd12c69c | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | better-ui-needs-review-ready-a-pull-reques-2 |
| job_aa1b5ff4 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | leasebot-needs-build-contact-reader-accep |
| job_e57f75cc | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | leasebot-needs-review-rule-scope-round-4 |
| job_9272bb08 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | ronda-needs-tech-check-root-run-worksp |
| job_50157d86 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | leasebot-needs-build-typecheck-fails-on-m |
| job_eb41a52c | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | envie-needs-review-landing-fixed-pause |
| job_a54702e1 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | envie-needs-review-independent-review |
| job_6dcb918e | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | envie-needs-build-landing-shop-drawing |
| job_a92981d8 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | better-ui-117-rebase-resolve-index-mjs-con |
| job_2b9e624e | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | better-ui-72-kimi-rebase-pr-2019-onto |
| job_c62e1785 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-needs-review-lead-mail-fails-whe |
| job_baada52a | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-needs-review-269-build-branch-no |
| job_c2a9ce93 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-needs-build-lead-mail-fails-when-2 |
| job_ac9fa6e7 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | ronda-needs-build-berry-lockfile-repo |
| job_d6e3f534 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-needs-review-a-lead-email-that |
| job_8cae9b45 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | better-ui-needs-build-worktree-gc-can-forg |
| job_0efea920 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-needs-review-production-worker-i |
| job_3e444753 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-needs-review-an-inbound-email-wh |
| job_a585acee | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-needs-build-second-server-leaseb |
| job_6f3392f5 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-needs-review-stalled-out-jobs-ot |
| job_a7ae8380 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-needs-build-retry-a-failed-team |
| job_528e2fe9 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | ronda-needs-build-172-regression-app-f |
| job_8c4bf41b | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | better-ui-needs-tech-check-inline-html-hei-3 |
| job_a214a1ce | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-needs-build-stalled-out-jobs-oth-2 |
| job_b708f923 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | ronda-needs-review-install-package-sti |
| job_d528af9b | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-needs-review-stalled-out-jobs-ot-2 |
| job_b6624916 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | better-ui-needs-build-inline-html-height-a-9 |
| job_20822498 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-needs-review-rebuilding-the-test |
| job_4bf8e1fb | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-needs-review-image-only-or-link |
| job_822c2cfe | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-needs-review-a-lead-s-attached-u |
| job_a09b923a | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | leasebot-needs-build-manta-finished-tasks |
| job_750caaab | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | better-ui-needs-build-missing-test-restori |
| job_cd4b1975 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-needs-review-a-chat-reply-produc |
| job_8009d8d6 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | better-ui-needs-review-move-the-vendored-n |
| job_6524bce6 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | ronda-needs-build-install-package-miss-2 |
| job_252f9edb | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-needs-build-no-procedure-exists |
| job_044097bc | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-needs-review-lookup-data-copy-to |
| job_f307dc77 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | ronda-needs-build-workspace-repos-that |
| job_fa200737 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-needs-review-chat-stops-listenin |
| job_1f4bbe37 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-needs-review-deploy-db-dumps-kee |
| job_ece27bea | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | better-ui-needs-build-inline-html-height-2 |
| job_f55347f2 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-needs-review-archived-emails-tha |
| job_6a5c1677 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-needs-review-a-queued-or-parked |
| job_954f09e5 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-needs-build-replaying-held-mail |
| job_32913c8c | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | leasebot-needs-review-the-daily-email-say |
| job_735f441c | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | better-ui-needs-build-a-follow-up-to-a |
| job_7ee7078a | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | ronda-needs-tech-check-plug-n-play-app |
| job_8335fa5d | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-needs-review-one-send-with-an |
| job_b3a9a807 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | better-ui-owner-review-b1-request-tracking |
| job_a6b49fbe | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | better-ui-owner-review-b3-home-after-a |
| job_4ba0bafa | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | better-ui-needs-build-no-test-covers-two |
| job_26f33d76 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-needs-review-a-removed-contact-s |
| job_a9bf1d35 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | leasebot-needs-build-email-the-manager-wh |
| job_b201485f | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | better-ui-remove-finished-tasks-clean-work |
| job_b075226e | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | better-ui-needs-build-conversation-search |
| job_a61c8a45 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | better-ui-needs-review-backend-speed-check |
| job_29dc5cda | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | leasebot-needs-review-rollback-instructio |
| job_5825d0c8 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | leasebot-needs-build-html-only-lead-mail-2 |
| job_a9835012 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-needs-review-a-rent-reply-can |
| job_57c49abd | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | envie-list-notifications-brief-a-worke |
| job_fd777f17 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-needs-build-an-email-delivered-t |
| job_7387d1a3 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | better-ui-234-step-1-of-the-worktree |
| job_5cf9a63d | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | better-ui-needs-build-cache-meter-still-re |
| job_2698f1f7 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | ronda-needs-build-boot-install-ignores-3 |
| job_865d08d3 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-needs-tech-check-lead-emails-tha-2 |
| job_e3618433 | failed | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | better-ui-html-page-reader-compact-header |
| job_a3e4cfb5 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | better-ui-needs-build-264-wiring-tests-are |
| job_c5437656 | done | (none) | kept until the 24 h sweep | KEPT: unsaved changes (1 files) | ronda-needs-build-plug-n-play-app-unde |
| job_0675369b | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | better-ui-needs-build-handoff-sizing-and-f |
| job_02add192 | failed | (none) | kept until the 24 h sweep | KEPT: unsaved changes (3 files) | leasebot-needs-build-manager-can-be-told |
| job_2b2823d9 | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | leasebot-needs-review-manager-s-in-thread-4 |
| job_20a8f9a8 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | better-ui-needs-build-home-and-its-counts |
| job_a9c50bcc | done | (none) | kept until the 24 h sweep | folder already gone: window closed, record closed | cantina-42-port-the-p6-termtx-4-planner |
| job_89711019 | never-started | kept | kept for ever (never retried) | window closed (no folder) | - |
| job_abe8a037 | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | leasebot-needs-build-reconcile-public-pri |
| job_babc16a3 | done | dirty | kept; 14-day sweep removes with changes | folder already gone: window closed, record closed | envie-shared-links-on-enviemap-com-app |
| job_149ca78e | never-started | kept | kept for ever (never retried) | folder already gone: window closed, record closed | better-ui-review-html-page-reader-compact |
| job_c86e5924 | failed | dirty | kept; 14-day sweep removes with changes | folder already gone: window closed, record closed | better-ui-lighten-manta-server-what-fills |
| job_b809b2d3 | failed | dirty | kept; 14-day sweep removes with changes | folder already gone: window closed, record closed | better-ui-owner-review-unload-opencode-fol |
| job_61a288ef | failed | dirty | kept; 14-day sweep removes with changes | folder already gone: window closed, record closed | better-ui-fix-round-pr-2149-no-question |
| job_b35b55e7 | done | dirty | kept; 14-day sweep removes with changes | folder + window removed | leasebot-review-round-2-a-manager-s-answe |
| job_308dff86 | done | dirty | kept; 14-day sweep removes with changes | folder already gone: window closed, record closed | leasebot-owner-review-round-2-short-rent |
| job_cb982262 | failed | dirty | kept; 14-day sweep removes with changes | folder + window removed | envie-dish-reading-step-on-claude-haik |
| job_143f1e34 | failed | dirty | kept; 14-day sweep removes with changes | folder already gone: window closed, record closed | better-ui-fix-round-failed-tasks-brief-2 |
| job_c135412f | failed | dirty | kept; 14-day sweep removes with changes | KEPT: unsaved changes (1 files) | leasebot-finish-the-verdict-a-manager-s-a |
| job_c6d25c95 | done | dirty | kept; 14-day sweep removes with changes | folder already gone: window closed, record closed | better-ui-fix-round-failed-tasks-brief-2-2 |
| job_349d0227 | done | dirty | kept; 14-day sweep removes with changes | folder + window removed | better-ui-needs-build-inline-html-height-2-2 |
| job_1beb9707 | done | (none) | kept until the 24 h sweep | KEPT: result still being delivered | envie-google-maps-links-abroad-no-link |

Totals: {
 "finished: KEPT: not-a-worktree": 2,
 "never-started: window closed": 2,
 "never-started: folder already gone: window closed, record closed": 67,
 "finished: folder already gone: window closed, record closed": 74,
 "finished: KEPT: unsaved changes": 8,
 "finished: folder + window removed": 3,
 "finished: KEPT: result still being delivered": 1
} 
157 records
