import Foundation

final class MantaAPIClient: Sendable {
    let serverURL: URL
    private let tokenProvider: @Sendable () -> String?
    private let session: URLSession

    init(serverURL: URL,
         tokenProvider: (@Sendable () -> String?)? = nil,
         session: URLSession = .shared) {
        self.serverURL = serverURL
        self.tokenProvider = tokenProvider ?? { KeychainCredentialStore.shared.token(for: serverURL) }
        self.session = session
    }

    /// A client bound to the paired box stored in the Keychain. Used by the
    /// session-list surface, which is only reachable after pairing. A paired
    /// Keychain always carries a serverURL; the placeholder is an unreachable
    /// fallback (no token → the call 401s rather than ever succeeding).
    static func live() -> MantaAPIClient {
        MantaAPIClient(serverURL: KeychainCredentialStore.shared.serverURL ?? URL(string: "https://127.0.0.1")!)
    }

    func listSessions(directory: String? = nil) async throws -> [OpencodeSessionListItem] {
        let args: [Any] = directory.map { [$0] } ?? []
        return try await call("opencode:list-sessions", args: args, as: [OpencodeSessionListItem].self) ?? []
    }

    /// The session's durable progress record (BET-790/791), or nil when it
    /// never reported / the record was cleared. Read-only `progress:get`.
    func progressGet(sessionID: String) async throws -> MantaProgress? {
        try await call("progress:get", args: [sessionID], as: MantaProgress.self)
    }

    /// Fetch a session's transcript.
    ///
    /// `limit` asks the box for only the most recent N messages (opencode's
    /// `?limit=` returns the tail, chronologically ordered). `slim` drops the
    /// part types this client never renders plus the duplicated copy of every
    /// tool's stdout that opencode writes into `state.metadata.output` — on a
    /// real 63-message session that is most of the payload. Both are opt-in on
    /// the wire; the desktop passes neither and still gets the full history.
    func messages(sessionId: String, limit: Int? = nil, slim: Bool = false, view: Bool = false) async throws -> [OpencodeMessage] {
        var opts: [String: Any] = [:]
        if let limit, limit > 0 { opts["limit"] = limit }
        if slim { opts["slim"] = true }
        // `view: true` asks the box to decide what the transcript means (turn footers, truncation — WS11 D8+).
        if view { opts["view"] = true }
        let args: [Any] = opts.isEmpty ? [sessionId] : [sessionId, opts]
        return try await call("opencode:messages", args: args, as: [OpencodeMessage].self) ?? []
    }

    /// `thread:get` — the sessions forming the conversation `sessionId` belongs to (`handoff-thread-1`).
    func thread(sessionId: String) async throws -> ChatThreadInfo {
        try await callRequired("thread:get", args: [sessionId], as: ChatThreadInfo.self)
    }

    /// `opencode:context` — the transcript-derived context breakdown for a
    /// session, same shape as the live `stream/context` frame's payload
    /// (`computeContextBreakdown`: `freshInput`, `cacheRead`, `cacheWrite`,
    /// `totalInput`, `pct`, `segments`). Returns nil when the transcript has
    /// no billed assistant turn yet. This is the idle/open fallback: the live
    /// `stream/context` frame is preferred when it arrives, but an existing
    /// conversation that is idle on open has no such frame, so the meter stays
    /// blank until this RPC fills it (BET-1030).
    func context(sessionId: String) async throws -> StreamContextPayload? {
        try await call("opencode:context", args: [sessionId], as: StreamContextPayload.self)
    }

    func sendPrompt(_ input: SendPromptInput) async throws {
        var argsDict: [String: Any] = [
            "sessionId": input.sessionId,
            "text": input.text,
        ]
        if let model = input.model {
            var modelDict: [String: Any] = [
                "providerID": model.providerID,
                "modelID": model.modelID,
            ]
            if let variant = model.variant {
                modelDict["variant"] = variant
            }
            argsDict["model"] = modelDict
        }
        if let agent = input.agent {
            argsDict["agent"] = agent
        }
        if let messageID = input.messageID {
            argsDict["messageID"] = messageID
        }
        if let delivery = input.delivery {
            argsDict["delivery"] = delivery
        }
        if let resend = input.resend {
            argsDict["resend"] = resend
        }
        if let spoken = input.spoken {
            argsDict["spoken"] = ["noteId": spoken.noteId, "recordedAt": spoken.recordedAt]
        }
        if let attachments = input.attachments {
            argsDict["attachments"] = attachments.map { attachment in
                var dict: [String: Any] = [
                    "remotePath": attachment.remotePath,
                    "mime": attachment.mime,
                ]
                if let filename = attachment.filename {
                    dict["filename"] = filename
                }
                return dict
            }
        }
        if let mentions = input.mentions {
            argsDict["mentions"] = mentions.map { mention in
                [
                    "name": mention.name,
                    "source": [
                        "value": mention.source.value,
                        "start": mention.source.start,
                        "end": mention.source.end,
                    ],
                ]
            }
        }
        _ = try await callVoid("opencode:prompt", args: [argsDict])
    }

    /// `agents:question-answer`. false: the box wants a tap first.
    func answerTaskQuestion(id: String, answers: [[String]], spoken: Bool, confirmed: Bool) async throws -> Bool {
        try await answerCall("agents:question-answer", ["id": id, "answers": answers], spoken, confirmed)
    }

    /// `agents:item-wait-answer` with a typed or spoken answer. false: the box wants a tap first.
    func answerItemWait(waitId: String, holdSeq: Int, answer: String, spoken: Bool, confirmed: Bool) async throws -> Bool {
        try await answerCall("agents:item-wait-answer",
                             ["waitId": waitId, "holdSeq": holdSeq, "answer": answer], spoken, confirmed)
    }

    private func answerCall(_ channel: String, _ payload: [String: Any], _ spoken: Bool, _ confirmed: Bool) async throws -> Bool {
        var payload = payload
        if spoken { payload["via"] = "voice" }
        if confirmed { payload["confirmed"] = true }
        return try await callRequired(channel, args: [payload], as: AnswerReply.self).accepted()
    }

    func permissions(sessionId: String? = nil) async throws -> [PermissionRequest] {
        let args: [Any] = sessionId.map { [$0] } ?? []
        return try await call("opencode:permissions", args: args, as: [PermissionRequest].self) ?? []
    }

