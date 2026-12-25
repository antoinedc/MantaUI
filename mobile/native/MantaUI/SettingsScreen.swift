import SwiftUI
import UIKit

// ===========================================================================
// S7 — settings screen (BET-599).
//
// Rendered ENTIRELY from the GENERATED `SettingsSchema` inventory (from
// src/shared/settingsSchema.ts) — there is no hand-written settings list in
// Swift, so adding a setting to the schema and re-running
// `npm run gen:swift-settings` surfaces it here with zero Swift edits.
//
//   - search (label + help) across every entry;
//   - "Modified" dot on a section containing a non-default value;
//   - per-section reset and a reset-all danger zone, both undoable;
//   - config-driven entries persist via the store's `config:update` (awaited and
//     serialized — a rejected save puts the old value back and says so);
//     device-local entries (configKey nil) stay on-device;
//   - `custom` entries are the phone-only anchors (WS10): software updates,
//     restore windows, the Box section's status / add a device / linked devices /
//     restart opencode / remove server, and the Extensions screens. They are
//     drawn by `SettingsCustomRow`; an id it does not know (the Accounts list)
//     falls back to a plain label row.
//
// Every colour, spacing, radius, size, weight and leading resolves through the
// GENERATED design tokens (`Tokens.scheme(_:)` / `Metrics`) — no literals.
// ===========================================================================

struct SettingsScreen: View {
    @Environment(\.colorScheme) private var colorScheme
    @StateObject private var store = MantaSettingsStore()
    @Environment(\.dismiss) private var dismiss

    /// The seat list behind the Accounts entry. Owned here so it survives
    /// pushing and popping the screen; it only reads while that screen is up
    /// (`AccountsScreen(ownsLifecycle: true)`).
    @StateObject private var accountsStore: AccountsStore
    /// Remove-server state, shared by every Box row so they all disable while a
    /// removal is underway.
    @StateObject private var removal = BoxRemovalStore()

    /// The phone's own theme override (device-local). `.preferredColorScheme`
    /// below applies it to this screen at once; `MantaAppRoot` applies it app-wide.
    @AppStorage(SettingsAppearance.storageKey) private var themePref = SettingsAppearance.systemValue
    @EnvironmentObject private var sessionStore: SessionListStore

    @State private var query = ""
    @State private var confirmReset = false
    /// The one-shot scroll to `initialSection` has run.
    @State private var didApplyInitialSection = false

    private let eventStore: MantaEventStore?
    private let initialSection: String?

    private var tokens: Tokens { Tokens.scheme(colorScheme) }

    /// `initialSection` is a `SettingsSchema.sections` id (C2 deep link); nil or an
    /// id the phone does not show leaves the screen at the top.
    init(eventStore: MantaEventStore? = nil, initialSection: String? = nil) {
        self.eventStore = eventStore
        self.initialSection = initialSection
        _accountsStore = StateObject(wrappedValue: AccountsStore(api: MantaAPIClient.live(), eventStore: eventStore))
    }

