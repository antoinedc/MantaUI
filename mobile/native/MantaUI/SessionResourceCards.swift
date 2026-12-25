import QuickLook
import SwiftUI
import UIKit

// ===========================================================================
// BET-627 — overflow sheet items (scheduled tasks · secrets).
//
// Each overflow row opens one of these cards. They are deliberately built from
// STOCK SwiftUI (NavigationStack + List/Form + toolbar), the same system-shaped
// treatment as SessionCreateSheet: grouped styling, dynamic type and VoiceOver
// come from the platform instead of being re-implemented in tokens.
//
// Attaching used to be a third card here. It was removed: the composer already
// carries a paperclip, so the sheet only offered a slower path to the same
// picker.
//
// The cards talk to the box over the existing RPC wire
// (`schedule:list`/`schedule:delete` / `secrets:list`/`secrets:set`/`secrets:delete`).
// Secrets are METADATA ONLY: the box never sends a value to the device, so the
// secrets card can list names without ever materialising a secret device-side,
// and it only ever collects an incoming value that is discarded after save.
// ===========================================================================

/// List of scheduled-prompt jobs scoped to the session. The count shown in the
/// overflow row ("Scheduled tasks" with live count) is this list's length.
/// Jobs are created by the AI's `schedule` tool / `POST /api/schedule` — the
/// UI can delete but never fabricates a create RPC, so there is no create form.
struct SchedulesCard: View {
    let sessionId: String
    let onClose: () -> Void

    @State private var jobs: [ScheduledJob] = []
    @State private var loaded = false
    @State private var failed = false
    private let api = MantaAPIClient.live()

    var body: some View {
        NavigationStack {
            Group {
                if failed {
                    Text("Couldn't load scheduled tasks.")
                        .foregroundStyle(.secondary)
                } else if loaded {
                    if jobs.isEmpty {
                        emptyState
                    } else {
                        List(jobs) { job in
                            row(job)
                                .swipeActions(edge: .trailing) {
                                    Button(role: .destructive) {
                                        Task { await delete(job) }
                                    } label: {
                                        Label("Delete", systemImage: "trash")
                                    }
                                }
                        }
                        .listStyle(.insetGrouped)
                    }
                } else {
                    ProgressView()
                }
            }
            .navigationTitle("Scheduled tasks")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done", action: onClose)
                }
            }
        }
        .task { await load() }
    }

    private func load() async {
        if let result = try? await api.listSchedules(sessionId: sessionId) {
            jobs = result
            failed = false
        } else {
            failed = true
        }
        loaded = true
    }

    private func delete(_ job: ScheduledJob) async {
        if (try? await api.deleteSchedule(id: job.id)) != nil {
            await load()
        }
    }

    private var emptyState: some View {
        ContentUnavailableView("No scheduled tasks", systemImage: "clock",
                               description: Text("Schedule a prompt from the desktop app or the AI to see it here."))
    }

    private func row(_ job: ScheduledJob) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack {
                Text(displayName(job))
                    .font(.body)
                    .lineLimit(1)
                Spacer(minLength: 8)
                if job.recurring {
                    Image(systemName: "repeat")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            Text(displayDetail(job))
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
        .padding(.vertical, 2)
    }

    private func displayName(_ job: ScheduledJob) -> String {
        let label = job.label.trimmingCharacters(in: .whitespacesAndNewlines)
        if !label.isEmpty { return label }
        let prompt = job.prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let firstLine = prompt.split(separator: "\n").first else { return "Scheduled prompt" }
        let trimmed = String(firstLine).trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "Scheduled prompt" : trimmed
    }

    private func displayDetail(_ job: ScheduledJob) -> String {
        "\(job.cron)\(job.recurring ? " · repeats" : " · once")"
    }
}

/// List of secret names (metadata only — values never leave the box). The user
/// can add a new secret (a `+` toolbar button → `secrets:set`) and swipe to
/// delete an existing one (`secrets:delete`). The incoming value is discarded
/// after save — this card never displays a value back.
struct SecretsCard: View {
    let sessionId: String
    let onClose: () -> Void

    @State private var secrets: [SecretMeta] = []
    @State private var loaded = false
    @State private var failed = false
    @State private var showingAdd = false
    /// "Couldn't delete <key>." — a failed delete is never silent.
    @State private var deleteError: String?
    private let api = MantaAPIClient.live()

