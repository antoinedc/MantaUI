import Foundation

enum JSONValue: Codable, Equatable, Sendable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case object([String: JSONValue])
    case array([JSONValue])
    case null

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Double.self) {
            self = .number(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([JSONValue].self) {
            self = .array(value)
        } else if let value = try? container.decode([String: JSONValue].self) {
            self = .object(value)
        } else {
            throw DecodingError.dataCorruptedError(
                in: container,
                debugDescription: "unexpected JSON value"
            )
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let value): try container.encode(value)
        case .number(let value): try container.encode(value)
        case .bool(let value): try container.encode(value)
        case .object(let value): try container.encode(value)
        case .array(let value): try container.encode(value)
        case .null: try container.encodeNil()
        }
    }
}

private struct DynamicCodingKey: CodingKey {
    var stringValue: String
    var intValue: Int?

    init?(stringValue: String) {
        self.stringValue = stringValue
        self.intValue = nil
    }

    init?(intValue: Int) {
        self.intValue = intValue
        self.stringValue = String(intValue)
    }
}

struct OpencodeRole: RawRepresentable, Codable, Equatable, Sendable {
    var rawValue: String

    static let user = OpencodeRole(rawValue: "user")
    static let assistant = OpencodeRole(rawValue: "assistant")
}

struct OpencodeTime: Codable, Equatable, Sendable {
    var created: Double?
    var completed: Double?
}

/// An assistant message's token usage (`opencode:messages` `info.tokens`).
struct OpencodeTokenUsage: Codable, Equatable, Sendable {
    var input: Double?
    var output: Double?
    var reasoning: Double?
    var cache: Cache?

    struct Cache: Codable, Equatable, Sendable {
        var read: Double?
        var write: Double?
    }
}

/// The durable record of a `/command` that produced a user message
/// (`info.command`, stamped by the box's `commandOrigins`). `arguments` is
/// optional because the record may lack it.
struct OpencodeCommandOrigin: Codable, Equatable, Sendable {
    var name: String
    var arguments: String?
}

/// Who the box recorded as the sender of a user message it did not get from a person (`info.origin`,
/// docs/screens/background-messages/wire-contract.md). Absent for a person's own message, for an unknown sender and
/// on an older box; a kind this client does not know is read as "a person's message" (see `BackgroundKind`).
struct OpencodeMessageOrigin: Codable, Equatable, Sendable {
    var kind: String
    /// Which one of that sender's things (a schedule's id, a hook's id, the sending session's id…). Optional.
    var ref: String?
}

/// The side-chat marks on a message (src/shared/askTypes.ts). `askManta`: the words are Manta's or the box's, not the user's.
/// The mark itself says so, so an unusable `ask` id doesn't drop it.
struct OpencodeAskManta: Codable, Equatable, Sendable {
    var ask: String?

    init(ask: String?) { self.ask = ask }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ask = try? c.decodeIfPresent(String.self, forKey: .ask)
    }
}

/// Where a user message passed from the main conversation into a side chat was written.
struct OpencodeAskFrom: Codable, Equatable, Sendable {
    var sessionId: String
    var messageId: String
}

/// The one finish sentence of a side chat, in the main conversation.
struct OpencodeAskDone: Codable, Equatable, Sendable {
    var ask: String
    var title: String
}

struct OpencodeMessageInfo: Codable, Equatable, Sendable {
    var id: String
    var sessionID: String
    var role: OpencodeRole
    var time: OpencodeTime?
    var modelID: String?
    var providerID: String?
    var tokens: OpencodeTokenUsage?
    var finish: String?
    var command: OpencodeCommandOrigin?
    /// The program that sent this user message, when the box recorded one. nil = today's rendering.
    var origin: OpencodeMessageOrigin?
    /// The box posted this message itself (a background task's result): never an answer to the user message before it.
    var background: Bool?
    var askManta: OpencodeAskManta?
    var askFrom: OpencodeAskFrom?
    var askDone: OpencodeAskDone?

    enum CodingKeys: String, CodingKey {
        case id, sessionID, role, time, modelID, providerID, tokens, finish, command, origin, background
        case askManta, askFrom, askDone
    }
}