    private var inSearch: Bool {
        !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        NavigationStack {
            ZStack {
                tokens.canvas.ignoresSafeArea()
                ScrollViewReader { proxy in
                    ScrollView {
                        VStack(alignment: .leading, spacing: 0) {
                            SettingsNotificationReminder()
                                .padding(.top, Metrics.spacing.sp2)

                            searchField
                                .padding(.horizontal, Metrics.spacing.sp3)
                                .padding(.top, Metrics.spacing.sp2)
                                .padding(.bottom, Metrics.spacing.sp2)
                                .disabled(removal.state != .idle)

                            errorBanner

                            Group {
                                if inSearch {
                                    searchResults
                                } else {
                                    sectionList
                                    resetAllFooter
                                }
                            }
                            // Every Box row is inert while a removal is underway.
                            .disabled(removal.isBusy)
                        }
                        .padding(.bottom, Metrics.spacing.sp6)
                    }
                    .task {
                        await store.load()
                        applyInitialSection(proxy)
                    }
                }
            }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                        // A removal in progress must finish (and be acknowledged) here.
                        .disabled(removal.state != .idle)
                        .foregroundColor(tokens.accent)
                        .font(.manta(size: Metrics.type.body, weight: .semibold))
                }
            }
            .overlay(alignment: .bottom) { undoToast }
            .sheet(isPresented: $confirmReset) { resetAllSheet }
        }
        // Remove-server's dialog and alerts live here, on the always-mounted screen.
        .modifier(BoxRemovalPresentation(removal: removal))
        .interactiveDismissDisabled(removal.state != .idle)
        // Show the screen in the phone's own theme straight away.
        .preferredColorScheme(SettingsAppearance.preference(for: themePref).colorScheme)
        // A reset / undo of `hapticsEnabled` or `cacheTtl` must reach the list
        // (on the whole stack, so pushing a sub-screen does not trigger it).
        .onDisappear { sessionStore.loadConfig() }
    }

    /// C2 deep link: scroll once, after content exists, to the requested section.
    private func applyInitialSection(_ proxy: ScrollViewProxy) {
        guard !didApplyInitialSection else { return }
        didApplyInitialSection = true
        guard let target = SettingsDeepLink.target(initialSection, available: SettingsSchema.sections.map(\.id)) else { return }
        withAnimation(nil) {
            proxy.scrollTo("settings-section-\(target)", anchor: .top)
        }
    }

    /// `store.lastError` was published but never rendered — a failed save,
    /// load or reset was invisible. Shown under the search field; × dismisses it.
    @ViewBuilder
    private var errorBanner: some View {
        if let message = store.lastError {
            HStack(alignment: .top, spacing: Metrics.spacing.sp2) {
                Text(message)
                    .font(.manta(size: Metrics.type.small))
                    .foregroundColor(tokens.danger)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("settings-error")
                Spacer()
                Button {
                    store.clearError()
                } label: {
                    Image(systemName: "xmark")
                        .font(.manta(size: Metrics.type.small))
                        .foregroundColor(tokens.tx3)
                }
                .accessibilityLabel("Dismiss")
            }
            .padding(.horizontal, Metrics.spacing.sp3)
            .padding(.vertical, Metrics.spacing.sp2)
            .background(tokens.panel, in: RoundedRectangle(cornerRadius: Metrics.radius.md))
            .overlay(
                RoundedRectangle(cornerRadius: Metrics.radius.md)
                    .stroke(tokens.danger.opacity(0.6), lineWidth: 1)
            )
            .padding(.horizontal, Metrics.spacing.sp3)
            .padding(.bottom, Metrics.spacing.sp2)
        }
    }

    // MARK: - Search

    private var searchField: some View {
        HStack(spacing: Metrics.spacing.sp2) {
            Image(systemName: "magnifyingglass")
                .font(.manta(size: Metrics.type.small))
                .foregroundColor(tokens.tx3)
            TextField("Find a setting…", text: $query)
                .font(.manta(size: Metrics.type.body))
                .foregroundColor(tokens.tx1)
                .autocorrectionDisabled()
            if !query.isEmpty {
                Button {
                    query = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.manta(size: Metrics.type.small))
                        .foregroundColor(tokens.tx4)
                }
            }
        }
        .padding(.horizontal, Metrics.spacing.sp3)
        .padding(.vertical, Metrics.spacing.sp2)
        .background(tokens.panel, in: RoundedRectangle(cornerRadius: Metrics.radius.md))
        .overlay(
            RoundedRectangle(cornerRadius: Metrics.radius.md)
                .stroke(query.isEmpty ? tokens.border : tokens.accent, lineWidth: 1)
        )
    }

    private var searchResults: some View {
        let hits = SettingsSchema.search(query).filter { SettingsOnPhone.shows($0.id) }
        return VStack(alignment: .leading, spacing: 0) {
            if accountsMatchesQuery {
                accountsEntry
                    .padding(.bottom, Metrics.spacing.sp2)
            }
            if modelsMatchesQuery {
                modelsEntry
                    .padding(.bottom, Metrics.spacing.sp2)
            }
            Text(hits.count == 1 ? "1 match" : "\(hits.count) matches")
                .font(.manta(size: Metrics.type.small))
                .foregroundColor(tokens.tx3)
                .padding(.horizontal, Metrics.spacing.sp3)
                .padding(.vertical, Metrics.spacing.sp2)
            if hits.isEmpty {
                Text("No settings match. Try another term.")
                    .font(.manta(size: Metrics.type.body))
                    .foregroundColor(tokens.tx3)
                    .padding(.horizontal, Metrics.spacing.sp3)
                    .padding(.vertical, Metrics.spacing.sp2)
            } else {
                ForEach(hits) { entry in
                    VStack(alignment: .leading, spacing: Metrics.spacing.sp1) {
                        Text(sectionLabel(entry.section))
                            .font(.manta(size: Metrics.type.twoXS))
                            .foregroundColor(tokens.tx4)
                            .textCase(.uppercase)
                        field(for: entry)
                    }
                    .padding(.horizontal, Metrics.spacing.sp3)
                    .padding(.vertical, Metrics.spacing.sp2)
                    .overlay(alignment: .bottom) { divider }
                }
            }
        }
    }

    private var divider: some View {
        Rectangle()
            .fill(tokens.borderSubtle)
            .frame(height: 1)
    }

    // MARK: - Sections

    private var sectionList: some View {
        VStack(alignment: .leading, spacing: 0) {
            accountsEntry
            modelsEntry
                .padding(.top, Metrics.spacing.sp2)
            ForEach(SettingsSchema.sections) { section in
                sectionView(section)
            }
        }
    }

    // MARK: - Accounts entry

    /// The Accounts screen is not a schema entry (it is a screen, not a value),
    /// so it is a fixed row above the schema sections — and found by search for
    /// the words someone would type to look for it.
    private var accountsMatchesQuery: Bool {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return false }
        return "accounts seats subscription claude codex openai plan".contains(q)
    }

    private var accountsEntry: some View {
        NavigationLink {
            AccountsScreen(store: accountsStore, ownsLifecycle: true)
        } label: {
            HStack(spacing: Metrics.spacing.sp2) {
                VStack(alignment: .leading, spacing: Metrics.spacing.sp1) {
                    Text("Accounts")
                        .font(.manta(size: Metrics.type.body, weight: .medium))
                        .foregroundColor(tokens.tx1)
                    Text("Subscription seats, modes and usage")
                        .font(.manta(size: Metrics.type.small))
                        .foregroundColor(tokens.tx3)
                }
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.manta(size: Metrics.type.small))
                    .foregroundColor(tokens.tx4)
            }
            .padding(.horizontal, Metrics.spacing.sp3)
            .padding(.vertical, Metrics.spacing.sp3)
            .background(tokens.panel, in: RoundedRectangle(cornerRadius: Metrics.radius.md))
            .overlay(
                RoundedRectangle(cornerRadius: Metrics.radius.md)
                    .stroke(tokens.border, lineWidth: 1)
            )
            .padding(.horizontal, Metrics.spacing.sp3)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("settings-accounts")
    }

    // MARK: - Models entry (M-09-1)

    /// Like Accounts, Models is a screen rather than a schema value: a fixed row
    /// directly after Accounts, found by search for the words someone would type.
    private var modelsMatchesQuery: Bool {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return false }
        return "models default subagent picker".contains(q)
    }

    private var modelsEntry: some View {
        NavigationLink {
            ModelsScreen()
        } label: {
            HStack(spacing: Metrics.spacing.sp2) {
                VStack(alignment: .leading, spacing: Metrics.spacing.sp1) {
                    Text("Models")
                        .font(.manta(size: Metrics.type.body, weight: .medium))
                        .foregroundColor(tokens.tx1)
                    Text("Default, picker and subagents")
                        .font(.manta(size: Metrics.type.small))
                        .foregroundColor(tokens.tx3)
                }
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.manta(size: Metrics.type.small))
                    .foregroundColor(tokens.tx4)
            }
            .padding(.horizontal, Metrics.spacing.sp3)
            .padding(.vertical, Metrics.spacing.sp3)
            .background(tokens.panel, in: RoundedRectangle(cornerRadius: Metrics.radius.md))
            .overlay(
                RoundedRectangle(cornerRadius: Metrics.radius.md)
                    .stroke(tokens.border, lineWidth: 1)
            )
            .padding(.horizontal, Metrics.spacing.sp3)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("settings-models")
    }

    private func sectionView(_ section: SettingSection) -> some View {
        let entries = SettingsSchema.entries(in: section.id).filter { SettingsOnPhone.shows($0.id) }
        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: Metrics.spacing.sp2) {
                Text(section.label)
                    .font(.manta(size: Metrics.type.twoXS, weight: .semibold))
                    .foregroundColor(tokens.tx2)
                    .textCase(.uppercase)
                if store.sectionModified(section.id) {
                    Circle()
                        .fill(tokens.accent)
                        .frame(width: Metrics.spacing.sp2, height: Metrics.spacing.sp2)
                        .accessibilityLabel("Modified")
                }
                Spacer()
                if hasResettableEntries(section.id) {
                    Button {
                        store.resetSection(section.id)
                    } label: {
                        Label("Reset", systemImage: "arrow.counterclockwise")
                            .font(.manta(size: Metrics.type.twoXS))
                            .labelStyle(.titleAndIcon)
                            .foregroundColor(tokens.tx3)
                    }
                    .disabled(store.isMutating)
                    .accessibilityLabel("Reset \(section.label) to defaults")
                }
            }
            .padding(.horizontal, Metrics.spacing.sp3)
            .padding(.top, Metrics.type.listGroupAbove)
            .padding(.bottom, Metrics.type.listGroupBelow)

            if entries.isEmpty {
                Text("No settings in this section yet.")
                    .font(.manta(size: Metrics.type.small))
                    .foregroundColor(tokens.tx3)
                    .padding(.horizontal, Metrics.spacing.sp3)
            } else {
                ForEach(entries) { entry in
                    field(for: entry)
                    if showsHelpBelow(entry) {
                        Text(entry.help)
                            .font(.manta(size: Metrics.type.small))
                            .foregroundColor(tokens.tx3)
                            .padding(.horizontal, Metrics.spacing.sp3)
                    }
                    divider
                }
            }
        }
        .id("settings-section-\(section.id)")
    }

    /// Toggles keep their help hidden (as before); a `custom` anchor that draws
    /// its own surface already shows its help inside it.
    private func showsHelpBelow(_ entry: SettingEntry) -> Bool {
        guard !entry.help.isEmpty, entry.control != .toggle else { return false }
        return !(entry.control == .custom && SettingsCustomRow.handles(entry.id))
    }

    private func hasResettableEntries(_ sectionID: String) -> Bool {
        !SettingsSchema.entries(in: sectionID).filter { $0.configKey != nil }.isEmpty
    }

    private func sectionLabel(_ id: String) -> String {
        SettingsSchema.sections.first { $0.id == id }?.label ?? id
    }

    // MARK: - Field rendering

    @ViewBuilder
    private func field(for entry: SettingEntry) -> some View {
        switch entry.control {
        case .toggle:
            toggleRow(entry)
        case .segmented:
            segmentedRow(entry)
        case .password:
            passwordRow(entry)
        case .text:
            textRow(entry)
        case .path:
            labelRow(entry)
        case .custom:
            if SettingsCustomRow.handles(entry.id) {
                SettingsCustomRow(entry: entry, eventStore: eventStore, removal: removal)
            } else {
                labelRow(entry)
            }
        }
    }

    /// Every config write goes through the store's awaited, serialized commit;
    /// the rows below never fire-and-forget.
    @discardableResult
    private func commit(_ entry: SettingEntry, _ value: SettingValue) async -> Bool {
        let confirmed = await store.commit(entry, value)
        if confirmed, entry.id == "hapticsEnabled" {
            // The session list caches this key; hand it the new value now.
            sessionStore.loadConfig()
            if value == .bool(true) { UISelectionFeedbackGenerator().selectionChanged() }
        }
        return confirmed
    }

    /// A config row is inert while its own write runs or a reset / undo write runs.
    private func isRowDisabled(_ entry: SettingEntry) -> Bool {
        guard entry.configKey != nil else { return false }
        return store.batchWriting || store.saving.contains(entry.id)
    }

    @ViewBuilder
    private func toggleRow(_ entry: SettingEntry) -> some View {
        let current = store.current(entry)
        HStack {
            Text(entry.label)
                .font(.manta(size: Metrics.type.body, weight: .medium))
                .foregroundColor(tokens.tx1)
            Spacer()
            if store.saving.contains(entry.id) { ProgressView().tint(tokens.accent) }
            Toggle("", isOn: Binding(
                get: { current == .bool(true) },
                set: { new in Task { await commit(entry, .bool(new)) } }
            ))
            .labelsHidden()
            .tint(tokens.accent)
            .disabled(isRowDisabled(entry))
            .accessibilityIdentifier("setting-\(entry.id)")
        }
        .padding(.horizontal, Metrics.spacing.sp3)
        .padding(.vertical, Metrics.spacing.sp2)
    }

    @ViewBuilder
    private func segmentedRow(_ entry: SettingEntry) -> some View {
        VStack(alignment: .leading, spacing: Metrics.spacing.sp2) {
            HStack(spacing: Metrics.spacing.sp2) {
                Text(entry.label)
                    .font(.manta(size: Metrics.type.body, weight: .medium))
                    .foregroundColor(tokens.tx1)
                if store.saving.contains(entry.id) { ProgressView().tint(tokens.accent) }
            }
            let current = store.current(entry)
            HStack(spacing: Metrics.spacing.sp2) {
                ForEach(entry.options ?? [], id: \.value) { option in
                    let selected = selected(option.value, current: current, entry: entry)
                    Button {
                        Task { await commit(entry, .string(option.value)) }
                    } label: {
                        Text(option.label)
                            .font(.manta(size: Metrics.type.small))
                            .foregroundColor(selected ? tokens.onAccent : tokens.tx2)
                            .padding(.horizontal, Metrics.spacing.sp3)
                            .padding(.vertical, Metrics.spacing.sp2)
                            .background(
                                selected ? tokens.accentSolid : tokens.panel,
                                in: RoundedRectangle(cornerRadius: Metrics.radius.md)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: Metrics.radius.md)
                                    .stroke(selected ? tokens.accent : tokens.border, lineWidth: 1)
                            )
                    }
                    .buttonStyle(.plain)
                    .disabled(isRowDisabled(entry))
                    .accessibilityLabel(option.label)
                    .accessibilityAddTraits(selected ? .isSelected : [])
                }
                Spacer()
            }
        }
        .padding(.horizontal, Metrics.spacing.sp3)
        .padding(.vertical, Metrics.spacing.sp2)
    }

    private func selected(_ optionValue: String, current: SettingValue, entry: SettingEntry) -> Bool {
        switch current {
        case .string(let s): return s == optionValue
        case .number(let n): return n == (Double(optionValue) ?? -1)
        case .bool, .null: return false
        }
    }

    @ViewBuilder
    private func textRow(_ entry: SettingEntry) -> some View {
        CommitField(entry: entry, store: store, secure: false, tokens: tokens)
            .padding(.horizontal, Metrics.spacing.sp3)
            .padding(.vertical, Metrics.spacing.sp2)
    }

    @ViewBuilder
    private func passwordRow(_ entry: SettingEntry) -> some View {
        CommitField(entry: entry, store: store, secure: true, tokens: tokens)
            .padding(.horizontal, Metrics.spacing.sp3)
            .padding(.vertical, Metrics.spacing.sp2)
    }

    /// A non-interactive row for custom/path entries — shows the label + help so
    /// the schema entry is present, reachable and searchable without inventing a
    /// management UI beyond this stage's scope.
    @ViewBuilder
    private func labelRow(_ entry: SettingEntry) -> some View {
        VStack(alignment: .leading, spacing: Metrics.spacing.sp1) {
            Text(entry.label)
                .font(.manta(size: Metrics.type.body, weight: .medium))
                .foregroundColor(tokens.tx1)
            if entry.help.isEmpty == false {
                Text(entry.help)
                    .font(.manta(size: Metrics.type.small))
                    .foregroundColor(tokens.tx3)
            }
        }
        .padding(.horizontal, Metrics.spacing.sp3)
        .padding(.vertical, Metrics.spacing.sp2)
    }

    // MARK: - Reset-all + undo

    private var resetAllFooter: some View {
        VStack(alignment: .leading, spacing: Metrics.spacing.sp2) {
            Text("Reset all settings")
                .font(.manta(size: Metrics.type.twoXS, weight: .semibold))
                .foregroundColor(tokens.tx2)
                .textCase(.uppercase)
            Text("Restore every setting to its default. This does not remove your server pairing or projects.")
                .font(.manta(size: Metrics.type.small))
                .foregroundColor(tokens.tx3)
            Button {
                confirmReset = true
            } label: {
                Text("Reset all settings…")
                    .font(.manta(size: Metrics.type.small, weight: .semibold))
                    .foregroundColor(tokens.danger)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, Metrics.spacing.sp3)
                    .background(tokens.panel, in: RoundedRectangle(cornerRadius: Metrics.radius.md))
                    .overlay(
                        RoundedRectangle(cornerRadius: Metrics.radius.md)
                            .stroke(tokens.danger.opacity(0.6), lineWidth: 1)
                    )
            }
            .buttonStyle(.plain)
            .disabled(store.isMutating)
            .opacity(store.isMutating ? 0.4 : 1)
        }
        .padding(.horizontal, Metrics.spacing.sp3)
        .padding(.top, Metrics.spacing.sp6)
    }

    private var resetAllSheet: some View {
        VStack(spacing: Metrics.spacing.sp3) {
            Image(systemName: "arrow.counterclockwise")
                .font(.system(size: Metrics.type.display))
                .foregroundColor(tokens.warn)
            Text("Reset all settings?")
                .font(.manta(size: Metrics.type.body, weight: .semibold))
                .foregroundColor(tokens.tx1)
            Text("Every setting will return to its default. Your server pairing and projects are not affected. You can undo this right after.")
                .font(.manta(size: Metrics.type.small))
                .foregroundColor(tokens.tx3)
                .multilineTextAlignment(.center)
            Button {
                confirmReset = false
                store.resetAll()
            } label: {
                Text("Reset")
                    .font(.manta(size: Metrics.type.small, weight: .semibold))
                    .foregroundColor(tokens.onAccent)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, Metrics.spacing.sp3)
                    .background(tokens.danger, in: RoundedRectangle(cornerRadius: Metrics.radius.md))
            }
            .disabled(store.isMutating)
            Button {
                confirmReset = false
            } label: {
                Text("Cancel")
                    .font(.manta(size: Metrics.type.small, weight: .medium))
                    .foregroundColor(tokens.tx2)
                    .padding(Metrics.spacing.sp2)
            }
        }
        .padding(Metrics.spacing.sp4)
        .presentationDetents([.medium])
    }

    @ViewBuilder
    private var undoToast: some View {
        if let message = store.undoMessage {
            HStack(spacing: Metrics.spacing.sp2) {
                Text(message)
                    .font(.manta(size: Metrics.type.small))
                    .foregroundColor(tokens.tx1)
                Spacer()
                Button("Undo") {
                    store.undoLastReset()
                }
                .disabled(store.isMutating)
                .font(.manta(size: Metrics.type.small, weight: .semibold))
                .foregroundColor(tokens.accent)
            }
            .padding(.horizontal, Metrics.spacing.sp3)
            .padding(.vertical, Metrics.spacing.sp2)
            .background(tokens.raised, in: RoundedRectangle(cornerRadius: Metrics.radius.lg))
            .overlay(
                RoundedRectangle(cornerRadius: Metrics.radius.lg)
                    .stroke(tokens.border, lineWidth: 1)
            )
            .padding(.horizontal, Metrics.spacing.sp3)
            .padding(.bottom, Metrics.spacing.sp3)
        }
    }
}