    var body: some View {
        NavigationStack {
            Group {
                if failed {
                    Text("Couldn't load secrets.")
                        .foregroundStyle(.secondary)
                } else if loaded {
                    if secrets.isEmpty && deleteError == nil {
                        emptyState
                    } else {
                        List {
                            if let deleteError {
                                Section {
                                    Text(deleteError)
                                        .foregroundStyle(.red)
                                        .accessibilityIdentifier("secrets-error")
                                }
                            }
                            ForEach(secrets) { secret in
                                row(secret)
                                    .swipeActions(edge: .trailing) {
                                        Button(role: .destructive) {
                                            Task { await delete(secret) }
                                        } label: {
                                            Label("Delete", systemImage: "trash")
                                        }
                                    }
                            }
                        }
                        .listStyle(.insetGrouped)
                    }
                } else {
                    ProgressView()
                }
            }
            .navigationTitle("Secrets")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        showingAdd = true
                    } label: {
                        Image(systemName: "plus")
                    }
                    .accessibilityLabel("Add secret")
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done", action: onClose)
                }
            }
        }
        .task { await load() }
        .sheet(isPresented: $showingAdd) {
            SecretAddForm(sessionId: sessionId) { input in
                await saveNewSecret(input)
            } onCancel: {
                showingAdd = false
            }
        }
    }

    private func load() async {
        if let result = try? await api.listSecrets(sessionId: sessionId) {
            secrets = result
            failed = false
        } else {
            failed = true
        }
        loaded = true
    }

    private func delete(_ secret: SecretMeta) async {
        deleteError = nil
        do {
            try await api.deleteSecret(id: secret.id)
            await load()
        } catch {
            deleteError = "Couldn't delete \(secret.key ?? secret.id)."
        }
    }

    private func saveNewSecret(_ input: SecretInput) async -> String? {
        do {
            let result = try await api.setSecret(input)
            if result.ok {
                await load()
                return nil
            }
            return result.error ?? "save failed"
        } catch {
            return Self.message(for: error)
        }
    }

    private static func message(for error: Error) -> String {
        switch error {
        case MantaError.server(let message): return message
        case MantaError.transport(let message): return message
        default: return error.localizedDescription
        }
    }

    private var emptyState: some View {
        ContentUnavailableView("No secrets", systemImage: "key",
                               description: Text("Tap + to add a secret. A shared secret is available to every session."))
    }

    private func row(_ secret: SecretMeta) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(secret.key ?? secret.id)
                .font(.body)
                .lineLimit(1)
            Text(detail(secret))
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
        .padding(.vertical, 2)
    }

    private func detail(_ secret: SecretMeta) -> String {
        var parts: [String] = [SecretScopeOption.badge(secret)]
        if let hint = secret.hint, !hint.isEmpty { parts.append(hint) }
        return parts.joined(separator: " · ")
    }
}

/// The `+` add-secret form. Collects key/value/scope/hint, calls `secrets:set`
/// (the value travels to the box and is never shown again), and surfaces the
/// box's `error` when the set fails. On success the card refetches.
private struct SecretAddForm: View {
    let sessionId: String
    let onSave: (SecretInput) async -> String?
    let onCancel: () -> Void

    @State private var key = ""
    @State private var value = ""
    @State private var scope = SecretScopeOption.shared
    @State private var hint = ""
    @State private var saving = false
    @State private var errorMessage: String?