    func permissionReply(requestId: String, reply: PermissionReply, sessionId: String? = nil) async throws {
        var dict: [String: Any] = [
            "requestId": requestId,
            "reply": reply.rawValue,
        ]
        if let sessionId {
            dict["sessionId"] = sessionId
        }
        _ = try await callVoid("opencode:permission-reply", args: [dict])
    }

    func questions(sessionId: String? = nil) async throws -> [QuestionRequest] {
        let args: [Any] = sessionId.map { [$0] } ?? []
        return try await call("opencode:questions", args: args, as: [QuestionRequest].self) ?? []
    }

    func questionReply(requestId: String, answers: [[String]], sessionId: String? = nil) async throws {
        var dict: [String: Any] = [
            "requestId": requestId,
            "answers": answers,
        ]
        if let sessionId {
            dict["sessionId"] = sessionId
        }
        _ = try await callVoid("opencode:question-reply", args: [dict])
    }

    func questionReject(requestId: String, sessionId: String? = nil) async throws {
        var dict: [String: Any] = [
            "requestId": requestId,
        ]
        if let sessionId {
            dict["sessionId"] = sessionId
        }
        _ = try await callVoid("opencode:question-reject", args: [dict])
    }

    func abort(sessionId: String) async throws {
        _ = try await callVoid("opencode:abort", args: [sessionId])
    }

    // MARK: - Pending messages (K4 / N1)

    /// `opencode:inbox` — the session's pending-message snapshot
    /// `{epoch, rev, items}` (K4). nil when the box answers null.
    func inbox(sessionId: String) async throws -> InboxSnapshot? {
        try await call("opencode:inbox", args: [sessionId], as: InboxSnapshot.self)
    }

    /// `opencode:inbox-cancel` — cancel one pending message (K4). The outcome
    /// comes from the box's authoritative evidence; an unrecognised outcome
    /// string decodes as `.unknown`.
    func inboxCancel(sessionId: String, id: String) async throws -> InboxCancelResult {
        try await callRequired(
            "opencode:inbox-cancel",
            args: [["sessionId": sessionId, "id": id]],
            as: InboxCancelResult.self
        )
    }

    /// `opencode:inbox-set-delivery` — move a pending message between "Now"
    /// (`steer`) and "After this turn" (`queue`) (N1).
    func inboxSetDelivery(sessionId: String, id: String, delivery: InboxDelivery) async throws -> InboxSetDeliveryResult {
        try await callRequired(
            "opencode:inbox-set-delivery",
            args: [["sessionId": sessionId, "id": id, "delivery": delivery.wire]],
            as: InboxSetDeliveryResult.self
        )
    }

    // MARK: - Session list + creation (S3 / BET-595)

    /// `tmux:list` — the grouped session list (projects → windows).
    func projects() async throws -> [MantaProject] {
        try await callRequired("tmux:list", args: [], as: [MantaProject].self)
    }

    /// `delegate:list` — the box's background-delegation jobs (BET-1213).
    /// No-arg returns ALL jobs, so a single fetch covers a `delegate` job and a
    /// `task` subagent the job store adopted; `sessionId` narrows it to the jobs
    /// that session started (matched on the PARENT session id). The engine
    /// returns a bare `DelegateJob[]`; a no-engine fallback returns
    /// `{jobs: []}` — `LenientDelegateJobs` accepts both, and skips a single
    /// malformed record instead of failing the whole list. A box that predates
    /// delegation answers with an unknown-channel error — that THROWS, and the
    /// caller decides whether it is fatal (it is not for the session list).
    func delegateList(sessionId: String? = nil) async throws -> [DelegateJob] {
        let args: [Any] = sessionId.map { [$0] } ?? []
        let data = try await transport(channel: "delegate:list", args: args)
        return try Self.decode(data, as: LenientDelegateJobs.self)?.jobs ?? []
    }

    /// `delegate:stop` — stop a running or paused background job. The box
    /// answers `{ok: true}`, or `{ok: false, error}` when the job is gone or
    /// already finished; a refusal THROWS so the caller can say why, instead of
    /// the tap reading as a success.
    func delegateStop(id: String) async throws {
        guard let result = try await call("delegate:stop", args: [id], as: DelegateStopResult.self) else {
            throw MantaError.transport("delegate:stop returned no result")
        }
        if result.ok != true {
            throw MantaError.server(result.error ?? "the job could not be stopped")
        }
    }

    /// `tmux:new-session` — create a new project (tmux session).
    /// The reply is normalised through `TmuxCreateResult`, which absorbs both
    /// the box's `{sessionId, windowIndex, projects}` object and the legacy
    /// bare `Project[]`.
    func newSession(_ input: NewSessionInput) async throws -> [MantaProject] {
        let dict: [String: Any] = [
            "name": input.name,
            "cwd": input.cwd,
            "windowName": input.windowName,
            "createDir": input.createDir,
            "chatMode": input.chatMode,
        ]
        return try await callRequired("tmux:new-session", args: [dict], as: TmuxCreateResult.self).projects
    }

    /// `tmux:new-window` — create a new session (window) in an existing project.
    /// A chat-mode window becomes a live opencode session the moment its first
    /// message is sent. The reply is normalised through `TmuxCreateResult`,
    /// which absorbs both the box's `{sessionId, windowIndex, projects}` object
    /// and the legacy bare `Project[]`.
    func newWindow(_ input: NewWindowInput) async throws -> [MantaProject] {
        var dict: [String: Any] = [
            "sessionName": input.sessionName,
            "windowName": input.windowName,
            "chatMode": input.chatMode,
        ]
        if let cwd = input.cwd { dict["cwd"] = cwd }
        return try await callRequired("tmux:new-window", args: [dict], as: TmuxCreateResult.self).projects
    }

    /// `opencode:fork-session` — fork a chat session into a new window (§7.2
    /// long-press Fork, and the chat overflow sheet). `messageID` is optional
    /// (fork at head when absent). Returns the NEW session id so the caller
    /// can navigate to the fork; nil when the box returns none.
    func forkSession(sessionId: String, sessionName: String, windowName: String, cwd: String? = nil, messageID: String? = nil) async throws -> String? {
        var dict: [String: Any] = [
            "sessionId": sessionId,
            "sessionName": sessionName,
            "windowName": windowName,
        ]
        if let cwd { dict["cwd"] = cwd }
        if let messageID { dict["messageID"] = messageID }
        let result: ForkSessionResult? = try await call("opencode:fork-session", args: [dict], as: ForkSessionResult.self)
        return result?.newSessionId
    }

