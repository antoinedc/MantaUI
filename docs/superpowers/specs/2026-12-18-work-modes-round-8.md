# Work modes, round 8: every screen accounted for, and Settings

Date: 2026-12-18 · Status: **proposal, design only** · Follows round 7 (7b–7f)
Mockup: `docs/superpowers/specs/work-modes/r7/app.html`, edited in place. Open `#settings`: Accounts, Models, Background work and Sessions are drawn in full. The other sections use the same row pattern.

**Also this round:** the "New" label on unopened artifacts is gone. An unopened artifact keeps only its bold title, and opening, copying or downloading it returns the title to regular weight.

## 1. Inventory of today's screens

Read from `src/renderer/` (App, Sidebar, Settings and its cards, agents/, explorer/, routines, onboarding, cards) and the iOS client in `mobile/native`.

**Categories:**
- **None:** no change.
- **Restyle:** new look only; same content and behaviour.
- **Adapt:** moves into the new navigation or model.
- **Redesign:** new design work. "done" means drawn in rounds 1–8; "to do" means not yet.

| # | Screen / panel (today's files) | Category | What happens |
|---|---|---|---|
| 1 | Sidebar (`Sidebar`, `AgentsSection`, `WorkspaceRow`, `SessionRow`) | Adapt · done | Home, Manta, Projects (+), Team, Artifacts, Schedules, Settings; sessions leave the sidebar |
| 2 | Fleet (`FleetPage`, `FleetProjects`, `FleetRows`, `FleetDetails`) | Redesign · done | Folded into Home cards and the project Overview |
| 3 | Needs you page (`NeedsYou`, `ViewItemDialog`) | Adapt · done | Folded into Home, the project page and the sidebar badges; View item becomes the task panel |
| 4 | Topics UI (status bar, chips, All topics, outcome card, Move menu) | Removed | Topics retired (round 1) |
| 5 | Home | Redesign · done | Needs you, Ready for you, project cards with 24-hour strip |
| 6 | Project Overview (status, Needs you, Ready, Activity) | Redesign · done | New screen |
| 7 | Task side panel (`TaskSidePanel`, `StopTaskDialog`) | Adapt · done | One panel for every Activity row, with the model |
| 8 | Conversation transcript (`ChatPanel`, `Transcript`, `MessageBubble`, `ToolCall`/`ToolGroup`/`ToolCard`, subagent rendering) | Adapt · done | Bare replies, status lines, inline "N steps" |
| 9 | Run / job cards in chat (`BackgroundCards`, `ChatTaskCards`, `TaskCard`, `BackgroundStatusLine`) | Adapt · done | Become status lines plus the task panel |
| 10 | Question card in chat (`Cards.QuestionCard`), `PendingMessagesCard` | Restyle | Same pattern as the decision card |
| 11 | Plan mode card and plan page, handoff cards (`HandoffParts`) | Restyle | |
| 12 | Architect proposals and trials (`AgentChangeCard`, `ArchitectChanges`, `TrialParts`) | Adapt · done | Team "Waiting for your click" and the agent's History tab |
| 13 | Composer (`InputArea`, `ComposerParts`, `ModelPicker`, `EffortMenu`, `VoiceNote`, `SlashComposerParts`) | Restyle · done | Feature for feature; topic chips removed |
| 14 | Conversation Artifacts panel (`ArtifactsPanel`, `ArtifactPreview`, `ReviewPane`) | Adapt | Pasted links, images and plans stay; sent files and hosted pages move to Artifacts |
| 15 | Artifacts (project tab and global screen) | Redesign · done | New (round 7) |
| 16 | Session header (branch chip, context bar, fork / compact / clear / delete, Chat ↔ Terminal) | Restyle | |
| 17 | Project **Sessions** tab (other chats, agent sessions, terminals; new session or terminal) | Redesign · to do | Only a table is drawn; rows, actions and running states need design |
| 18 | Terminal (`Terminal`, xterm) | None | Chrome restyle only |
| 19 | File explorer (`ExplorerPanel`, tree, viewer, quick open, `CodeViewer`) | Restyle | Tab renamed "File explorer" |
| 20 | Search palette (⌘K), `InboxPalette` | Restyle | No sidebar row; shortcut only |
| 21 | New project (`NewSessionScreen`, `FolderPickerModal`, `CloneFromGitHub`) | Restyle · done | Entry moved to "+" next to Projects |
| 22 | Agent pages (`AgentProfile` and tabs: Overview, Conversations, Skills, Seats, Learned, History, Research, Settings; `AgentRefresh`) | Adapt · done | "Past conversations" is read-only; "Update Dev…" |
| 23 | Team list | Redesign · done | New (round 6) |
| 24 | Manta conversation (lead row, newest three, new conversation) | Adapt · done | Sidebar "Manta" |
| 25 | Routines → **Schedules** (`RoutinesRoot`, `RoutinesPane`, `RoutineDetail`, `RoutineEditor`, `RoutineRunView`, `RoutineComposer`, `RoutinesFilters`, `ConvertToRoutineModal`) | Adapt · to do | Rename; run reports become **Report artifacts** of their project; a routine's question goes to Needs you; list and detail are a restyle |
| 26 | Settings shell and sections: General, Box, Sessions (with Agents autonomy), Knowledge, Research sources, Files, Extensions, Secrets, Voice (`Settings`, `SettingsRow`, `KnowledgeCard`, `ResearchSourcesCard`, `SecretsSettings`, `AutonomyCard`) | Restyle · done (pattern) | Same sections, groups and settings |
| 27 | Settings → Accounts (`AccountsCard`, `SeatsPanel`, `AddSeatFlow`, `ResignSeatFlow`, `SeatSignIn`, `ConnectProvider`, `CustomProviderForm`, `ModelChecklist`, `ModelPriceForm`) | Restyle · done | §2 |
| 28 | Settings → Models (`ModelsCard`, `ModelLedgerCard`, `OptimizerCard`, `ModelsWeCouldntIdentify`) and Background work (`BackgroundWorkCard`) | Restyle · done | §2 |
| 29 | Usage dial, usage-resume modal, usage alerts | Restyle · done | Dial drawn as a small bar |
| 30 | Onboarding and pairing (`Onboarding`, `PairStep`, `PairingQR`, `PairingCodeInput`, `ProvidersStep`, `SshInstallStep`, `ConnectPanel`, `DeviceFlow`, `ConnectGithub`), `AddPhonePanel` | Restyle | |
| 31 | Upgrade and update (`UpgradeGate`, `UpdateBar`, `WhatsNewModal`) | Restyle | |
| 32 | Boot and connect (`MantaLoader` screen), `ReconnectingBanner`, `CatchUpPill` | None | The circling loader stays for these short waits |
| 33 | Toasts (`GlobalToasts`, `Toast`), modals (`Modal`, `ConfirmModal`, `ConfirmInline`) | Restyle | |
| 34 | Notifications (desktop and web push routing) | Adapt · to do | Only: a decision, an unhandled failure, a delivered artifact you asked for |
| 35 | Narrow and mobile-web layouts of the same renderer | Adapt · to do | Sidebar, Home and project at phone width |
| 36 | iOS app (`mobile/native`, its own Swift screens) | Redesign · to do | Mirror Home, project, decisions, artifacts and the Manta chat natively |
| 37 | Inline media and widgets (`MediaBody`, `WidgetBody`, `inlineEmbed`) | None | |