    private var keyValid: Bool {
        key.range(of: #"^[A-Za-z_][A-Za-z0-9_]{0,63}$"#, options: .regularExpression) != nil
    }
    private var canSave: Bool { keyValid && !value.isEmpty && !saving }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("KEY (e.g. GITHUB_PAT)", text: $key)
                        .textInputAutocapitalization(.characters)
                        .autocorrectionDisabled()
                        .font(.system(.body, design: .monospaced))
                } footer: {
                    Text("1–64 chars: a letter or underscore, then letters/digits/underscores.")
                }
                Section {
                    SecureField("Value (stored on the server; never shown again)", text: $value)
                        .font(.system(.body, design: .monospaced))
                }
                Section {
                    Picker("Scope", selection: $scope) {
                        ForEach(SecretScopeOption.allCases) { option in
                            Text(option.title).tag(option)
                        }
                    }
                    .pickerStyle(.automatic)
                    TextField("Hint (optional)", text: $hint)
                } footer: {
                    Text("Shared secrets are available to every session on this box. Project: every chat in this workspace. Session: only this chat.")
                }
                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .foregroundStyle(.red)
                    }
                }
            }
            .navigationTitle("New secret")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", action: onCancel)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        Task { await save() }
                    }
                    .disabled(!canSave)
                }
            }
        }
    }

    private func save() async {
        saving = true
        // Clear any prior error at the START of a save attempt so a stale
        // message doesn't linger after a subsequent successful save; a failed
        // set then sets `errorMessage` below and it is NOT cleared on return.
        errorMessage = nil
        defer { saving = false }
        // The session id goes with SESSION and PROJECT scope (the box resolves the
        // project name from it); a shared secret sends none.
        let input = SecretScopeOption.input(key: key, value: value, scope: scope, sessionId: sessionId, hint: hint)
        if let error = await onSave(input) {
            errorMessage = error
        }
    }
}

// ===========================================================================
// Artifact bytes and the QuickLook surface.
// ===========================================================================

/// How an artifact's bytes are fetched, for preview, Share and Attach: a `data:` URI
/// is decoded, an `http(s)` URL is fetched WITHOUT box credentials (it is not a box
/// resource — the token must never reach another origin), and a box path is streamed
/// through `/api/peek`.
enum ArtifactBytes {
    /// A plain GET with no `Authorization` header and no cookies, 30 s timeout.
    static func remoteRequest(for url: URL) -> URLRequest {
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.httpShouldHandleCookies = false
        request.timeoutInterval = 30
        return request
    }

    /// The remote fetch, on its OWN ephemeral session — never `MantaAPIClient`'s.
    static func fetchRemote(_ url: URL) async -> Result<Data, ArtifactStagingError> {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        let session = URLSession(configuration: configuration)
        defer { session.finishTasksAndInvalidate() }
        let host = url.host ?? url.absoluteString
        do {
            let (data, response) = try await session.data(for: remoteRequest(for: url))
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                return .failure(.remote(host: host))
            }
            return .success(data)
        } catch {
            return .failure(.remote(host: host))
        }
    }

    static func load(
        _ source: ArtifactByteSource,
        api: MantaAPIClient,
        remote: (URL) async -> Result<Data, ArtifactStagingError> = ArtifactBytes.fetchRemote
    ) async -> Result<Data, ArtifactStagingError> {
        switch source {
        case .dataURI(let href):
            guard let data = ArtifactDataURI.decode(href) else { return .failure(.badDataURI) }
            return .success(data)
        case .remote(let url):
            return await remote(url)
        case .boxPath(let path):
            do {
                return .success(try await api.peekFile(path: path))
            } catch {
                return .failure(.missing)
            }
        case .unsupported:
            return .failure(.missing)
        }
    }
}

/// QuickLook as a SwiftUI surface. `QLPreviewController` (not `.quickLookPreview`)
/// gives multi-item navigation between several artifacts plus a share button
/// inside the preview for free — a session usually has several.
struct QuickLookPreview: UIViewControllerRepresentable {
    let urls: [URL]
    let startIndex: Int

    func makeUIViewController(context: Context) -> QLPreviewController {
        let controller = QLPreviewController()
        controller.dataSource = context.coordinator
        return controller
    }

    func updateUIViewController(_ controller: QLPreviewController, context: Context) {
        context.coordinator.urls = urls
        controller.reloadData()
        // Jump to the tapped row; safe-guarded because a stale index would trap.
        controller.currentPreviewItemIndex = min(max(0, startIndex), urls.count - 1)
    }

    func makeCoordinator() -> Coordinator { Coordinator(urls: urls) }

    final class Coordinator: NSObject, QLPreviewControllerDataSource {
        var urls: [URL]
        init(urls: [URL]) { self.urls = urls }
        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { urls.count }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem {
            PreviewItem(url: urls[index])
        }
    }
}

private final class PreviewItem: NSObject, QLPreviewItem {
    let url: URL
    var previewItemURL: URL? { url }
    init(url: URL) { self.url = url }
}