// The decoding lives in an EXTENSION so the memberwise initializer that tests and
// fixtures use stays available. The newer keys (tokens … background) decode with `try?`: a
// malformed value is nil and never fails the message (which would fail the whole
// transcript). The older keys decode exactly as before.
extension OpencodeMessageInfo {
    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        sessionID = try container.decode(String.self, forKey: .sessionID)
        role = try container.decode(OpencodeRole.self, forKey: .role)
        time = try container.decodeIfPresent(OpencodeTime.self, forKey: .time)
        modelID = try container.decodeIfPresent(String.self, forKey: .modelID)
        providerID = try container.decodeIfPresent(String.self, forKey: .providerID)
        tokens = try? container.decodeIfPresent(OpencodeTokenUsage.self, forKey: .tokens)
        finish = try? container.decodeIfPresent(String.self, forKey: .finish)
        command = try? container.decodeIfPresent(OpencodeCommandOrigin.self, forKey: .command)
        origin = try? container.decodeIfPresent(OpencodeMessageOrigin.self, forKey: .origin)
        background = try? container.decodeIfPresent(Bool.self, forKey: .background)
        askManta = try? container.decodeIfPresent(OpencodeAskManta.self, forKey: .askManta)
        askFrom = try? container.decodeIfPresent(OpencodeAskFrom.self, forKey: .askFrom)
        askDone = try? container.decodeIfPresent(OpencodeAskDone.self, forKey: .askDone)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(sessionID, forKey: .sessionID)
        try container.encode(role, forKey: .role)
        try container.encodeIfPresent(time, forKey: .time)
        try container.encodeIfPresent(modelID, forKey: .modelID)
        try container.encodeIfPresent(providerID, forKey: .providerID)
        try container.encodeIfPresent(tokens, forKey: .tokens)
        try container.encodeIfPresent(finish, forKey: .finish)
        try container.encodeIfPresent(command, forKey: .command)
        try container.encodeIfPresent(origin, forKey: .origin)
        try container.encodeIfPresent(background, forKey: .background)
        try container.encodeIfPresent(askManta, forKey: .askManta)
        try container.encodeIfPresent(askFrom, forKey: .askFrom)
        try container.encodeIfPresent(askDone, forKey: .askDone)
    }
}

struct OpencodePart: Codable, Equatable, Sendable {
    var type: String
    var id: String
    var messageID: String
    var text: String?
    var synthetic: Bool?
    var ignored: Bool?
    var extra: [String: JSONValue]

    enum CodingKeys: String, CodingKey {
        case type, id, messageID, text, synthetic, ignored
    }

    init(type: String, id: String, messageID: String, text: String? = nil,
         synthetic: Bool? = nil, ignored: Bool? = nil, extra: [String: JSONValue] = [:]) {
        self.type = type
        self.id = id
        self.messageID = messageID
        self.text = text
        self.synthetic = synthetic
        self.ignored = ignored
        self.extra = extra
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        type = try container.decode(String.self, forKey: .type)
        id = try container.decode(String.self, forKey: .id)
        messageID = try container.decode(String.self, forKey: .messageID)
        text = try container.decodeIfPresent(String.self, forKey: .text)
        synthetic = try container.decodeIfPresent(Bool.self, forKey: .synthetic)
        ignored = try container.decodeIfPresent(Bool.self, forKey: .ignored)

        let dynamic = try decoder.container(keyedBy: DynamicCodingKey.self)
        var extras: [String: JSONValue] = [:]
        let known: Set<String> = ["type", "id", "messageID", "text", "synthetic", "ignored"]
        for key in dynamic.allKeys where !known.contains(key.stringValue) {
            extras[key.stringValue] = try dynamic.decode(JSONValue.self, forKey: key)
        }
        extra = extras
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(type, forKey: .type)
        try container.encode(id, forKey: .id)
        try container.encode(messageID, forKey: .messageID)
        try container.encodeIfPresent(text, forKey: .text)
        try container.encodeIfPresent(synthetic, forKey: .synthetic)
        try container.encodeIfPresent(ignored, forKey: .ignored)
        var dynamic = encoder.container(keyedBy: DynamicCodingKey.self)
        for (key, value) in extra {
            if let codingKey = DynamicCodingKey(stringValue: key) {
                try dynamic.encode(value, forKey: codingKey)
            }
        }
    }
}

