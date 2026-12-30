import Foundation

struct WorkMessage: Codable, Equatable, Sendable, Identifiable {
    let id: String
    let requestID: String
    let role: String
    let content: String
    let status: String
    let desk: String?
}

struct WorkHistory: Codable, Equatable, Sendable {
    let messages: [WorkMessage]
    let before: String?
}

/// Snapshot at compose time. Reconnecting, changing desks, and travelling must not alter a pending request.
struct WorkInput: Codable, Equatable, Sendable {
    let requestID: String
    let conversation: String
    let message: String
    let desk: String
    let revision: Int
    let primary: String?
    let sent: Date
    private let zone: String

    init(requestID: String, conversation: String, message: String, desk: String, revision: Int,
         primary: String?, sent: Date = Date(), timeZone: TimeZone = .current) {
        self.requestID = requestID
        self.conversation = conversation
        self.message = message
        self.desk = desk
        self.revision = revision
        self.primary = primary
        self.sent = sent
        let identifier = timeZone.identifier
        self.zone = TimeZone.knownTimeZoneIdentifiers.contains(identifier) ? identifier : "UTC"
    }

    enum Action { case list, accept, chat }

    func body(_ action: Action) throws -> Data {
        var values: [String: Any] = ["request_id": requestID, "conversation": conversation]
        if action == .list {
            values["action"] = "list"
        } else {
            let formatter = ISO8601DateFormatter()
            formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            let captured = formatter.string(from: sent)
            let scene: [String: Any] = ["desk": desk, "revision": revision, "captured_at": captured,
                                        "timezone": zone, "displayed": []]
            var focus: [String: Any] = ["section": "knowledge", "selected": [], "scene": scene]
            if let primary, primary.wholeMatch(of: #/(pap|idea|src|exp|post|ast|rpt|ain)_[0-9A-HJKMNP-TV-Z]{26}/#) != nil {
                focus["primary"] = ["module": "knowledge", "id": primary]
            }
            values["focus"] = focus
            values["message"] = message
            if action == .accept {
                values["action"] = "accept"
                values["sent"] = captured
                values["attachments"] = 0
            } else {
                // Must match MainInputs.beforeStart exactly, including the original focus.
                values["keep_running"] = true
                values["workbench_receipts"] = true
            }
        }
        return try JSONSerialization.data(withJSONObject: values, options: .sortedKeys)
    }
}

private struct WorkDiscussion: Decodable {
    struct Text: Decodable {
        let id, content, created: String
    }
    struct Turn: Decodable {
        let request_id, status: String
        let desk: String?
        let question: Text
        let answer: Text?
    }
    struct Utterance: Decodable {
        let id, request_id, created, content: String
    }
    let items: [Turn]
    let utterances: [Utterance]?
    let before: String?

    var history: WorkHistory {
        var timeline: [(String, WorkMessage)] = []
        for item in items {
            func append(_ text: Text, _ role: String) {
                timeline.append((text.created, WorkMessage(id: text.id, requestID: item.request_id,
                    role: role, content: text.content, status: item.status, desk: item.desk)))
            }
            append(item.question, "user")
            if let answer = item.answer { append(answer, "assistant") }
        }
        // Deliveries are foreground messages in their own right, identified by job rather than amsg.
        for entry in utterances ?? [] {
            let desk = items.first { $0.request_id == entry.request_id }?.desk
            timeline.append((entry.created, WorkMessage(id: entry.id, requestID: entry.request_id,
                role: "assistant", content: entry.content, status: "done", desk: desk)))
        }
        return WorkHistory(messages: timeline.sorted { $0.0 < $1.0 }.map { $0.1 }, before: before)
    }
}

struct WorkNavigation: Decodable, Equatable {
    struct Target: Decodable, Equatable { let module, id: String }
    let action: String
    let desk: String?
    let target: Target?

