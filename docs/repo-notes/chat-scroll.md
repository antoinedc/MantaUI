# Transcript pin-to-bottom (follow state)

Read this on demand: transcript scrolling, jump-to-latest, Virtuoso. Moved out of the root AGENTS.md with the text unchanged.

<!-- from "## Patterns worth knowing" -->

- **Chat transcript pin-to-bottom — one explicit "following" state, not
  derived from the live scroll position (BET-933).** BET-679 moved the
  transcript to react-virtuoso; the v1–v4 hand-rolled machinery
  (`pinnedToBottom`, `prevScrollHeight`, `wasAtBottomBeforeCommit`,
  `classifyScrollForPin`) is gone. This issue removed Virtuoso's
  `followOutput` / `atBottomStateChange` / `atBottomThreshold` because
  `followOutput` reacts only to item-COUNT changes and therefore missed
  every height change (tool cards as their output streams, streaming text,
  the Footer's working indicator), silently detaching the transcript
  mid-turn with no user input — and staying detached for the rest of the
  turn.

  The replacement is one explicit follow state owned by ChatPanel
  (`followingRef` + its render mirror), turned OFF only by a scroll gesture
  that moves UP (`classifyFollowOnScroll`, threshold in
  `FOLLOW_THRESHOLD_PX`), and one auto-follow trigger
  (`totalListHeightChanged` → `scrollElementToTail`). Content growth fires
  no scroll event, so it can never flip the state.

  **State the invariant plainly, because five generations of this code have
  now got it wrong: never derive "should we follow" from "is the scroller
  at the bottom". Content growing under the user changes the latter and
  must not change the former.**

  **A scroll event is not a user gesture either — that was generation six.**
  A `scroll` event with a lower `scrollTop` was read as "the user dragged
  up", but react-virtuoso writes to the scroller itself: its *upward
  scrolling compensation* fires whenever a row above the viewport is
  re-measured (plus the unshift/`deviation` corrections). A tool card
  landing mid-turn re-measures its row, Virtuoso compensates, and the
  transcript detached with no user input at all — the "every tool call
  bounces me out and I have to click jump-to-latest" report. So the two
  signals are now separate: WHERE the scroller is (the scroll event) and
  WHETHER the user put it there. `classifyFollowOnScroll` takes a
  `userIntent` argument and only returns `false` when both agree; intent is
  a short window (`USER_SCROLL_INTENT_WINDOW_MS`) refreshed by wheel /
  touch / keydown on the scroller, plus a held-pointer flag. Landing within
  `FOLLOW_THRESHOLD_PX` of the bottom still re-attaches unconditionally.

  **Generation seven: an upward gesture stops the follow at once, and "the
  bottom" means the bottom.** While text streams, the follow writes
  `scrollTop = scrollHeight` between a wheel event and the scroll it causes,
  so the gesture's own scroll arrived back at the tail and read as "at the
  bottom" — and the old 64px re-attach band meant a slow trackpad scroll's
  first few-px step re-attached anyway. Together: scrolling up while text
  streamed was impossible. Now a wheel-up / PageUp / ArrowUp / Home / upward
  touch drag on a scrollable transcript calls `setFollowing(false)` from the
  input event itself (`isUpwardScrollGesture`), and `FOLLOW_THRESHOLD_PX` is a
  2px rounding allowance: the transcript auto-follows ONLY when it is all the
  way down.

  **Pointer intent is "a button is held", NOT "the press landed on the
  scrollbar" — the geometric test is a no-op on the primary platform.** The
  obvious discriminator is `clientX > left + clientWidth` (the gutter the
  scrollbar reserves). That works with classic scrollbars and never fires
  under **overlay** scrollbars, the macOS default, where the bar is painted
  OVER the content and `clientWidth` is the full border-box width — so a
  Mac user could not detach by dragging the scrollbar at all, while Windows
  could. Measured in headed Chromium (the probe is worth re-running before
  changing this): classic reports `clientWidth` 385 / `offsetWidth` 400,
  overlay reports 400 / 400, and BOTH dispatch `pointerdown` to the scroller
  at the same `clientX`. In the same run every scroll of a thumb drag fired
  with the button held and a plain content click fired none — so the button
  state separates them in both modes. A press that never scrolled earns
  nothing on release (`releaseUserScrollIntent`), which is what stops a
  tool-card click from vouching for the compensation its own expansion
  causes; a press that DID scroll earns the normal window, covering a quick
  track click whose scrolls land after the release.

  Two consequences worth knowing before editing this:
  - **A programmatic scroll away from the tail must now detach EXPLICITLY.**
    `scrollToMessage` (the artifacts / ⌘F deep-link jump) calls
    `setFollowing(false)` itself; it used to rely on the resulting scroll-up
    being mistaken for a gesture, which is exactly the mistake being fixed.
  - **`stickToTail` writes twice, across a frame.** Virtuoso publishes
    `totalListHeightChanged` synchronously inside the ResizeObserver tick,
    while the list padding carrying part of that height is React state that
    lands on a later commit — so the first write can read a pre-growth
    `scrollHeight` and park short of the tail. The rAF write lands on the
    real one. Both are guarded on the follow state.

  Note the tail scroll is `scrollTop = scrollHeight`, not
  `scrollToIndex({ index: "LAST" })`, because the Footer renders below the
  last item.