struct OpencodeMessage: Codable, Equatable, Sendable {
    var info: OpencodeMessageInfo
    var parts: [OpencodePart]
    /// What the box decided this message means (`view: true` fetches; WS11 D8+). nil on an older box or a plain fetch.
    var view: TranscriptMessageView? = nil

    private enum CodingKeys: String, CodingKey { case info, parts, view }

    init(info: OpencodeMessageInfo, parts: [OpencodePart], view: TranscriptMessageView? = nil) {
        self.info = info
        self.parts = parts
        self.view = view
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        info = try c.decode(OpencodeMessageInfo.self, forKey: .info)
        parts = try c.decode([OpencodePart].self, forKey: .parts)
        view = (try? c.decodeIfPresent(TranscriptMessageView.self, forKey: .view)) ?? nil
    }
}

struct SessionTokens: Codable, Equatable, Sendable {
    var input: Double
    var output: Double
}

struct SessionModel: Codable, Equatable, Sendable {
    var id: String
    var providerID: String
    var variant: String?
}

struct SessionListItemTime: Codable, Equatable, Sendable {
    var created: Double?
    var updated: Double?
}

struct OpencodeSessionListItem: Codable, Equatable, Sendable {
    var id: String
    var slug: String?
    var projectID: String?
    var directory: String?
    var title: String?
    var parentID: String?
    var cost: Double?
    var tokens: SessionTokens?
    var model: SessionModel?
    var time: SessionListItemTime?
}

struct PermissionTool: Codable, Equatable, Sendable {
    var messageID: String
    var callID: String
}

struct PermissionRequest: Codable, Equatable, Sendable {
    var id: String
    var sessionID: String
    var permission: String
    var patterns: [String]?
    var always: [String]?
    var metadata: [String: JSONValue]?
    var tool: PermissionTool?
}

struct QuestionOption: Codable, Equatable, Sendable {
    var label: String
    var description: String
}

struct QuestionInfo: Codable, Equatable, Sendable {
    var question: String
    var header: String
    var options: [QuestionOption]
    var multiple: Bool?
    var custom: Bool?
}

struct QuestionRequest: Codable, Equatable, Sendable {
    var id: String
    var sessionID: String
    var questions: [QuestionInfo]
    var tool: PermissionTool?
    var requestId: String?
    /// Set by the box (`questions-plan-1`) on a plan_exit question: the plan card's data. nil on an ordinary question
    /// and on an older box — the question then renders as an ordinary card.
    var plan: PlanQuestionView? = nil

    init(id: String, sessionID: String, questions: [QuestionInfo], tool: PermissionTool? = nil,
         requestId: String? = nil, plan: PlanQuestionView? = nil) {
        self.id = id
        self.sessionID = sessionID
        self.questions = questions
        self.tool = tool
        self.requestId = requestId
        self.plan = plan
    }

    private enum CodingKeys: String, CodingKey { case id, sessionID, questions, tool, requestId, plan }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        sessionID = try c.decode(String.self, forKey: .sessionID)
        questions = try c.decode([QuestionInfo].self, forKey: .questions)
        tool = try c.decodeIfPresent(PermissionTool.self, forKey: .tool)
        requestId = try c.decodeIfPresent(String.self, forKey: .requestId)
        // A malformed plan never costs the question (it is still answerable): it just stays an ordinary card.
        plan = (try? c.decodeIfPresent(PlanQuestionView.self, forKey: .plan)) ?? nil
    }
}

struct SendPromptInput: Sendable {
    struct Model: Sendable, Equatable, Codable {
        var providerID: String
        var modelID: String
        var variant: String?
    }

    struct Attachment: Sendable, Equatable, Codable {
        var remotePath: String
        var mime: String
        var filename: String?
    }

    struct MentionSource: Sendable, Equatable, Codable {
        var value: String
        var start: Int
        var end: Int
    }

    struct Mention: Sendable, Equatable, Codable {
        var name: String
        var source: MentionSource
    }

    /// The message was spoken. The box sends one prompt per `noteId` and tells
    /// the model when it was said (ms).
    struct Spoken: Sendable, Equatable, Codable {
        var noteId: String
        var recordedAt: Int
    }