// MARK: - Commit-on-blur field

/// A SwiftUI text/password field that keeps a local draft and commits to the
/// store on submit or blur (matching the retired implementation's commit-on-blur
/// credential/text fields). Re-syncs from the store only while not focused, so a
/// draft is never stomped mid-edit.
private struct CommitField: View {
    let entry: SettingEntry
    @ObservedObject var store: MantaSettingsStore
    let secure: Bool
    let tokens: Tokens

    @State private var draft = ""
    @FocusState private var focused: Bool
    @State private var savedAt: Date?

    var body: some View {
        VStack(alignment: .leading, spacing: Metrics.spacing.sp1) {
            Text(entry.label)
                .font(.manta(size: Metrics.type.body, weight: .medium))
                .foregroundColor(tokens.tx1)
            Group {
                if secure {
                    SecureField(entry.placeholder ?? "", text: $draft)
                } else {
                    TextField(entry.placeholder ?? "", text: $draft)
                }
            }
            .font(.manta(size: Metrics.type.body))
            .foregroundColor(tokens.tx1)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .padding(.horizontal, Metrics.spacing.sp3)
            .padding(.vertical, Metrics.spacing.sp2)
            .background(tokens.panel, in: RoundedRectangle(cornerRadius: Metrics.radius.md))
            .overlay(
                RoundedRectangle(cornerRadius: Metrics.radius.md)
                    .stroke(focused ? tokens.accent : tokens.border, lineWidth: 1)
            )
            .focused($focused)
            .onSubmit { commit() }
            .onChange(of: focused) { _, isFocused in
                if isFocused {
                    draft = textValue(current)
                } else {
                    commit()
                }
            }
            if let savedAt {
                Text("Saved \(savedAt.formatted(date: .omitted, time: .standard))")
                    .font(.manta(size: Metrics.type.twoXS))
                    .foregroundColor(tokens.ok)
            }
        }
        .onAppear { draft = textValue(current) }
        .onChange(of: current) { _, new in
            if !focused { draft = textValue(new) }
        }
    }

    private var current: SettingValue {
        store.current(entry)
    }

    private func textValue(_ value: SettingValue) -> String {
        if case .string(let s) = value { return s }
        return value.displayText
    }

    private func commit() {
        let trimmed = draft
        guard trimmed != textValue(current), !store.saving.contains(entry.id), !store.batchWriting else { return }
        Task {
            let confirmed = await store.commit(entry, .string(trimmed))
            if confirmed, entry.commitOnBlur { savedAt = Date() }
        }
    }
}
