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
}