    var sessionId: String
    var text: String
    var model: Model?
    var attachments: [Attachment]?
    var mentions: [Mention]?
    /// Send the prompt as a named opencode agent (e.g. `"plan"` mode) on
    /// `opencode:prompt`, structurally identical to the `variant` field. Omitted
    /// → the body carries no `agent` key (BET-949/BET-952).
    var agent: String?
    /// The caller-minted V2 message id (`msg_…`). The box posts it verbatim and
    /// V2 treats a repeated id as idempotent, so a retry of the same send can
    /// never enqueue twice. Omitted → the box mints one.
    var messageID: String?
    /// `"steer"` (into the running turn) or `"queue"` (after it) — only for a
    /// send made while a turn runs. Omitted → an ordinary idle send, which
    /// also applies the model / agent choice.
    var delivery: String?
    var spoken: Spoken?
    /// The user's Retry of a send with no verdict: the box first looks for
    /// `messageID` in the part of the chat it was sent to, before forwarding it
    /// past that part after a handoff.
    var resend: Bool?

    init(sessionId: String, text: String, model: Model? = nil,
         attachments: [Attachment]? = nil, mentions: [Mention]? = nil,
         agent: String? = nil, messageID: String? = nil, delivery: String? = nil,
         spoken: Spoken? = nil, resend: Bool? = nil) {
        self.sessionId = sessionId
        self.text = text
        self.model = model
        self.attachments = attachments
        self.mentions = mentions
        self.agent = agent
        self.messageID = messageID
        self.delivery = delivery
        self.spoken = spoken
        self.resend = resend
    }
}

/// A named opencode agent (the `plan` primary agent, subagents, …), mirrored from
/// the box's `GET /agent` (desktop `OpencodeAgent`). Only the fields the plan
/// toggle reads are required.
struct OpencodeAgent: Codable, Equatable, Sendable {
    var name: String
    var description: String?
    var mode: String?
    var native: Bool?
    var builtIn: Bool?
}

enum PermissionReply: String, Sendable {
    case once
    case always
    case reject
}

// MARK: - S5 composer: model picker (BET-597)
//
// Models for the composer extras. `OpencodeModel` mirrors the box's
// `opencode:models` payload (from `getProviders()` → `listModels()`). These
// are wire DTOs only — resolution/selection logic lives in ChatModel (pure,
// tested).

/// A model from a connected provider, as served by `opencode:models`.
struct OpencodeModel: Codable, Equatable, Sendable {
    struct Variant: Codable, Equatable, Sendable {
        var id: String
    }

    var id: String
    var providerID: String
    var name: String
    var family: String?
    var status: String?
    var enabled: Bool?
    var variants: [Variant]?
    /// The model's provider-declared limits. `context` is the model's own
    /// context window (Opus 4.7 reports 1M, Sonnet 200k) — the denominator the
    /// context meter must use, never a hardcoded 200k.
    var limit: ModelLimit? = nil
    /// The model's declared capabilities from the box (the wire object also
    /// carries `temperature`, `attachment`, `toolcall`, `output`,
    /// `interleaved` — declared as our `ModelCapabilities` only reads what the
    /// catalogue row renders). `input.image` is whether the row shows a
    /// "vision" glyph. Absent for providers that don't annotate it.
    var capabilities: ModelCapabilities? = nil
}

/// The model's advertised capabilities from `opencode:models` (`capabilities`).
///
/// Declares ONLY the two facts the catalogue row renders. The wire object also
/// carries `temperature`, `attachment`, `toolcall`, `output` and `interleaved`,
/// and `interleaved` is a Bool on some models and an object on others — so
/// declaring a field this app does not use is a decode failure waiting to
/// happen. Unknown keys are ignored by the synthesized Decodable; a key that is
/// present with the wrong TYPE throws and takes the whole model list with it,
/// which is exactly how the catalogue silently came up empty.
struct ModelCapabilities: Codable, Equatable, Sendable {
    /// Input modalities. TWO shapes reach this client and both are valid:
    /// a list of names (`["text","image"]`, what the box sends after it
    /// normalizes) and the provider's raw object of flags
    /// (`{"text":true,"image":true}`, what an older box forwards untouched).
    /// The app and the box update on separate tracks, so neither shape can be
    /// assumed. Anything else decodes to empty — "unknown", never a claim that
    /// the model supports nothing — and never throws, because a throw here
    /// takes the whole model list with it.
    struct Modalities: Codable, Equatable, Sendable {
        var names: [String] = []