    /// `opencode:clear-session` — start a fresh opencode session in the same
    /// window (the desktop `/clear`). Returns the new session id so the caller
    /// can re-point at it.
    func clearSession(sessionName: String, windowIndex: Int, cwd: String? = nil, title: String? = nil) async throws -> String? {
        var dict: [String: Any] = ["sessionName": sessionName, "windowIndex": windowIndex]
        if let cwd { dict["cwd"] = cwd }
        if let title { dict["title"] = title }
        let result = try await call("opencode:clear-session", args: [dict], as: ClearSessionResult.self)
        return result?.newSessionId
    }

    /// `agents:clear-chat` — Clear for Manta's own conversation: the box starts the new chat, records it as
    /// Manta's and moves the window showing `fromSessionId` onto it. Returns the new session id.
    func clearMantaChat(fromSessionId: String) async throws -> String? {
        let dict: [String: Any] = ["slug": MantaOwnChat.slug, "fromSessionId": fromSessionId]
        let result = try await call("agents:clear-chat", args: [dict], as: ClearMantaChatResult.self)
        return result?.sessionId
    }

    /// `opencode:vcs-branch` — the git branch for a working directory, or nil
    /// (not a repo, detached head, unreachable). Spawned locally by the box,
    /// so a terminal-side checkout is reflected on the next call.
    func vcsBranch(directory: String) async throws -> String? {
        try await call("opencode:vcs-branch", args: [directory], as: String.self)
    }

    /// `opencode:find-files` — ripgrep-backed file-name search under a
    /// directory (the desktop's `@`-file lookup channel). `directory` may be
    /// nil when the session doesn't thread one; the box then returns a
    /// browse-style listing. Result is a bare `[String]` of matching paths.
    func findFiles(query: String, directory: String? = nil) async throws -> [String] {
        var input: [String: Any] = ["query": query]
        if let directory { input["directory"] = directory }
        return try await call("opencode:find-files", args: [input], as: [String].self) ?? []
    }

    /// `tmux:rename-window` — rename a session (the row's name).
    func renameWindow(session: String, index: Int, newName: String) async throws {
        let dict: [String: Any] = [
            "sessionName": session,
            "windowIndex": index,
            "newName": newName,
        ]
        _ = try await callVoid("tmux:rename-window", args: [dict])
    }

    /// `tmux:select-window` — make a window the active one in its project.
    func selectWindow(session: String, index: Int) async throws {
        let dict: [String: Any] = [
            "sessionName": session,
            "windowIndex": index,
        ]
        _ = try await callVoid("tmux:select-window", args: [dict])
    }

    /// `fs:list-dirs` — directory path completion for the folder picker.
    func listDirs(_ partial: String) async throws -> [String] {
        try await call("fs:list-dirs", args: [partial], as: [String].self) ?? []
    }

    // MARK: - Composer extras (S5 / BET-597)

    /// `opencode:models` — models from CONNECTED providers only (no API keys).
    func models() async throws -> [OpencodeModel] {
        try await call("opencode:models", args: [], as: [OpencodeModel].self) ?? []
    }

    /// `opencode:default-model` — the configured global default, or nil when
    /// opencode picks its own.
    func defaultModel() async throws -> OpencodeModelID? {
        try await call("opencode:default-model", args: [], as: OpencodeModelID.self)
    }

    /// `opencode:agents` — the box's named agents (plan primary agent, etc).
    /// Feeds the plan-mode toggle's availability (BET-952).
    func agents() async throws -> [OpencodeAgent] {
        try await call("opencode:agents", args: [], as: [OpencodeAgent].self) ?? []
    }

    /// `opencode:session-agent` — the agent opencode currently has attached to
    /// this session ("plan", "build", …). Authoritative: a session put into
    /// plan mode outside this device is only discoverable this way. Nil when
    /// absent / unknown / the box erred — failure is non-fatal (the caller
    /// keeps its stored value).
    func sessionAgent(sessionId: String) async throws -> String? {
        try await call("opencode:session-agent", args: [sessionId], as: String.self)
    }

    /// `opencode:compact-session` — free context for the voice `compact` action.
    func compactSession(sessionId: String) async throws {
        _ = try await callVoid("opencode:compact-session", args: [sessionId])
    }

    /// Upload raw bytes to `POST /api/upload?session=<project>` with the
    /// `X-Filename` header (unchanged endpoint, already serving the desktop).
    /// Returns the remote absolute path the box stored.
    func upload(project: String, filename: String, data: Data) async throws -> String {
        try await uploadRequest(project: project, filename: filename, data: data).path
    }

    /// Upload a file from disk. A large one goes in pieces read one at a time: a
    /// tunnel caps one request at 100 MB, and the whole file may not fit in memory.
    func upload(project: String, filename: String, fileURL: URL) async throws -> String {
        let pieceBytes = 16 * 1024 * 1024
        let handle = try FileHandle(forReadingFrom: fileURL)
        defer { try? handle.close() }
        let total = Int(try handle.seekToEnd())
        try handle.seek(toOffset: 0)
        func whole() async throws -> String {
            try handle.seek(toOffset: 0)
            return try await upload(project: project, filename: filename, data: try handle.readToEnd() ?? Data())
        }
        if total <= pieceBytes { return try await whole() }

        let batch = "\(Int(Date().timeIntervalSince1970 * 1000))\(Int.random(in: 0..<1_000_000))"
        var path = ""
        var sent = 0
        while sent < total {
            guard let piece = try handle.read(upToCount: pieceBytes), !piece.isEmpty else {
                throw MantaError.transport("the file changed while it was being uploaded")
            }
            var headers = ["X-Batch-Id": batch]
            var name = filename
            if sent > 0 {
                headers["X-Upload-Offset"] = String(sent)
                name = (path as NSString).lastPathComponent
            } else {
                // The whole size, so a server without room refuses before the rest is sent.
                headers["X-Upload-Size"] = String(total)
            }
            let reply = try await uploadRequest(project: project, filename: name, data: piece, headers: headers)
            sent += piece.count
            if reply.size != sent {
                // A box that doesn't say the size can't take pieces: send the file in one request.
                if path.isEmpty && reply.size == nil { return try await whole() }
                throw MantaError.transport("the upload is incomplete")
            }
            path = reply.path
        }
        return path
    }