    func note(on current: String, sentFrom: String) -> String? {
        guard current == sentFrom, desk == nil || desk == current,
              action == "navigate" || action == "desk_place", let target, target.module == "knowledge",
              target.id.wholeMatch(of: #/(pap|idea|src|exp|post)_[0-9A-HJKMNP-TV-Z]{26}/#) != nil else { return nil }
        return target.id
    }
}

struct WorkReplyStream {
    private struct Event: Decodable {
        struct Message: Decodable { let role, content: String }
        let type: String
        let delta, error: String?
        let retry: Bool?
        let action: WorkNavigation?
        let messages: [Message]?
    }

    private(set) var text = ""
    private(set) var finished = false
    private(set) var navigation: WorkNavigation?

    mutating func consume(_ line: String) throws -> Bool {
        guard !finished, !line.isEmpty else { return false }
        let event = try JSONDecoder().decode(Event.self, from: Data(line.utf8))
        navigation = nil
        switch event.type {
        case "ui":
            navigation = event.action
            return false
        case "token":
            text += event.delta ?? ""
        case "model_waiting" where event.retry == true:
            text = ""
        case "result":
            if let last = event.messages?.last(where: {
                $0.role == "assistant" && !$0.content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            }) {
                text = last.content
            }
            finished = true
        case "error":
            throw CaptureFailure(event.error ?? "未收到完整回复")
        default:
            return false
        }
        return true
    }
}

extension Hub {
    func workHistory(_ conversation: String, before: String? = nil) async throws -> WorkHistory {
        struct Query: Encodable { let conversation: String; let before: String? }
        let body = try JSONEncoder().encode(Query(conversation: conversation, before: before))
        let data = try await send(request("v2/assistant/discussion", method: "POST", body: body))
        return try JSONDecoder().decode(WorkDiscussion.self, from: data).history
    }

    private func workStatus(_ input: WorkInput, accepting: Bool) async throws -> String? {
        struct Page: Decodable {
            struct Item: Decodable { let request_id, status: String }
            let items: [Item]
        }
        let body = try input.body(accepting ? .accept : .list)
        var query = request("v2/assistant/inputs", method: "POST", body: body)
        if accepting { query.setValue("1", forHTTPHeaderField: "X-Lumio-Resume") }
        let page = try JSONDecoder().decode(Page.self, from: try await send(query))
        return page.items.first { $0.request_id == input.requestID }?.status
    }

    func workReceipt(_ input: WorkInput) async throws -> String? {
        try await workStatus(input, accepting: false)
    }

    func workAccept(_ input: WorkInput) async throws -> String {
        guard let status = try await workStatus(input, accepting: true) else {
            throw CaptureFailure("未查到送达回执")
        }
        return status
    }

    func workChatRequest(_ input: WorkInput) throws -> URLRequest {
        var query = request("v2/assistant/chat", method: "POST", body: try input.body(.chat))
        query.setValue("application/x-ndjson", forHTTPHeaderField: "Accept")
        query.setValue("1", forHTTPHeaderField: "X-Lumio-Assistant-Progress")
        query.setValue("1", forHTTPHeaderField: "X-Lumio-Personal-Receipts")
        query.timeoutInterval = 130
        return query
    }

    /// Start a previously accepted, waiting input. A disconnect never authorizes a new execution.
    @MainActor func workSend(_ input: WorkInput, navigate: (WorkNavigation) -> Void = { _ in }, update: (String) -> Void) async throws -> String {
        let (bytes, response) = try await Self.session.bytes(for: workChatRequest(input))
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode),
              http.mimeType == "application/x-ndjson" else {
            throw CaptureFailure("未连接到回复流，请核对送达状态。")
        }
        var stream = WorkReplyStream()
        for try await line in bytes.lines {
            try Task.checkCancellation()
            if try stream.consume(line) { update(stream.text) }
            if let action = stream.navigation { navigate(action) }
            if stream.finished { return stream.text }
        }
        throw CaptureFailure("回复流已中断，请核对送达状态。")
    }
}