        var image: Bool { names.contains("image") }

        init(names: [String] = []) { self.names = names }

        init(from decoder: Decoder) throws {
            let container = try decoder.singleValueContainer()
            if let list = try? container.decode([String].self) {
                names = list
            } else if let flags = try? container.decode([String: Bool].self) {
                names = flags.filter { $0.value }.map(\.key).sorted()
            } else {
                names = []
            }
        }

        func encode(to encoder: Encoder) throws {
            var container = encoder.singleValueContainer()
            try container.encode(names)
        }
    }
    var reasoning: Bool?
    var input: Modalities?
}

/// The model's advertised limits from `opencode:models` (`limit: { context }`).
struct ModelLimit: Codable, Equatable, Sendable {
    /// Context window in tokens. Absent early / for models the provider
    /// doesn't annotate — callers fall back, never assume a value.
    var context: Double?
}

/// `{ providerID, modelID }` — the minimal selection sent with a prompt and
/// returned by `opencode:default-model`.
struct OpencodeModelID: Codable, Equatable, Hashable, Sendable {
    var providerID: String
    var modelID: String

    enum CodingKeys: String, CodingKey {
        case providerID
        case modelID
    }
}
// MARK: - Overflow sheet resources (BET-627: attach, scheduled tasks, secrets)
//
// Server-owned resource payloads for the chat overflow sheet items. Mirrors
// src/shared/types.ts (ScheduledJob, SecretMeta) and the box `schedule:list` /
// `secrets:list` RPC channels. Secrets never carry a value to the device — the
// box strips it and returns metadata only.

/// A durable scheduled-prompt job (box store: ~/.manta/schedule.json).
struct ScheduledJob: Codable, Equatable, Sendable, Identifiable {
    var id: String
    var cron: String
    var prompt: String
    var recurring: Bool
    var label: String
    var sessionID: String
    var directory: String
    var createdAt: Int
    var lastFiredMinute: String?
    /// Set on a routine moved into this chat: a message from that routine names this id as its origin `ref`.
    var routineId: String?
}

/// Metadata for a stored secret (box store: ~/.manta/secrets.json). Values are
/// never transmitted to the device; `hasValue` is the only value-adjacent fact.
struct SecretMeta: Codable, Equatable, Sendable, Identifiable {
    var id: String
    var key: String?
    var scope: String?
    var sessionID: String?
    var project: String?
    var hint: String?
    var hasValue: Bool
    var createdAt: Int?
    var updatedAt: Int?
}

/// Client→box input for `secrets:set` (mirrors src/shared/types.ts SecretInput
/// and the `{key,value,scope,sessionID,project,hint}` wire shape in
/// src/server/rpc.mjs). The value travels device → box and is never returned or
/// rendered again. Nil optionals are omitted by the synthesized Encodable, so a
/// shared-scope set sends only `{key,value,scope}`.
struct SecretInput: Encodable, Sendable {
    var key: String
    var value: String
    var scope: String?
    var sessionID: String?
    var project: String?
    var hint: String?
}

/// `secrets:set` reply (src/server/secrets.mjs `secretsSetStore`). `meta` is the
/// value-stripped metadata on success; `error` is present when `ok` is false.
struct SecretSetResult: Decodable, Equatable, Sendable {
    var ok: Bool
    var meta: SecretMeta?
    var error: String?
}

// MARK: - Artifacts / agent-file outbox (BET-750)

/// A row from the box's artifact mailbox (`~/.manta-outbox/`), as served by
/// the `outbox:list` RPC and `src/server/outbox.mjs` `statRow`. Non-destructive:
/// files expire via the box's TTL sweep, never on download. `size` is bytes,
/// `mtime`/`expiresAt` are epoch milliseconds (nullable — a loose root file or
/// a file stat that failed can carry nulls). `path` is the absolute box path
/// and doubles as the stable identity for `GET /api/download?path=<path>`
/// (BET-750).
struct OutboxFile: Codable, Equatable, Sendable, Identifiable {
    var path: String
    var name: String
    var size: Int
    var sessionID: String?
    var mtime: Double?
    var expiresAt: Double?