    private func uploadRequest(
        project: String, filename: String, data: Data, headers: [String: String] = [:]
    ) async throws -> (path: String, size: Int?) {
        let query = URLQueryItem(name: "session", value: project)
        var url = serverURL.appendingPathComponent("api").appendingPathComponent("upload")
        url.append(queryItems: [query])

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        if let token = tokenProvider(), !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        let encodedName = filename.addingPercentEncoding(withAllowedCharacters: .urlHostAllowed) ?? filename
        request.setValue(encodedName, forHTTPHeaderField: "X-Filename")
        request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        request.httpBody = data

        let (dataOut, response) = try await session.data(for: request)
        if let http = response as? HTTPURLResponse, http.statusCode == 401 {
            throw MantaError.authRequired
        }
        guard let object = (try JSONSerialization.jsonObject(with: dataOut) as? [String: Any]) else {
            throw MantaError.transport("invalid upload envelope")
        }
        if let error = object["error"] as? String, !error.isEmpty {
            throw MantaError.server(error)
        }
        guard let path = object["path"] as? String, !path.isEmpty else {
            throw MantaError.transport("upload returned no path")
        }
        return (path, object["size"] as? Int)
    }

    /// `schedule:list` — scheduled-prompt jobs, filtered to the session when a
    /// sessionId is given. BET-627 uses the count for the sheet's live badge.
    func listSchedules(sessionId: String? = nil) async throws -> [ScheduledJob] {
        let args: [Any] = sessionId.map { [$0] } ?? []
        return try await call("schedule:list", args: args, as: [ScheduledJob].self) ?? []
    }

    /// `secrets:list` — secret METADATA only (values never leave the box).
    func listSecrets(sessionId: String? = nil) async throws -> [SecretMeta] {
        let args: [Any] = sessionId.map { [$0] } ?? []
        return try await call("secrets:list", args: args, as: [SecretMeta].self) ?? []
    }

    /// `schedule:delete` — delete a scheduled-prompt job by its id.
    /// `args[0]` is the job `id` (a `ScheduledJob.id`).
    func deleteSchedule(id: String) async throws {
        _ = try await call("schedule:delete", args: [id], as: VoidResult.self)
    }

    /// `secrets:set` — store (or upsert) a secret. The value travels to the box
    /// and is never returned or rendered again; only the metadata comes back.
    func setSecret(_ input: SecretInput) async throws -> SecretSetResult {
        try await callRequired("secrets:set", args: [try jsonObject(input)], as: SecretSetResult.self)
    }

    /// `secrets:delete` — delete a secret by its store id (a `SecretMeta.id`).
    func deleteSecret(id: String) async throws {
        _ = try await call("secrets:delete", args: [id], as: VoidResult.self)
    }

    /// `outbox:list` — agent-pushed artifacts scoped to the session (the box's
    /// `~/.manta-outbox/` row shape from `src/server/outbox.mjs`). Non-
    /// destructive: entries expire via the box's TTL sweep, not on download.
    func listOutbox(sessionId: String? = nil) async throws -> [OutboxFile] {
        let args: [Any] = sessionId.map { [$0] } ?? []
        return try await call("outbox:list", args: args, as: [OutboxFile].self) ?? []
    }

    /// `serve-page:list` — the box's published serve-page registry (read-only;
    /// `manta-server` owned, written by the `serve_page`/`stop_page` tools).
    /// BET-822 feeds these into the artifacts card's Links tab.
    func servePageList() async throws -> [ServedPageMeta] {
        try await call("serve-page:list", args: [], as: [ServedPageMeta].self) ?? []
    }

    /// `usage:list` — the box's cached subscription-plan snapshots (BET-824).
    /// Per-provider `UsageWindow[]` for the plan the box polls itself (the 5-
    /// hour `session` + 7-day `weekly` windows). The box refreshes its own
    /// snapshot on its 3-minute poll; the chat re-reads this channel on its
    /// own 60s cadence.
    func usageList() async throws -> [UsageSnapshot] {
        try await call("usage:list", args: [], as: [UsageSnapshot].self) ?? []
    }

    // MARK: - Accounts / seats (multi-account phase 3)
    //
    // The `accounts:*` channels of the contract in
    // docs/superpowers/specs/2026-10-08-multi-account-subscriptions-design.md §8.
    // Every call sends its payload as a SINGLE object (`args: [dict]`), the wire
    // rule pinned by MantaActionRPCWireTests. A refusal arrives either as the
    // rpc envelope's `error` (thrown by `transport`/`decode`) or as a `{error}`
    // result body; both surface as `MantaError.server(code)`.

    /// `accounts:list` — every provider with at least one seat: accounts →
    /// seats with their latest windows, the mode, the active seat and the
    /// seat a new conversation would go to. An absent result is "no
    /// providers", the box's honest empty answer.
    func accountsList() async throws -> [AccountsProvider] {
        let reply = try await call("accounts:list", args: [[String: Any]()], as: AccountsListReply.self)
        return reply?.providers ?? []
    }

    /// `accounts:session-seat` — the seat a conversation is on, or nil when it
    /// has no assignment (the box answers null).
    func accountsSessionSeat(sessionId: String) async throws -> SessionSeat? {
        try await call("accounts:session-seat", args: [["sessionId": sessionId]], as: SessionSeat.self)
    }

    /// `accounts:set-mode` — Manual / Automatic for a provider.
    func accountsSetMode(provider: String, mode: AccountsMode) async throws -> AccountsProvider {
        try await accountsAction("accounts:set-mode", ["provider": provider, "mode": mode.rawValue])
    }

    /// `accounts:set-active` — manual mode: every conversation of the provider
    /// uses this seat from its next request.
    func accountsSetActive(provider: String, seatId: String) async throws -> AccountsProvider {
        try await accountsAction("accounts:set-active", ["provider": provider, "seatId": seatId])
    }

    /// `accounts:rename` — relabel an account or a seat (`kind` is "account" or
    /// "seat"). The box validates the label (trimmed, 1–40 chars).
    func accountsRename(provider: String, kind: String, id: String, label: String) async throws -> AccountsProvider {
        try await accountsAction("accounts:rename", ["provider": provider, "kind": kind, "id": id, "label": label])
    }

    /// `accounts:remove-seat` — removing the live seat switches the box to another seat
    /// first; a provider's only seat is refused with `last-seat`.
    func accountsRemoveSeat(provider: String, seatId: String) async throws -> AccountsProvider {
        try await accountsAction("accounts:remove-seat", ["provider": provider, "seatId": seatId])
    }