**Totals across 37 rows:**

| Category | Rows | Of which still to do |
|---|---|---|
| None | 3 | — |
| Restyle | 14 | none (Settings, composer and New project are drawn) |
| Adapt | 12 | 3: Schedules, notifications, narrow layouts |
| Redesign | 7 | 2: Sessions tab, iOS app (Fleet, Home, Project Overview, Artifacts and Team are drawn) |
| Removed | 1 | — |

## 2. Settings choices

- **Same sections, same groups, same settings:**
  - General;
  - Setup: Box · Accounts · Models · Background work;
  - Agent: Sessions · Knowledge · Research sources · Files · Extensions · Secrets · Voice.

  No new control is added.
- **One row pattern everywhere:** label, a one-line explanation in muted text, and the control on the right (switch, select or button), in cards with hairline separators. Sub-groups inside a section get a small heading ("Optimizer this week", "Models", "Agents autonomy").
- **Accounts:** one list, as today. Each provider row shows:
  - a mark, the name, the plan, and a state pill (In use, at its limit with the reset time, needs prices, not connected);
  - usage meters per window, each with its percentage, reset time and pace;
  - seats inline (Automatic / Manual, and Manage seats);
  - Refresh and Disconnect (confirmed inline, as today), or Connect.
  - For custom endpoints, Send probe and Remove stay visible. Refresh, the model checklist and the price form fold under "Models and prices" (**Changed**: Refresh moved into the fold to keep the row calm).
  - "Add a subscription" and "Add a custom endpoint" sit under the list.
- **Models:** the cache TTL, always-show-usage and optimizer rows; the optimizer's weekly numbers; then the model list with its toggles and "Models we couldn't identify".
- **Background work:** "Background work on plans" as a two-way choice (Waits / Keeps running), the API-key daily cap with today's spend, and the budget meter.
- **Sessions:** today's session rows, then **Agents autonomy** (one select per kind of action, project overrides, recent changes). It stays where it is today.
- **Schedules:** not mocked further. List and detail are a restyle. The real change is in delivery (reports become artifacts, questions go to Needs you), covered in the inventory.

## 3. What's left to design before a build plan

1. **Project Sessions tab:** row states (running, idle, terminal), new session and new terminal, the opened session view, and how a session returns to the project.
2. **Schedules delivery:** a run's report as a Report artifact, a routine's question in Needs you, and the unread / needs-you badges that are on Routines today.
3. **Notifications:** the exact rules and wording (decision, unhandled failure, requested artifact) and their per-device routing, on top of today's notify matrix.
4. **Narrow layouts:** Home, the project page and the sidebar at phone and half-screen widths, for the web client.
5. **iOS app:** the native counterparts of Home, project, decisions, artifacts and the Manta chat.
6. **Error, empty and loading states** for Home, the project page, Artifacts and the task panel (the box offline, a read that failed, first run with no projects).

Then: the build plan, from round 1's phases updated for rounds 2–8.

## Modern Web Guidance

Guides used, with telemetry off: `forms` (native `select` and checkbox with `role="switch"`), `tabs` (segmented choices with `aria-selected`), `dark-mode` (`light-dark()` tokens; Settings checked in light and dark).
