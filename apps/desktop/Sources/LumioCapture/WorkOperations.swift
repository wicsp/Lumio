import Foundation

// MARK: - Phase 2: Backlinks & Inline Editing Models

struct WorkBacklink: Identifiable, Equatable, Sendable {
    let id: String
    let title: String
    let kind: String // "note" | "ai-note" | "task"
}

struct WorkNoteLinks: Equatable, Sendable {
    let incoming: [WorkBacklink]
    let aiIncoming: [WorkBacklink]
    let taskIncoming: [WorkBacklink]

    var allIncoming: [WorkBacklink] {
        incoming + aiIncoming + taskIncoming
    }
    var isEmpty: Bool { allIncoming.isEmpty }
}

// MARK: - Phase 3: Approvals (Choice-Cards), Readings Feed & Runtimes Models

struct WorkProposal: Identifiable, Equatable, Sendable {
    let id: String
    let op: String
    let summary: String
    let command: String?
    let runtime: String?
    let job: String?
    let reason: String
    let created: String
}

struct WorkReadingEvidence: Equatable, Sendable {
    let source: String
    let quote: String
}

struct WorkReadingReport: Equatable, Sendable {
    let basis: String?
    let answer: String
    let evidence: [WorkReadingEvidence]
}

struct WorkReadingItem: Identifiable, Equatable, Sendable {
    var id: String { job }
    let job: String
    let question: String
    let status: String
    let runtime: String
    let model: String
    let desk: String?
    let sources: [String]
    let subscribed: Bool
    let event: String?
    let waiting: String?
    let error: String?
    let report: WorkReadingReport?
    let created: String

    var isActive: Bool {
        ["queued", "running", "cancelling", "waiting_for_human"].contains(status)
    }
    var isUnread: Bool {
        event != nil
    }
}

struct WorkReadingFeed: Equatable, Sendable {
    let revision: String
    let items: [WorkReadingItem]
}

struct WorkRuntimeEngine: Equatable, Sendable {
    let name: String
    let version: String
}

struct WorkRuntime: Identifiable, Equatable, Sendable {
    var id: String { actor }
    let actor: String
    let name: String
    let online: Bool
    let lastSeen: String
    let engines: [WorkRuntimeEngine]
    let tags: [String]
    let maxConcurrent: Int
}

// MARK: - Feature 2: Assistant Tool Calls

struct WorkToolCall: Identifiable, Equatable, Sendable {
    let id: String
    let turn: String
    let name: String
    let status: String
    let error: String?
    let created: String
}

// MARK: - Feature 4: Work Tasks & Personal Schedule/Todos

struct WorkTaskItem: Identifiable, Equatable, Sendable {
    let id: String
    let title: String
    let description: String
    let revision: Int
    let outcome: String
    let turnKind: String // "human" | "agent" | "none"
    let turnLabel: String?
    let blockedBy: [String]
    let nextTarget: String?
    let tags: [String]
    let due: String?
    let updated: String

    var isOpen: Bool { outcome == "open" }
    var isBlocked: Bool { isOpen && !blockedBy.isEmpty }
    var isHumanTurn: Bool { isOpen && turnKind == "human" && blockedBy.isEmpty }
    var isAgentTurn: Bool { isOpen && turnKind == "agent" }
}

struct WorkPersonalEvent: Identifiable, Equatable, Sendable {
    let id: String
    let title: String
    let timeSummary: String
    let isAllDay: Bool
}

struct WorkPersonalTodo: Identifiable, Equatable, Sendable {
    let id: String
    let revision: Int
    let title: String
    let completed: Bool
    let dueText: String?
    let readOnly: Bool
}

struct WorkPersonalProposal: Identifiable, Equatable, Sendable {
    let id: String
    let summary: String
    let status: String
    let created: String
}

struct WorkPersonalSnapshot: Equatable, Sendable {
    let timezone: String
    let syncOK: Bool
    let events: [WorkPersonalEvent]
    let todos: [WorkPersonalTodo]
    let proposals: [WorkPersonalProposal]
}