    /// `accounts:add-seat` — start signing a new seat in. The `connect` it
    /// returns is the desktop's connect-flow shape, which this client has no
    /// flow for (no screen calls this yet — iOS points the user at the
    /// desktop); it is exposed so the channel set is complete.
    func accountsAddSeat(provider: String, accountId: String? = nil, label: String? = nil) async throws -> AddSeatReply {
        var payload: [String: Any] = ["provider": provider]
        if let accountId { payload["accountId"] = accountId }
        if let label { payload["label"] = label }
        let object = try await callRequired("accounts:add-seat", args: [payload], as: [String: JSONValue].self)
        if case .string(let code)? = object["error"], !code.isEmpty { throw AccountsRefusal(code: code, message: Self.accountsMessage(object)) }
        guard case .string(let seatId)? = object["seatId"], !seatId.isEmpty else {
            throw MantaError.transport("accounts:add-seat returned no seat")
        }
        return AddSeatReply(seatId: seatId, connect: object["connect"])
    }

    /// `accounts:seat-status` — poll a sign-in started by `accountsAddSeat`.
    func accountsSeatStatus(seatId: String) async throws -> SeatStatusReply {
        try await callRequired("accounts:seat-status", args: [["seatId": seatId]], as: SeatStatusReply.self)
    }

    /// `accounts:add-seat-confirm` — place a seat the box held back as
    /// "different-org", as a new account or in the requested one.
    func accountsAddSeatConfirm(seatId: String, newAccount: Bool) async throws -> AccountsProvider {
        try await accountsAction("accounts:add-seat-confirm", ["seatId": seatId, "newAccount": newAccount])
    }

    /// `accounts:cancel-seat` — abort a sign-in and delete its directory.
    func accountsCancelSeat(seatId: String) async throws {
        _ = try await callVoid("accounts:cancel-seat", args: [["seatId": seatId]])
    }

    /// One mutating channel that answers the changed `ProviderView`.
    private func accountsAction(_ channel: String, _ payload: [String: Any]) async throws -> AccountsProvider {
        let reply = try await callRequired(channel, args: [payload], as: AccountsActionReply.self)
        if let code = reply.error { throw AccountsRefusal(code: code, message: reply.message ?? AccountsCopy.fallback) }
        guard let provider = reply.provider else {
            throw MantaError.transport("\(channel) returned no provider")
        }
        return provider
    }

    /// Fetch a file's bytes via `GET {serverURL}/api/peek?path=<box path>` with
    /// the bearer token. The box resolves `~` and path-traversal-guards the
    /// result to the home dir, so it serves BOTH transcript file parts (the
    /// `pathOnly` href stripped of `file://`) and outbox rows uniformly. Used
    /// by QuickLook staging, which needs a local file (BET-822). A non-2xx
    /// THROWS — a missing/denied file must be a visible failure, never a silent
    /// empty preview.
    func peekFile(path: String) async throws -> Data {
        var url = serverURL.appendingPathComponent("api").appendingPathComponent("peek")
        url.append(queryItems: [URLQueryItem(name: "path", value: path)])

        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        if let token = tokenProvider(), !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }

        let (data, response) = try await session.data(for: request)
        if let http = response as? HTTPURLResponse, http.statusCode == 401 {
            throw MantaError.authRequired
        }
        if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
            if let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let error = object["error"] as? String, !error.isEmpty {
                throw MantaError.server(error)
            }
            throw MantaError.server("peek failed (\(http.statusCode))")
        }
        return data
    }

    /// Download an outbox file's bytes via `GET {serverURL}/api/download?path=`
    /// with the bearer token. The box path-traversal-guards `path` to the
    /// outbox root, so a `403 "path outside outbox"` / `404` must THROW rather
    /// than surface as a successful empty `Data` (BET-750). Non-destructive:
    /// the source stays on the box until the TTL sweep.
    func downloadOutboxFile(path: String) async throws -> Data {
        var url = serverURL.appendingPathComponent("api").appendingPathComponent("download")
        url.append(queryItems: [URLQueryItem(name: "path", value: path)])

        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        if let token = tokenProvider(), !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }

        let (data, response) = try await session.data(for: request)
        if let http = response as? HTTPURLResponse, http.statusCode == 401 {
            throw MantaError.authRequired
        }
        if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
            // Non-2xx: the box replies `{error: "…"}` (e.g. "path outside
            // outbox") — surface that text rather than an empty `Data`.
            if let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let error = object["error"] as? String, !error.isEmpty {
                throw MantaError.server(error)
            }
            throw MantaError.server("download failed (\(http.statusCode))")
        }
        return data
    }

    /// `voice:transcribe` — ship recorded audio (base64 over the JSON RPC
    /// wire, as the desktop shim does) to the box's Groq transcription.
    /// Returns the transcribed text, or nil when the clip was empty.
    func voiceTranscribe(data: Data, mime: String) async throws -> String? {
        let input: [String: Any] = [
            "buffer": data.base64EncodedString(),
            "mime": mime,
        ]
        try await Task.sleep(nanoseconds: 0)
        let result: [String: JSONValue]? = try await call("voice:transcribe", args: [input], as: [String: JSONValue].self)
        return ChatJSON.string(result?["text"])
    }

    // MARK: - Voice notes (BET-1029)

    /// Store a voice clip AND transcribe it in ONE round trip (`POST
    /// /api/voice?session=<id>`). The box owns both; splitting them would leave
    /// orphaned audio on a failure. Body is the RAW bytes (octet-stream), with
    /// `x-mime`, `x-duration-ms` and `x-peaks` (base64 of the peak bytes) — the
    /// exact contract in `src/renderer/api/httpApi.ts` / `src/server/index.mjs`.
    ///
    /// `noteID` is the phone's own id for the recording: the box stores one note
    /// per id, so sending it again after an unclear failure adds no copy.
    ///
    /// Throws `MantaError.storedButUntranscribed(id:)` for HTTP 409 — the clip
    /// WAS stored but transcription failed; the caller keeps the note (with its
    /// id) and offers Retry rather than discarding the recording.
    func uploadVoiceNote(sessionId: String, noteID: String, audio: Data, mime: String,
                         durationMs: Int, peaks: [UInt8]) async throws -> VoiceNote {
        var url = serverURL.appendingPathComponent("api").appendingPathComponent("voice")
        url.append(queryItems: [URLQueryItem(name: "session", value: sessionId)])

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        if let token = tokenProvider(), !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        request.setValue(mime, forHTTPHeaderField: "x-mime")
        request.setValue(noteID, forHTTPHeaderField: "x-note-id")
        request.setValue(String(durationMs), forHTTPHeaderField: "x-duration-ms")
        request.setValue(Data(peaks).base64EncodedString(), forHTTPHeaderField: "x-peaks")
        request.httpBody = audio

        let (dataOut, response) = try await session.data(for: request)
        if let http = response as? HTTPURLResponse, http.statusCode == 401 {
            throw MantaError.authRequired
        }
        if let http = response as? HTTPURLResponse, http.statusCode == 409 {
            let id = ((try? JSONSerialization.jsonObject(with: dataOut) as? [String: Any])??["id"]) as? String ?? ""
            throw MantaError.storedButUntranscribed(noteID: id)
        }
        guard let object = (try? JSONSerialization.jsonObject(with: dataOut)) as? [String: Any] else {
            throw MantaError.transport("invalid voice upload envelope")
        }
        if let error = object["error"] as? String, !error.isEmpty {
            throw MantaError.server(error)
        }
        // The phone deletes its copy on success, so success must be explicit.
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status), let storedID = object["id"] as? String, !storedID.isEmpty else {
            throw MantaError.server("voice upload failed (\(status))")
        }
        return VoiceNote(
            id: storedID,
            sessionId: sessionId,
            transcript: object["transcript"] as? String ?? "",
            mime: mime,
            durationMs: durationMs,
            peaks: peaks,
            createdAt: Int(Date().timeIntervalSince1970 * 1000),
            expiresAt: object["expiresAt"] as? Int,
            audioAvailable: true
        )
    }

    /// `voice:list-notes` — note metadata only (no audio bytes), oldest first,
    /// filtered to the session. Peak bytes are decoded from the wire's base64.
    func voiceNotes(sessionId: String) async throws -> [VoiceNote] {
        try await call("voice:list-notes", args: [["sessionId": sessionId]], as: [VoiceNote].self) ?? []
    }

    /// Stream a note's audio bytes back (`GET /api/voice/<id>`), bearer auth
    /// (cannot ride a URL or an `<audio src>`). Non-2xx THROWS — a missing or
    /// swept clip must be a visible failure.
    func voiceNoteAudio(id: String) async throws -> Data {
        let url = serverURL.appendingPathComponent("api/voice/\(id)")
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        if let token = tokenProvider(), !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        let (data, response) = try await session.data(for: request)
        if let http = response as? HTTPURLResponse, http.statusCode == 401 {
            throw MantaError.authRequired
        }
        if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
            throw MantaError.server("voice audio unavailable (\(http.statusCode))")
        }
        return data
    }

    /// Re-run transcription for a note whose transcript came back empty (the
    /// 409 path). 200 → transcript present; 409 → failed again.
    func retryVoiceNote(id: String) async throws -> VoiceNote {
        let url = serverURL.appendingPathComponent("api/voice/\(id)/retry")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        if let token = tokenProvider(), !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        let (dataOut, response) = try await session.data(for: request)
        if let http = response as? HTTPURLResponse, http.statusCode == 401 {
            throw MantaError.authRequired
        }
        if let http = response as? HTTPURLResponse, http.statusCode == 409 {
            throw MantaError.storedButUntranscribed(noteID: id)
        }
        if let http = response as? HTTPURLResponse, http.statusCode == 404 {
            throw VoiceRecordingGone()
        }
        if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
            throw MantaError.server("retry failed (\(http.statusCode))")
        }
        guard let object = (try? JSONSerialization.jsonObject(with: dataOut)) as? [String: Any] else {
            throw MantaError.transport("invalid retry envelope")
        }
        if let error = object["error"] as? String, !error.isEmpty {
            throw MantaError.server(error)
        }
        return VoiceNote(
            id: object["id"] as? String ?? id,
            sessionId: "",
            transcript: object["transcript"] as? String ?? "",
            mime: "audio/mp4",
            durationMs: 0,
            peaks: [],
            createdAt: 0,
            expiresAt: nil,
            audioAvailable: true
        )
    }

    /// `git:list-worktrees` — git worktree fan-out detection for a folder.
    func listWorktrees(_ cwd: String) async throws -> [MantaWorktree] {
        try await call("git:list-worktrees", args: [cwd], as: [MantaWorktree].self) ?? []
    }

    /// `config:update` — persist a config patch (e.g. `pinnedWindows`,
    /// `hapticsEnabled`). Returns the merged config object.
    func configUpdate(_ patch: [String: Any]) async throws -> [String: JSONValue]? {
        try await call("config:update", args: [patch], as: [String: JSONValue].self)
    }

    /// `config:get` — read the full config (e.g. `pinnedWindows`, `hapticsEnabled`).
    func configGet() async throws -> [String: JSONValue]? {
        try await call("config:get", args: [], as: [String: JSONValue].self)
    }

    // MARK: - Model prefs (BET-1282)

    /// `model-prefs:get` — the whole box model-prefs store
    /// (`{ sessions, recents }`), nil when the box doesn't answer. The per-session
    /// selection + recents used to live in UserDefaults; they now live box-side
    /// (`src/server/modelPrefs.mjs`, BET-1279) so they follow the user between
    /// devices. This is the SINGLE read of that store on iOS — the shared
    /// `ChatModelPrefs` cache fetches it once and refetches on the bus event.
    func modelPrefsGet() async throws -> ModelPrefsState? {
        try await call("model-prefs:get", args: [], as: ModelPrefsState.self)
    }

    /// `model-prefs:set` — mutate the box store. A call may carry a session
    /// upsert/delete (via `selection`, where an explicit JSON `null` deletes
    /// the session) and/or a `recents` replace. Mirrors the desktop
    /// `modelPrefsSet` (`src/renderer/modelPrefs.ts`). Fire-and-forget from
    /// `ChatModelPrefs`; a client refetching its own write is a harmless no-op.
    func modelPrefsSet(sessionId: String?, selection: ModelPrefsSelection?, recents: [ModelChoice]?) async throws {
        var payload: [String: Any] = [:]
        if let sessionId { payload["sessionId"] = sessionId }
        if let selection {
            payload["selection"] = try jsonAny(selection)
        } else if sessionId != nil {
            // Explicit JSON null DELETES the session. The box's `{...i}` merge
            // skips an ABSENT key, so a clear (nil selection) must send null,
            // not omit the key — otherwise the box treats it as a recents-only call.
            payload["selection"] = NSNull()
        }
        if let recents { payload["recents"] = try jsonAny(recents) }
        _ = try await callVoid("model-prefs:set", args: [payload])
    }

    /// `model-prefs:seed` — one-shot, non-destructive migration write
    /// (`{ sessions?, recents? }`). Used once after the box store ships to seed
    /// the old device-local values; the server never overwrites an existing key.
    func modelPrefsSeed(sessions: [String: ModelPrefsSelection], recents: [ModelChoice]) async throws {
        var payload: [String: Any] = [:]
        if !sessions.isEmpty { payload["sessions"] = try jsonAny(sessions) }
        if !recents.isEmpty { payload["recents"] = try jsonAny(recents) }
        _ = try await callVoid("model-prefs:seed", args: [payload])
    }

    // MARK: - Auto-handoff (spec 2026-10-26-auto-handoff §15)

    // Every handoff channel takes ONE object (`args: [dict]`), the shape pinned
    // by MantaActionRPCWireTests. A refusal arrives as the rpc `error` string
    // and surfaces as `MantaError.server`.

    /// `handoff:create` — make a handoff record for a session. `action` is
    /// `suggest` (a card) or `handoff`; `trigger` says who asked.
    func handoffCreate(sessionId: String, trigger: String, action: String, goal: String? = nil) async throws -> HandoffRecord {
        var dict: [String: Any] = ["sessionId": sessionId, "trigger": trigger, "action": action]
        if let goal, !goal.isEmpty { dict["goal"] = goal }
        return try await callRequired("handoff:create", args: [dict], as: HandoffEnvelope.self).handoff
    }

    /// `handoff:list` — the records where the session is `from` or `to`, its
    /// links, and the continuation it carries (armed preamble / draft).
    func handoffList(sessionId: String) async throws -> HandoffListResult {
        try await callRequired("handoff:list", args: [["sessionId": sessionId]], as: HandoffListResult.self)
    }

    /// `handoff:get` — one record; an expired one is refused with an `expired` error.
    func handoffGet(id: String) async throws -> HandoffRecord {
        try await callRequired("handoff:get", args: [["id": id]], as: HandoffEnvelope.self).handoff
    }

    /// `handoff:start` — begin a ready handoff: `how` = replacement (`clear`) or
    /// branch (`new-session`); `disposition` = `send` or `draft`.
    func handoffStart(id: String, how: HandoffHow, disposition: HandoffDisposition, text: String? = nil) async throws -> HandoffRecord {
        var dict: [String: Any] = ["id": id, "how": how.rawValue, "disposition": disposition.rawValue]
        if let text { dict["text"] = text }
        return try await callRequired("handoff:start", args: [dict], as: HandoffEnvelope.self).handoff
    }

    /// `handoff:retry` — regenerate a failed handoff and return it to `ready`.
    func handoffRetry(id: String) async throws -> HandoffRecord {
        try await callRequired("handoff:retry", args: [["id": id]], as: HandoffEnvelope.self).handoff
    }

    /// `handoff:draft-consumed` — tell the box this client has the draft (call
    /// only after persisting it locally). The revision is echoed as sent.
    func handoffDraftConsumed(id: String, draftRevision: JSONValue) async throws {
        let revision = MantaSettingsLogic.anyValue(draftRevision)
        _ = try await callVoid("handoff:draft-consumed", args: [["id": id, "draftRevision": revision]])
    }

    /// `POST /push/register-apns` — hand the APNs device token to the box
    /// (server mirror of the /rpc/push:register-apns channel; both call
    /// push.addApnsToken, see src/server/index.mjs). Fire-and-forget from the
    /// push service; a failure here just means the box doesn't push to the
    /// device (the token is re-sent on the next registration).
    func registerApnsToken(_ token: String) async throws {
        var request = URLRequest(url: serverURL.appendingPathComponent("push/register-apns"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let tokenValue = tokenProvider(), !tokenValue.isEmpty {
            request.setValue("Bearer \(tokenValue)", forHTTPHeaderField: "Authorization")
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: ["token": token])
        let (_, response) = try await session.data(for: request)
        if let http = response as? HTTPURLResponse, http.statusCode == 401 {
            throw MantaError.authRequired
        }
    }

    /// `POST /push/focus` — tell the box which session the user is looking at so
    /// its router suppresses redundant pushes (mirrors the desktop's presence
    /// heartbeat; the endpoint + suppression logic already exist server-side).
    func reportFocus(sessionId: String?, visible: Bool) async throws {
        var request = URLRequest(url: serverURL.appendingPathComponent("push/focus"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let tokenValue = tokenProvider(), !tokenValue.isEmpty {
            request.setValue("Bearer \(tokenValue)", forHTTPHeaderField: "Authorization")
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "sessionId": sessionId as Any, "visible": visible,
        ])
        _ = try await session.data(for: request)
    }

    /// `GET /api/upgrade` (contract K3) — the box's upgrade status, or nil when
    /// the box predates the API (404): an old box is never "upgrading". Throws on
    /// a transport failure so a caller polling through a manta-server restart
    /// keeps its last answer instead of concluding "idle" from an error.
    func upgradeStatus() async throws -> UpgradeStatus? {
        var request = URLRequest(url: serverURL.appendingPathComponent("api").appendingPathComponent("upgrade"))
        request.httpMethod = "GET"
        request.timeoutInterval = 5
        if let token = tokenProvider(), !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        let (data, response) = try await session.data(for: request)
        if let http = response as? HTTPURLResponse {
            if http.statusCode == 401 { throw MantaError.authRequired }
            if http.statusCode == 404 { return nil }
            if http.statusCode >= 400 {
                throw MantaError.server("upgrade status failed (\(http.statusCode))")
            }
        }
        guard let status = UpgradeStatus.parse(data) else {
            throw MantaError.transport("unrecognised upgrade status")
        }
        return status
    }

    /// `GET /artifact-pages/<id>` from the paired address, signed in, for the
    /// page viewer. No cookie goes either way, a redirect is not followed, and a
    /// page that arrives without its sandbox policy is not shown.
    func pageDocument(id: String) async throws -> PageDocument {
        guard let url = PageAddress.url(server: serverURL, id: id) else {
            throw MantaError.transport("bad page address")
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        request.httpShouldHandleCookies = false
        if let token = tokenProvider(), !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        let (data, response) = try await session.data(for: request, delegate: NoRedirects())
        guard let http = response as? HTTPURLResponse else { throw MantaError.transport("no answer") }
        switch http.statusCode {
        case 200: break
        case 401: throw MantaError.authRequired
        case 404: throw PageGone()
        case 502, 503, 504: throw MantaError.transport("your box can’t be reached")
        default: throw MantaError.server("your box answered \(http.statusCode)")
        }
        guard let csp = http.value(forHTTPHeaderField: "Content-Security-Policy"), csp.contains("sandbox") else {
            throw MantaError.server("it arrived without its protection")
        }
        return PageDocument(id: id, html: data, csp: csp)
    }

    /// `GET /api/version` — the capability read (WS11 D1). Unlike `serverVersion()`
    /// (an RPC that answers 503 while the box migrates) this route is upgrade-exempt,
    /// so it still answers mid-upgrade. 401 → `authRequired`; any other failure is
    /// an error (never "an old box": a body without `capabilities` is that). Lives
    /// here, not in `+Settings`, because it needs the private transport members.
    func apiVersion() async throws -> ServerVersionInfo {
        var request = URLRequest(url: serverURL.appendingPathComponent("api").appendingPathComponent("version"))
        request.httpMethod = "GET"
        request.timeoutInterval = 5
        if let token = tokenProvider(), !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        let (data, response) = try await session.data(for: request)
        if let http = response as? HTTPURLResponse {
            if http.statusCode == 401 { throw MantaError.authRequired }
            if http.statusCode >= 400 { throw MantaError.server("version check failed (\(http.statusCode))") }
        }
        guard let info = try? JSONDecoder().decode(ServerVersionInfo.self, from: data) else {
            throw MantaError.transport("unrecognised version response")
        }
        return info
    }

    // MARK: - Transport + envelope

    static func makeRequest(serverURL: URL, channel: String, args: [Any], token: String?) throws -> URLRequest {
        let base = serverURL.appendingPathComponent("rpc").appendingPathComponent(channel)
        var request = URLRequest(url: base)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let token, !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        let body: [String: Any] = ["args": args]
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        return request
    }

    static func decode<D: Decodable>(_ data: Data, as type: D.Type) throws -> D? {
        guard let object = (try JSONSerialization.jsonObject(with: data) as? [String: Any]) else {
            throw MantaError.transport("invalid rpc envelope")
        }
        if let error = object["error"] as? String, !error.isEmpty {
            throw MantaError.server(error)
        }
        guard let result = object["result"], !(result is NSNull) else {
            return nil
        }
        // `.fragmentsAllowed` is load-bearing, not defensive. A channel whose
        // result is a bare string or number (opencode:vcs-branch returns
        // "main") is a valid JSON FRAGMENT, and re-serialising one without this
        // option does not fail gracefully — NSJSONSerialization raises
        // NSInvalidArgumentException ("Invalid top-level type in JSON write"),
        // an Objective-C exception that Swift cannot catch, so the whole app
        // died the moment any such channel was called.
        let resultData = try JSONSerialization.data(withJSONObject: result, options: [.fragmentsAllowed])
        return try JSONDecoder().decode(type, from: resultData)
    }

    /// `failOnServerError`: a 5xx throws `BoxFailed`, so it is never read as the box's answer.
    func call<D: Decodable>(_ channel: String, args: [Any], as type: D.Type,
                            failOnServerError: Bool = false) async throws -> D? {
        let data = try await transport(channel: channel, args: args, failOnServerError: failOnServerError)
        return try Self.decode(data, as: type)
    }

    /// Like `call`, but for a channel whose result is never legitimately
    /// absent. `decode` returns nil for a missing-or-null `result`, and a
    /// caller that folds that into an empty collection cannot tell a box that
    /// answered "nothing" from one that did not answer at all — which is how a
    /// box full of sessions came up blank, and reported as a success.
    func callRequired<D: Decodable>(_ channel: String, args: [Any], as type: D.Type,
                                    failOnServerError: Bool = false) async throws -> D {
        guard let value = try await call(channel, args: args, as: type, failOnServerError: failOnServerError) else {
            throw MantaError.transport("\(channel) returned no result")
        }
        return value
    }

    func callVoid(_ channel: String, args: [Any]) async throws -> VoidResult? {
        let data = try await transport(channel: channel, args: args)
        return try Self.decode(data, as: VoidResult.self)
    }

    /// Encode any `Encodable` to a JSON-compatible object or array (`Any`) for
    /// an RPC payload. Unlike `jsonObject`, this does not require a top-level
    /// dictionary, so arrays (e.g. `model-prefs:set` recents) encode too.
    func jsonAny(_ value: some Encodable) throws -> Any {
        let data = try JSONEncoder().encode(value)
        return try JSONSerialization.jsonObject(with: data)
    }

    /// Encode an `Encodable` payload (e.g. `SecretInput`) back into the
    /// `[String: Any]` JSON-object shape the RPC transport serialises. Nil
    /// optional properties are omitted, matching the box's `{...i}` merge.
    func jsonObject(_ value: some Encodable) throws -> [String: Any] {
        guard let object = try jsonAny(value) as? [String: Any] else {
            throw MantaError.transport("payload is not a JSON object")
        }
        return object
    }

    private func transport(channel: String, args: [Any], failOnServerError: Bool = false) async throws -> Data {
        let request = try Self.makeRequest(serverURL: serverURL, channel: channel, args: args, token: tokenProvider())
        let (data, response) = try await session.data(for: request)
        if let http = response as? HTTPURLResponse, http.statusCode == 401 {
            throw MantaError.authRequired
        }
        // K3: a box in upgrade mode answers every data route `503 {upgrade:true}`.
        // Tell the upgrade screen so the user lands on "Your box is upgrading"
        // instead of an app full of unexplained errors. The call still returns
        // its body as before (the caller surfaces `error: "box upgrading"`).
        if let http = response as? HTTPURLResponse,
           UpgradeStatus.isUpgradeRefusal(statusCode: http.statusCode, body: data) {
            UpgradeRefusalNotice.post()
        }
        if failOnServerError, let http = response as? HTTPURLResponse {
            try BoxFailed.check(status: http.statusCode, body: data)
        }
        return data
    }
}

private final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

struct VoidResult: Decodable {}

/// The `delegate:stop` reply: `{ok: true}`, or `{ok: false, error, status?}`.
private struct DelegateStopResult: Decodable {
    let ok: Bool?
    let error: String?
}

/// The `opencode:fork-session` reply is `{ newSessionId, projects }`; only the
/// new session id is consumed by callers (to navigate to the fork). The extra
/// keys are ignored by decoding.
private struct ForkSessionResult: Decodable {
    let newSessionId: String?
}

private struct ClearSessionResult: Decodable {
    let newSessionId: String?
}

private struct ClearMantaChatResult: Decodable {
    let sessionId: String?
}