    var id: String { path }
}

/// A published page from the box's serve-page registry (`serve-page:list`),
/// mirroring `ServedPageMeta` in `src/shared/types.ts`. `createdAt`/`expiresAt`
/// are epoch milliseconds; `sessionID` is the opencode session that called
/// `serve_page`. `url` is "" when the box has no addressable base URL
/// (`publicBaseUrl()` returned falsy) — the artifacts card filters such rows
/// out by their empty `href` rather than ever presenting a dead link.
struct ServedPageMeta: Codable, Equatable, Sendable {
    var subdomain: String
    var url: String
    var expiresAt: Double?
    var createdAt: Double
    var sessionID: String?
}

// MARK: - Plan usage (BET-824)

// Mirrors src/server/usage.mjs (the `usage:list` RPC): per-provider snapshots
// of subscription-plan windows. `UsageWindow.kind` is open ("session" =
// rolling 5-hour, "weekly" = 7-day), `pct` is 0-100 and always present,
// `resetsAt` is epoch MILLISECONDS. These are wire DTOs only; the band /
// window-selection / reset-format decision logic lives in `UsageMeters`
// (pure, tested).

/// One plan window (e.g. the rolling 5-hour or the 7-day) for a provider.
struct UsageWindow: Codable, Equatable, Sendable {
    var kind: String
    var label: String? = nil
    var pct: Double
    var used: Double? = nil
    var limit: Double? = nil
    /// Epoch milliseconds of the reset.
    var resetsAt: Double? = nil
    var binding: Bool? = nil
    /// True when this reading describes a window whose reset instant has already
    /// passed — the provider has not published the new window's numbers yet, so
    /// `pct` still belongs to the window that just ended. Set by the box's usage
    /// poller (src/server/usage.mjs). Never raise a warning from a stale window;
    /// carry the last reading forward and label it.
    var stale: Bool? = nil
    /// Multi-account (phase 3): the model display name a model-scoped weekly
    /// window applies to ("Fable"); absent for account-wide windows. Such a
    /// window's `kind` is `weekly_scoped:<name>`, so it never matches the plain
    /// `weekly` lookup in `UsageMeters`.
    var scope: String? = nil
    /// `false` when the provider says this window is not in force — shown
    /// greyed and never drives the dot or a warning. Absent means active.
    var active: Bool? = nil
    /// The BOX's own band for `pct` — "under" (< 70), "warn" (70–89), "danger"
    /// (90–99), "over" (≥ 100) (WS09 SF-M18, M-09-8). Absent on an older box: the
    /// meters then draw neutral (`UsageMeters.band(_ window:)` → nil).
    var tone: String? = nil
}

/// One provider's full `usage:list` snapshot.
struct UsageSnapshot: Codable, Equatable, Sendable {
    var provider: String? = nil
    var providerIDs: [String]? = nil
    var planLabel: String? = nil
    var windows: [UsageWindow]
    /// Epoch ms of the successful fetch — the "Updated X ago" stamp.
    var fetchedAt: Double? = nil
}

/// What answering a question would do (`question-act-1`). A missing `confirm` counts as true.
struct QuestionAct: Codable, Equatable, Sendable {
    var kind: String?
    var confirm: Bool?
    /// The one answer `confirm: false` covers.
    var option: String?
}

/// Tap after a spoken yes: whether a spoken answer waits for the question's own
/// button. The answer then goes with `via: "voice"`, and `confirmed: true` only
/// after that tap. Home's decision cards answer by voice (TalkDock).
enum SpokenAnswer {
    static func needsTap(_ answer: String, act: QuestionAct?, box: BoxCapabilities?) -> Bool {
        guard box?.has(.questionAct) == true, let act, act.confirm == false else { return true }
        return act.option != answer
    }
}

/// The reply to an answer call: `ok: false` is a refusal that changed nothing.
struct AnswerReply: Decodable {
    var ok: Bool?
    var code: String?
    var error: String?

    /// false: show the question's button (`CONFIRM_REQUIRED`). Other refusals throw.
    func accepted() throws -> Bool {
        guard ok == false else { return true }
        if code == "CONFIRM_REQUIRED" { return false }
        throw MantaError.server(error ?? "Couldn't send your answer")
    }
}