// MARK: - Hub HTTP Endpoints for Phase 2 & Phase 3

extension Hub {
    private func encodedPathSegment(_ raw: String) throws -> String {
        guard !raw.isEmpty, raw != ".", raw != "..",
              let value = raw.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(.init(charactersIn: "-._~"))) else {
            throw CaptureFailure("资源地址无效")
        }
        return value
    }

    private func v2Request(_ path: String, method: String = "GET", query: [URLQueryItem] = [], body: Data? = nil) throws -> URLRequest {
        guard var parts = URLComponents(url: origin, resolvingAgainstBaseURL: false) else {
            throw CaptureFailure("无法打开此地址")
        }
        parts.percentEncodedPath = "/" + path
        if !query.isEmpty { parts.queryItems = query }
        guard let url = parts.url, isLocal(url) else { throw CaptureFailure("无法打开此地址") }
        var req = request(path, method: method)
        req.url = url
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = body
        }
        return req
    }

    // MARK: Phase 2 — Inline Note Save & Backlinks

    func workUpdateNote(id: String, title: String, body: String, expectedRevision: String) async throws -> WorkNote {
        struct Payload: Encodable {
            let request_id: String
            let expected_revision: String
            let title: String
            let body: String
        }
        struct Response: Decodable {
            struct Doc: Decodable {
                struct NoteMeta: Decodable {
                    let id: String?
                    let title: String
                    let path: String
                }
                let note: NoteMeta
                let body: String
                let revision: String?
            }
            let document: Doc
            let revision: String
        }
        let seg = try encodedPathSegment(id)
        let payload = Payload(
            request_id: "mac-edit-" + UUID().uuidString.lowercased(),
            expected_revision: expectedRevision,
            title: title,
            body: body
        )
        let encoded = try JSONEncoder().encode(payload)
        let req = try v2Request("v2/knowledge/notes/\(seg)/document", method: "PUT", body: encoded)
        let data = try await send(req)
        let res = try JSONDecoder().decode(Response.self, from: data)
        let noteID = res.document.note.id ?? id
        let noteTitle = res.document.note.title.isEmpty ? title : res.document.note.title
        return WorkNote(
            id: noteID,
            title: noteTitle,
            body: res.document.body,
            revision: res.revision,
            artifacts: WorkNote.fileLinks(res.document.body)
        )
    }

    func workLinks(_ reference: String) async throws -> WorkNoteLinks {
        struct Response: Decodable {
            struct NoteRef: Decodable {
                let id: String?
                let title: String
                let path: String
            }
            struct LinkItem: Decodable {
                let note: NoteRef
            }
            struct WorkLinkItem: Decodable {
                struct TaskRef: Decodable {
                    let id: String
                    let title: String
                }
                let task: TaskRef
            }
            let incoming: [LinkItem]?
            let ai_incoming: [LinkItem]?
            let work_incoming: [WorkLinkItem]?
        }
        let seg = try encodedPathSegment(reference)
        let req = try v2Request(
            "v2/knowledge/notes/\(seg)/links",
            method: "GET",
            query: [.init(name: "include_private", value: "true")]
        )
        let data = try await send(req)
        let res = try JSONDecoder().decode(Response.self, from: data)
        func mapNote(_ item: Response.LinkItem, kind: String) -> WorkBacklink {
            let filename = (item.note.path as NSString).lastPathComponent
            let refID = item.note.id ?? (filename as NSString).deletingPathExtension
            let title = item.note.title.isEmpty ? refID : item.note.title
            return WorkBacklink(id: refID, title: title, kind: kind)
        }
        return WorkNoteLinks(
            incoming: (res.incoming ?? []).map { mapNote($0, kind: "note") },
            aiIncoming: (res.ai_incoming ?? []).map { mapNote($0, kind: "ai-note") },
            taskIncoming: (res.work_incoming ?? []).map { WorkBacklink(id: $0.task.id, title: $0.task.title, kind: "task") }
        )
    }

    // MARK: Phase 3 — Pending Proposals (Approvals)

    func workProposals() async throws -> [WorkProposal] {
        struct RawProposal: Decodable {
            struct Operation: Decodable {
                struct Args: Decodable {
                    let runtime: String?
                    let job: String?
                    let argv: [String]?
                    struct InnerOp: Decodable { let op: String }
                    let operation: InnerOp?
                }
                let op: String
                let args: Args?
            }
            let id: String
            let operation: Operation
            let reason: String
            let created: String
        }
        let req = try v2Request("v2/approval/proposals", method: "GET", query: [.init(name: "status", value: "pending")])
        let data = try await send(req)
        let raw = try JSONDecoder().decode([RawProposal].self, from: data)
        return raw.map { item in
            let op = item.operation.op
            let argv = item.operation.args?.argv?.joined(separator: " ")
            let summary: String
            switch op {
            case "exec.privileged":
                summary = "高权限命令执行"
            case "work.command":
                let inner = item.operation.args?.operation?.op ?? "work.command"
                summary = "任务委派与计划（\(inner)）"
            default:
                summary = op
            }
            return WorkProposal(
                id: item.id,
                op: op,
                summary: summary,
                command: argv,
                runtime: item.operation.args?.runtime,
                job: item.operation.args?.job,
                reason: item.reason,
                created: item.created
            )
        }
    }

    func workDecideProposal(id: String, accept: Bool) async throws {
        let seg = try encodedPathSegment(id)
        let action = accept ? "accept" : "reject"
        let req = try v2Request("v2/approval/proposals/\(seg)/\(action)", method: "POST", body: Data("{}".utf8))
        _ = try await send(req)
    }

    // MARK: Phase 3 — Background Readings Feed & Subscription

    func workReadingsFeed(revision: String? = nil) async throws -> WorkReadingFeed? {
        struct RawFeed: Decodable {
            struct RawItem: Decodable {
                struct RawReport: Decodable {
                    struct RawEvidence: Decodable {
                        let source: String
                        let quote: String
                    }
                    let basis: String?
                    let answer: String
                    let evidence: [RawEvidence]?
                }
                let job: String
                let question: String
                let status: String
                let runtime: String
                let model: String
                let desk: String?
                let sources: [String]
                let subscribed: Bool
                let event: String?
                let waiting: String?
                let error: String?
                let report: RawReport?
                let created: String
            }
            let revision: String
            let items: [RawItem]?
        }
        var query: [URLQueryItem] = []
        if let revision, !revision.isEmpty { query.append(.init(name: "revision", value: revision)) }
        let req = try v2Request("v2/assistant/readings/feed", method: "GET", query: query)
        let data: Data
        do {
            data = try await send(req)
        } catch let failure as RequestFailure where failure.status == 404 {
            return nil
        }
        let raw = try JSONDecoder().decode(RawFeed.self, from: data)
        let items = (raw.items ?? []).map { item in
            WorkReadingItem(
                job: item.job,
                question: item.question,
                status: item.status,
                runtime: item.runtime,
                model: item.model,
                desk: item.desk,
                sources: item.sources,
                subscribed: item.subscribed,
                event: item.event,
                waiting: item.waiting,
                error: item.error,
                report: item.report.map { r in
                    WorkReadingReport(
                        basis: r.basis,
                        answer: r.answer,
                        evidence: (r.evidence ?? []).map { WorkReadingEvidence(source: $0.source, quote: $0.quote) }
                    )
                },
                created: item.created
            )
        }
        return WorkReadingFeed(revision: raw.revision, items: items)
    }

    func workReadingSubscription(job: String, subscribed: Bool) async throws {
        struct Payload: Encodable {
            let job: String
            let subscribed: Bool
        }
        let body = try JSONEncoder().encode(Payload(job: job, subscribed: subscribed))
        let req = try v2Request("v2/assistant/readings/subscription", method: "POST", body: body)
        _ = try await send(req)
    }

    func workAckReading(job: String, event: String) async throws {
        struct Payload: Encodable {
            let job: String
            let ack: String
        }
        let body = try JSONEncoder().encode(Payload(job: job, ack: event))
        let req = try v2Request("v2/assistant/readings/subscription", method: "POST", body: body)
        _ = try await send(req)
    }

    func workCancelReading(job: String) async throws {
        struct Payload: Encodable { let job: String }
        let body = try JSONEncoder().encode(Payload(job: job))
        let req = try v2Request("v2/assistant/readings/cancel", method: "POST", body: body)
        _ = try await send(req)
    }

    // MARK: Phase 3 — Runtimes / Devices

    func workRuntimes() async throws -> [WorkRuntime] {
        struct RawRuntime: Decodable {
            struct Registration: Decodable {
                struct Engine: Decodable {
                    let name: String
                    let version: String
                }
                let name: String
                let engines: [Engine]
                let tags: [String]?
                let max_concurrent: Int
            }
            let actor: String
            let registration: Registration
            let last_seen: String
            let online: Bool
        }
        let req = try v2Request("v2/execution/runtimes", method: "GET")
        let data = try await send(req)
        let raw = try JSONDecoder().decode([RawRuntime].self, from: data)
        return raw.map { item in
            WorkRuntime(
                actor: item.actor,
                name: item.registration.name,
                online: item.online,
                lastSeen: item.last_seen,
                engines: item.registration.engines.map { WorkRuntimeEngine(name: $0.name, version: $0.version) },
                tags: item.registration.tags ?? [],
                maxConcurrent: item.registration.max_concurrent
            )
        }
    }

    // MARK: Feature 1 — Desk Lifecycle & Note Creation

    func workOpenDesk(title: String, scope: String?, expectedRevision: Int) async throws {
        struct Action: Encodable {
            let op = "open"
            let title: String
            let scope: String?
        }
        struct Payload: Encodable {
            let request_id: String
            let expected_revision: Int
            let action: Action
        }
        let trimmedScope = scope?.trimmingCharacters(in: .whitespacesAndNewlines)
        let payload = Payload(
            request_id: "mac-desk-" + UUID().uuidString.lowercased(),
            expected_revision: expectedRevision,
            action: Action(title: title, scope: (trimmedScope?.isEmpty == false) ? trimmedScope : nil)
        )
        let req = try v2Request(
            "v2/desk",
            method: "PUT",
            query: [.init(name: "topics", value: "command")],
            body: try JSONEncoder().encode(payload)
        )
        _ = try await send(req)
    }

    func workCloseDesk(id: String, expectedRevision: Int) async throws {
        struct Action: Encodable {
            let op = "close"
            let id: String
        }
        struct Payload: Encodable {
            let request_id: String
            let expected_revision: Int
            let action: Action
        }
        let payload = Payload(
            request_id: "mac-desk-" + UUID().uuidString.lowercased(),
            expected_revision: expectedRevision,
            action: Action(id: id)
        )
        let req = try v2Request(
            "v2/desk",
            method: "PUT",
            query: [.init(name: "topics", value: "command")],
            body: try JSONEncoder().encode(payload)
        )
        _ = try await send(req)
    }

    /// Sync active desk and open paper ordering back to Hub (PUT /v2/desk?topics=1).
    func workSaveDeskState(activeDesk: String, desks: [String: [WorkRef]], expectedRevision: Int) async throws -> Int {
        struct PaperRef: Encodable {
            let kind = "note"
            let id: String
            let title: String?
        }
        struct Payload: Encodable {
            let active_desk: String
            let desks: [String: [PaperRef]]
            let expected_revision: Int
        }
        struct Response: Decodable {
            let revision: Int
        }
        // Hub enforces DESK_MAX_PRIMARY_PAPERS = 4 per desk in DeskStateUpdate
        let mapped = desks.mapValues { refs in
            refs.prefix(4).map { PaperRef(id: $0.id, title: $0.title.isEmpty ? nil : $0.title) }
        }
        let payload = Payload(active_desk: activeDesk, desks: mapped, expected_revision: expectedRevision)
        let req = try v2Request(
            "v2/desk",
            method: "PUT",
            query: [.init(name: "topics", value: "1")],
            body: try JSONEncoder().encode(payload)
        )
        let data = try await send(req)
        return try JSONDecoder().decode(Response.self, from: data).revision
    }

    func workCreateIdea(title: String, body: String) async throws -> WorkRef {
        struct NoteSpec: Encodable {
            let kind = "idea"
            let title: String
            let tags: [String] = []
        }
        struct Payload: Encodable {
            let request_id: String
            let note: NoteSpec
            let body: String
        }
        struct Response: Decodable {
            let id: String
        }
        let payload = Payload(
            request_id: "mac-note-" + UUID().uuidString.lowercased(),
            note: NoteSpec(title: title),
            body: body
        )
        let req = try v2Request("v2/knowledge/notes", method: "POST", body: try JSONEncoder().encode(payload))
        let data = try await send(req)
        let res = try JSONDecoder().decode(Response.self, from: data)
        return WorkRef(id: res.id, title: title)
    }

    // MARK: Feature 2 — Chat Stop & Assistant Tool Calls

    func workStopChat(conversation: String, requestID: String) async throws {
        struct Payload: Encodable {
            let conversation: String
            let request_id: String
        }
        let req = try v2Request(
            "v2/assistant/chat/stop",
            method: "POST",
            body: try JSONEncoder().encode(Payload(conversation: conversation, request_id: requestID))
        )
        _ = try await send(req)
    }

    func workAssistantTools(conversation: String) async throws -> [WorkToolCall] {
        struct RawTool: Decodable {
            let id: String
            let turn: String
            let name: String
            let status: String
            let error: String?
            let created: String
        }
        let seg = try encodedPathSegment(conversation)
        let req = try v2Request("v2/assistant/conversations/\(seg)/tools", method: "GET")
        let data = try await send(req)
        let raw = try JSONDecoder().decode([RawTool].self, from: data)
        return raw.map {
            WorkToolCall(id: $0.id, turn: $0.turn, name: $0.name, status: $0.status, error: $0.error, created: $0.created)
        }
    }

    // MARK: Feature 4 — Work Tasks & Personal Overview

    func workTasks() async throws -> [WorkTaskItem] {
        struct RawTask: Decodable {
            struct Turn: Decodable {
                let kind: String?
                let owner: String?
                let target: String?
            }
            struct NextTarget: Decodable {
                let target: String?
            }
            let id: String
            let title: String
            let description: String
            let revision: Int
            let outcome: String
            let turn: Turn?
            let blocked_by: [String]?
            let next_target: NextTarget?
            let tags: [String]?
            let due: String?
            let updated: String
        }
        let req = try v2Request("v2/work/tasks", method: "GET", query: [.init(name: "limit", value: "60")])
        let data = try await send(req)
        let raw = try JSONDecoder().decode([RawTask].self, from: data)
        return raw.map { item in
            let kind = item.turn?.kind ?? (item.turn?.target != nil ? "agent" : (item.turn?.owner != nil ? "human" : "none"))
            return WorkTaskItem(
                id: item.id,
                title: item.title,
                description: item.description,
                revision: item.revision,
                outcome: item.outcome,
                turnKind: kind,
                turnLabel: item.turn?.target ?? item.turn?.owner,
                blockedBy: item.blocked_by ?? [],
                nextTarget: item.next_target?.target,
                tags: item.tags ?? [],
                due: item.due,
                updated: item.updated
            )
        }
    }

    func workDispatchTask(taskID: String, expectedRevision: Int, to target: String? = nil) async throws {
        struct Args: Encodable {
            let task: String
            let expected_revision: Int
            let to: String?
        }
        struct Operation: Encodable {
            let op = "work.task.dispatch"
            let args: Args
        }
        struct Payload: Encodable {
            let request_id: String
            let operation: Operation
        }
        let payload = Payload(
            request_id: "mac-dispatch-" + UUID().uuidString.lowercased(),
            operation: Operation(args: Args(task: taskID, expected_revision: expectedRevision, to: target))
        )
        let req = try v2Request("v2/work/commands", method: "POST", body: try JSONEncoder().encode(payload))
        _ = try await send(req)
    }

    func workPersonalView() async throws -> WorkPersonalSnapshot? {
        struct RawDateTime: Decodable {
            let kind: String
            let date: String?
            let at: String?
        }
        struct RawSchedule: Decodable {
            let kind: String
            let start: String
            let end: String
        }
        struct RawEvent: Decodable {
            let id: String
            let title: String
            let schedule: RawSchedule
        }
        struct RawTodo: Decodable {
            let id: String
            let revision: Int
            let title: String
            let status: String
            let due: RawDateTime?
            let read_only: Bool
        }
        struct RawProposal: Decodable {
            struct OuterOp: Decodable {
                struct OuterArgs: Decodable {
                    struct InnerOp: Decodable { let op: String }
                    let operation: InnerOp?
                }
                let args: OuterArgs?
            }
            let id: String
            let operation: OuterOp?
            let status: String
            let created: String
        }
        struct RawView: Decodable {
            let timezone: String
            let sync_ok: Bool
            let events: [RawEvent]
            let todos: [RawTodo]
            let proposals: [RawProposal]
        }
        let req = try v2Request("v2/personal", method: "GET")
        let data: Data
        do {
            data = try await send(req)
        } catch let failure as RequestFailure where [403, 404].contains(failure.status) {
            return nil
        }
        let raw = try JSONDecoder().decode(RawView.self, from: data)
        func shortTime(_ iso: String) -> String {
            if let t = iso.split(separator: "T").last {
                return String(t.prefix(5))
            }
            return iso
        }
        let events = raw.events.map { ev in
            let allDay = ev.schedule.kind == "all_day"
            let summary = allDay ? ev.schedule.start : "\(shortTime(ev.schedule.start)) – \(shortTime(ev.schedule.end))"
            return WorkPersonalEvent(id: ev.id, title: ev.title, timeSummary: summary, isAllDay: allDay)
        }
        let todos = raw.todos.map { td in
            let due = td.due.flatMap { $0.kind == "date" ? $0.date : $0.at.map { String($0.prefix(16)).replacingOccurrences(of: "T", with: " ") } }
            return WorkPersonalTodo(id: td.id, revision: td.revision, title: td.title, completed: td.status == "completed", dueText: due, readOnly: td.read_only)
        }
        let proposals = raw.proposals.filter { $0.status == "pending" }.map { p in
            WorkPersonalProposal(
                id: p.id,
                summary: p.operation?.args?.operation?.op ?? "个人日程/待办变更",
                status: p.status,
                created: p.created
            )
        }
        return WorkPersonalSnapshot(timezone: raw.timezone, syncOK: raw.sync_ok, events: events, todos: todos, proposals: proposals)
    }

    func workTogglePersonalTodo(id: String, revision: Int, complete: Bool) async throws {
        struct Args: Encodable {
            let todo: String
            let expected_revision: Int
        }
        struct Operation: Encodable {
            let op: String
            let args: Args
        }
        struct Payload: Encodable {
            let request_id: String
            let operation: Operation
        }
        let payload = Payload(
            request_id: "mac-todo-" + UUID().uuidString.lowercased(),
            operation: Operation(op: complete ? "personal.todo.complete" : "personal.todo.reopen",
                                 args: Args(todo: id, expected_revision: revision))
        )
        let req = try v2Request("v2/personal/todo-status", method: "POST", body: try JSONEncoder().encode(payload))
        _ = try await send(req)
    }

    func workDecidePersonalProposal(id: String, approve: Bool) async throws {
        struct Payload: Encodable {
            let proposal: String
            let decision: String
        }
        let req = try v2Request(
            "v2/personal/decisions",
            method: "POST",
            body: try JSONEncoder().encode(Payload(proposal: id, decision: approve ? "approve" : "reject"))
        )
        _ = try await send(req)
    }
}
