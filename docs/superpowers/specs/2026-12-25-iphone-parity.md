# iPhone parity with desktop: build spec (25 Dec 2026)

**Status: version 3, waiting for the user's approval.** Mockup: `docs/screens/iphone-parity/mockup.html`. Base: main `8a09355876`; the user's phone runs `092b650215`. For the version after 1.5.0.

**Problem.** On the phone the user can't see how to reach Manta, can't see what waits or what happened, can't open a mockup, and reads a noisier conversation than on the desktop.
**Rule.** Same decisions and words as the desktop, in native iPhone patterns. No control beyond the mockup. If one seems needed, stop and ask.

**Decisions by the user (1–3 on version 1, 4–6 on version 2)**
1. Manta on Home: no second entry; a button or a line would repeat the "Ask or tell Manta" bar. The bar itself has to say what it opens.
2. Bottom icons: Liquid Glass, only on the project page.
3. Trust mode, Handoff, Secrets, Webhooks and Scheduled tasks: in the header menu. The text box keeps its paperclip.
4. No "Tell Manta about <project>" line. The project's conversation is where you write or talk to it.
5. Bottom icons: icons that expand to text, not icons with permanent names. Which form is still open (section 5).
6. Home's bar with "Opens your conversation": no note on it, so accepted.

## 1. Parity
| Item | Desktop | iPhone today | Change | Brief |
|---|---|---|---|---|
| Reach Manta | "Manta" in the sidebar | Tap the bar's text; nothing says so | The bar on Home gets a second line, "Opens your conversation", and opens it ready to read | P2 |
| Project sections | Pages of the project | List at the bottom of the page | Four floating glass icons that expand to their name: Conversation, Artifacts, Sessions, Files. Only on the project page | P2 |
| Write or talk to a project | In its conversation | "Tell Manta about X" bar on the project page, its Sessions and its Artifacts | Bar removed on all three; open Conversation | P2 |
| Waiting for a free slot | One counted row | Not shown | One line, opens a sheet with the tasks by name | P3 |
| Next | Rows | Not shown | One line, opens a sheet | P3 |
| Earlier | Rows, 3 periods | A summary, not tappable | One line, opens a sheet | P3 |
| Task panel | Panel | None | Sheet; Now rows open it too | P3 |
| Files | File explorer, read-only | None | Folder screens, search, viewer | P6 |
| Page artifacts | Open in the app | Safari gets 403 | Viewer inside the app, with versions | **P1** |
| Git row | Branch, checks, PR on ordinary chats | Same | Removed on the phone (asked for) | **P2** |
| "View previous", Previous sessions | Gone, except old branches | Gone on new boxes (#2374) | Remove the menu entry | P2 |
| One conversation after a handoff, "Show message" | Yes | **Done** (#2374, #2376) | None | – |
| Handoff rows, paused text box | Thin rows | "Handoff prompt" card | Rows of the approved handoff design | I2 |
| Header menu | 4 entries; 1 for Manta and project conversations | Up to 13 | The desktop's entries first, then the chat's settings; four entries go | P2 |
| Steps | One line per finished reply | One line per batch of tools | One line per reply | P4 |
| Task chips | Pill in the reply | None | Pill, opens the task sheet | P4 |
| Artifact card in chat | Card under its reply | None | Card | P5 |
| Routine created / updated | Card | A tool line | Card, opens a read-only routine sheet | P5 |
| Long sent messages, grouped background updates | Yes | **Done** | None | – |

**Left on the desktop:** files beside the chat (one thing at a time); routine list and editing (only the card was asked for); an artifact's Context panel (left out in the approved iPhone design); Share link and notes on a page (step A6 of the iPhone spec, which will reuse P1's viewer).

**Lost with the git row:** opening and merging a pull request, seeing checks, Connect GitHub. Merge questions still arrive in Needs you.

## 2. States
| State | Behaviour |
|---|---|
| Empty | A line with nothing behind it isn't drawn. "This folder is empty." · "No file matches "x"." · "No runs yet." |
| Loading | Keep the last content; the spinner only when there is none. The sheet opens at once and loads inside |
| Error | One sentence and Try again. A refused action shows the box's own sentence; typed text stays |
| Offline | Home and project: the existing notice, cached content, actions disabled. Files, page: "can't be reached" and Try again |
| Old box | No `work-reads-1`: today's screens. `next` missing: no Next or Waiting line. No `fs:list` (unknown channel): "Update your box to browse files." No `handoff-thread-1`: today's previous-session behaviour stays |
| Large text | Rows grow and wrap; nothing is cut but one-line pills and nav titles. An icon's name grows one step above default, then stops; at accessibility sizes, holding an icon shows the system's large-content viewer. The bar's two lines wrap |
| Reduce Transparency, Increase Contrast | The system makes the glass frostier, or gives it a contrasting border; labels stay readable. No code of ours |
| VoiceOver | Each row is one element: title, state word, detail, time. Pills say "Task, title, running". Bottom icons = four buttons that always read their name, expanded or not; one double tap opens. Home's bar = one button, "Ask or tell Manta, opens your conversation". Focus returns to what opened a sheet |
| Reduced motion | The breathing logo is still. A bottom icon's name fades in; the pill changes width without a spring |
| Bottom icons | Rest: four icons. Finger down or keyboard focus: that icon opens to icon + name. Lift: the section opens. Slide off: it closes, nothing opens. First time: all four show their name, two per row, until one has been opened |
| Recording an answer ("Say something else") | The recording bar, and any recording still waiting, show above the icons and leave when done. Nothing shows there otherwise |

## 3. Acceptance
1. A page artifact opens inside the app from Ready, Artifacts and a chat card, on Wi-Fi and through the tunnel. Safari never opens for one. The page has no network access, no box token and no way to navigate the app.
2. Home has one way to Manta's conversation: the bar. Tapping its text shows the latest messages with the keyboard down; nothing has to be sent. The bar says "Opens your conversation" at every text size.
3. Every task in Now, Next, Waiting, Earlier and in a chip opens the same task sheet. The words equal the desktop's (shared fixtures).
4. Waiting lists the queued tasks by name. If the count is higher than the rows sent, the last line says "and N more".
5. Failed task: only the actions the box lists. Drop asks first.
6. A finished reply has at most one steps line. A running reply shows only the working line.
7. The bottom icons are on the project page and nowhere else. They are glass, content passes under them, and the last row scrolls fully clear of them at every text size, also in the first-time form. They stay readable with Reduce Transparency and Increase Contrast on.
7a. One tap opens a section, with no wait for the animation. Holding an icon shows its name; sliding off opens nothing. The expanded pill stays under the finger and inside the screen on the smallest supported iPhone.
7b. No "Tell Manta about X" on the project page, its Sessions or its Artifacts, in any state. "Say something else" still records and sends from the project page, and a recording already waiting there is still shown and can be sent or discarded.
8. Header menu of an ordinary chat, in order: Fork session, Compact context, Clear session, Delete session; Scheduled tasks, Secrets, Webhooks; Trust mode, Handoff. The paperclip offers what it offers today.
9. No branch, checks, PR or "Connect GitHub" in a conversation. No "Previous sessions" when the box has `handoff-thread-1`.
10. Files never writes. A binary or too large file says so and offers Share.
11. All of it works in light, dark, the largest accessibility size and VoiceOver, on the smallest supported iPhone.

## 4. Briefs for @dev, in build order
**No box work**, except that I2 waits for B2 of the handoff spec. Read `mobile/native/AGENTS.md` first. Each brief is its own PR; add tests beside the existing ones.

**P1 · Pages open in the app (small, ship first).** Full-screen viewer: Done, title, version menu (`v3`). Cause today: the app passes `/artifact-pages/<id>` to Safari, and the box refuses a top-level document. Load the HTML from the paired address with the app's own request, then show it with the `WidgetWebView` pattern. Keep the page's CSP and sandbox: no box token inside, no shared cookies, block navigation; https links open in Safari after a tap. States: opening, expired (no Try again), offline. Used by Ready, Artifacts, Search and notification taps.

**P2 · Home's bar says what it opens, glass icons, shorter menu (small, ship second).**
- *Bar on Home (`TalkDock`, Manta target only).* Today a tap on its text already opens Manta's conversation, but with the keyboard up over half of it, and nothing says so. Add a second small line, "Opens your conversation", inside the same button; the first line goes from placeholder grey to the text colour. Home passes the existing `openConversation` action as the tap instead of `typeToConversation`, so the keyboard stays down. The mic and recording states don't change.
- *No bar on a project.* The project page, and a project's Sessions and Artifacts lists, no longer show it. On the project page keep `TalkDock` mounted without its idle bar: it still records "Say something else" and shows errors, waiting recordings and the answer sheet. On the two lists remove it; their waiting recordings share the project's key, so they show on the project page. The Artifacts list opened from Home (no project) keeps Manta's bar.
- *Bottom icons, recommended form.* Replace "In this project"; three until P6 adds Files. `GlassEffectContainer(spacing: 8)` around a centred `HStack(spacing: 8)` of four `Button`s. Each: icon, plus its name when expanded, `.glassEffect(.regular.interactive(), in: .capsule)` and `.glassEffectID(section, in: namespace)`. Expansion comes from a `ButtonStyle` reading `configuration.isPressed` (and focus), animated with `.bouncy`; no gesture of our own, so tap, slide-off, VoiceOver and Voice Control stay the system's. Keep the icon expanded until the push has started. Each button is at least 54 pt; `.accessibilityLabel(name)` always.
- *First time.* The same buttons, all expanded, two per row. One stored flag per phone, set when a section is opened from them; the glass IDs morph them into the row. When P6 adds Files, show the names once more.
- *Mounting.* `.safeAreaBar(edge: .bottom)` in place of today's `safeAreaInset`: it insets the content and adds the system's edge fade. No background of our own.
- *If the user picks Apple's standard instead.* `ToolbarItemGroup(placement: .bottomBar)` with four `Button`s using `Label(name, systemImage:)`. The system draws one glass group with icons only. No first-time form, no flag, no custom glass.
- *Why not `TabView`.* Apple wants a tab bar for an app's top-level sections, with names, visible in every section. These four are links that open screens from one page: none is ever "selected", minimizing on scroll would fold to a selected tab that doesn't exist, and in a conversation the bar would compete with the text box.
- *Fallback.* Older iOS: none needed, the app's minimum is iOS 26.0, where these APIs start. Reduce Transparency, Increase Contrast and Reduce Motion: the system adapts `.regular` glass by itself; don't replace it by hand, check it on a device.
- *Header menu.* The existing `ChatOverflowSheet`, in three groups: Fork session, Compact context, Clear session, Delete session · Scheduled tasks, Secrets, Webhooks · Trust mode, Handoff. Manta and project conversations follow the desktop's rule: "Summarize earlier messages now", then Scheduled tasks and Webhooks only when there are any; no Secrets, Trust mode or Handoff. The sheets behind the rows and the confirmations stay; a read-only job keeps today's rules. Out: Previous sessions (kept on a box without `handoff-thread-1`), Artifacts, Rename (touch and hold in Sessions), "Show reasoning & full output" (stays in the Activity sheet).
- *Git row.* Remove it; keep the context strip.

**P3 · Waiting, Next, Earlier, task sheet (medium).** Decode `next` from `work:project`; read `work:activity` for Earlier and `work:item` for the task. Waiting = `queued` rows with `queuedFor: "slot"`, its count from the `slots` wait; Next = the other rows. Earlier: the 3 periods, newest first. Port the words from `projectView.ts` and `taskPanelView.ts` with shared fixtures. Failed: `work:resume`, `work:run-again`, `work:drop`, Reconnect as the box lists them. The task's session opens in the existing chat screen.

**P4 · Quieter replies (medium, after P3).** Port `stepSummary.ts` and `taskLines.ts` with their fixtures. One steps line after a finished reply's last message, opening the existing Activity sheet for the whole reply. Tasks as pills, live through the existing job updates, opening P3's sheet. A pill stays one line. Keep rows memoised and heights stable: read the transcript crash history first.

**P5 · Cards in the reply (medium, after P1; can run beside P4 only if one PR owns the transcript mapper).** Artifact card: port `artifactMatch.ts`; reuse the existing artifact row and its one button. Routine card for create and update: name, When, Folder, Tell you, Starts knowing; Open routine and Run now. The routine sheet reads `routines:get`: schedule, folder, tell you, model, instructions, runs, Run now. Deleted routine: the card stays, its buttons go.

**P6 · Files (medium, independent).** `fs:list`, `fs:git-status`, `opencode:find-files` (already in the client), `/api/peek` (existing `peekFile`). One folder per screen, folders first, M / A marks, pull to refresh. Viewer: text with line numbers, Markdown rendered, images; other types through the existing preview. Copy and Share. Adds the fourth icon.

**I2 · Handoff rows and pause (medium).** Unchanged from `2026-12-25-handoff-one-conversation.md`; starts when B2 is merged. Words and states are in the mockup.

P1, P2, P3 and P6 can run in parallel; P2 and P3 both touch the project page, so the second one rebases. Existing briefs A1–A6 don't change.

## 5. Open choices
1. Which bottom icons? Marked `bottom-icons` in the mockup, with a switch above the phone. **Icons that expand (recommended):** you can always find out what an icon is, and a tap still opens it at once. **Apple's standard:** the least to build and maintain, but Artifacts and Sessions have no icon everyone knows, and nothing on screen names them.

Assumption: "remove tell manta line" also covers a project's Sessions and Artifacts lists, which have the same bar. Said in the mockup under "How I read your message".

Not proposed as scope, needs the user's OK: removing Switch session and Search from the chat header.

## 6. What Apple recommends (read 25 Dec 2026)
- [Tab bars](https://developer.apple.com/design/human-interface-guidelines/tab-bars): for moving between an app's sections, not for actions; include labels; keep it visible in every section. Only visionOS rests as icons and reveals the names, when looked at.
- [Toolbars](https://developer.apple.com/design/human-interface-guidelines/toolbars): for the current view; familiar symbols without text, but "Don't make people guess or experiment to figure out what a toolbar item does."
- [Get to know the new design system, WWDC25](https://developer.apple.com/videos/play/wwdc2025/356/): with no clear symbol, a text label is the better choice.
- [Applying Liquid Glass to custom views](https://developer.apple.com/documentation/swiftui/applying-liquid-glass-to-custom-views), [`glassEffectID`](https://developer.apple.com/documentation/swiftui/view/glasseffectid(_:in:)), [Materials](https://developer.apple.com/design/human-interface-guidelines/materials): custom glass can morph, and should be used sparingly.
- [`TabBarMinimizeBehavior`](https://developer.apple.com/documentation/swiftui/tabbarminimizebehavior), "Adopting Liquid Glass", `safeAreaBar`: iOS 26.0+.
