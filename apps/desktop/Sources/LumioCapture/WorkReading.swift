import CryptoKit
import Foundation

// Client projections only. Hub remains the authority for visibility, content and revision.
struct WorkRef: Codable, Equatable, Sendable, Identifiable {
    let id: String
    let title: String
}

struct WorkDesk: Codable, Equatable, Sendable, Identifiable {
    let id: String
    let title: String
    let home: String?
    let papers: [WorkRef]
}

struct WorkLayout: Codable, Equatable, Sendable {
    let desks: [WorkDesk]
    let active: String
    let revision: Int
}

struct WorkNote: Codable, Equatable, Sendable, Identifiable {
    let id: String
    let title: String
    let body: String
    let revision: String?
    let artifacts: [String]

    // Only explicit Lumio file links are candidates. Ignore images and deduplicate editions.
    static func fileLinks(_ body: String) -> [String] {
        let pattern = #"(?<!!)\[[^\]\r\n]*\]\(\s*lumio:(art_[0-9A-HJKMNP-TV-Z]{26})\s*\)"#
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return [] }
        var seen = Set<String>()
        return regex.matches(in: body, range: NSRange(body.startIndex..., in: body)).compactMap {
            guard let part = Range($0.range(at: 1), in: body) else { return nil }
            let id = String(body[part])
            return seen.insert(id).inserted ? id : nil
        }
    }
}

private struct NoteInfo: Decodable {
    let id: String?
    let title: String
    let path: String

    var ref: WorkRef {
        // Legacy notes can be addressed by filename but must never get a fabricated ResourceRef.
        let filename = (path as NSString).lastPathComponent
        let reference = id ?? (filename as NSString).deletingPathExtension
        return WorkRef(id: reference, title: title.isEmpty ? reference : title)
    }
}

extension Hub {
    private func workRead(_ path: String, _ items: [URLQueryItem]) async throws -> Data {
        var query = request(path, method: "GET")
        guard var parts = query.url.flatMap({ URLComponents(url: $0, resolvingAgainstBaseURL: false) }) else {
            throw CaptureFailure("无法打开此地址")
        }
        parts.queryItems = items
        // Hub parses the query as form-encoded. Preserve literal '+' in titles and search terms.
        parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        guard let url = parts.url, isLocal(url) else { throw CaptureFailure("无法打开此地址") }
        query.url = url
        return try await send(query)
    }

    func workLayout() async throws -> WorkLayout {
        struct State: Decodable {
            struct Topic: Decodable {
                let id, title, home: String
                let archived: Bool?
            }
            struct Paper: Decodable {
                let id, kind: String
                let title: String?
            }
            let topics: [Topic]?
            let active_desk: String?
            let revision: Int
            let desks: [String: [Paper]]
        }
        let data = try await workRead("v2/desk", [.init(name: "topics", value: "1")])
        let state = try JSONDecoder().decode(State.self, from: data)
        func papers(_ id: String, home: String? = nil, title: String? = nil) -> [WorkRef] {
            var seen = Set<String>()
            var refs = (state.desks[id] ?? []).compactMap { paper -> WorkRef? in
                guard paper.kind == "note", seen.insert(paper.id).inserted else { return nil }
                let fallback = paper.id == home ? title : nil
                return WorkRef(id: paper.id, title: paper.title ?? fallback ?? "笔记")
            }
            if let home, !seen.contains(home) {
                refs.insert(WorkRef(id: home, title: title ?? "首页"), at: 0)
            }
            return refs
        }
        var desks = (state.topics ?? []).filter { $0.archived != true }.map {
            WorkDesk(id: $0.id, title: $0.title, home: $0.home, papers: papers($0.id, home: $0.home, title: $0.title))
        }
        var free = papers("free")
        if state.desks["free"] == nil, let recent = try? await workSearch("", limit: 4) {
            free = Array(recent.prefix(2))
        }
        try Task.checkCancellation()
        desks.append(WorkDesk(id: "free", title: "自由书桌", home: nil, papers: free))
        let active = desks.first { $0.id == state.active_desk }?.id ?? "free"
        return WorkLayout(desks: desks, active: active, revision: state.revision)
    }

    func workSearch(_ query: String) async throws -> [WorkRef] {
        try await workSearch(query, limit: 30)
    }

    private func workSearch(_ query: String, limit: Int) async throws -> [WorkRef] {
        struct Search: Decodable {
            struct Hit: Decodable { let note: NoteInfo }
            let hits: [Hit]
        }
        let data = try await workRead("v2/knowledge/search", [
            .init(name: "q", value: query), .init(name: "limit", value: String(limit))
        ])
        return try JSONDecoder().decode(Search.self, from: data).hits.map { $0.note.ref }
    }

    func workNote(_ reference: String) async throws -> WorkNote {
        struct Detail: Decodable {
            let note: NoteInfo
            let body: String
            let revision: String?
        }
        guard !reference.isEmpty, reference != ".", reference != "..",
              let value = reference.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(.init(charactersIn: "-._~"))),
              var parts = URLComponents(url: origin, resolvingAgainstBaseURL: false) else {
            throw CaptureFailure("笔记地址无效")
        }
        parts.percentEncodedPath = "/v2/knowledge/notes/" + value
        parts.queryItems = [.init(name: "include_private", value: "true")]
        guard let url = parts.url, isLocal(url) else { throw CaptureFailure("笔记地址无效") }
        var query = request("v2/knowledge/notes", method: "GET")
        query.url = url
        let detail = try JSONDecoder().decode(Detail.self, from: try await send(query))
        let ref = detail.note.ref
        return WorkNote(id: ref.id, title: ref.title, body: detail.body, revision: detail.revision,
                        artifacts: WorkNote.fileLinks(detail.body))
    }

    func workPDF(_ note: WorkNote) async throws -> Data? {
        struct Artifact: Decodable {
            struct Owner: Decodable { let module: String }
            let owner: Owner
            let id, media_type, status, sha256: String
            let size: Int
        }
        let access = URLQueryItem(name: "include_private", value: "true")
        for id in note.artifacts {
            try Task.checkCancellation()
            guard id.wholeMatch(of: #/art_[0-9A-HJKMNP-TV-Z]{26}/#) != nil else { continue }
            let path = "v2/execution/artifacts/" + id
            let metadata: Data
            do {
                metadata = try await workRead(path, [access])
            } catch let failure as RequestFailure where failure.status == 404 {
                // A removed or unavailable link must not hide the remaining editions.
                continue
            }
            let file = try JSONDecoder().decode(Artifact.self, from: metadata)
            guard file.id == id, file.status == "ready", file.owner.module == "library",
                  file.media_type == "application/pdf" else { continue }
            let data = try await workRead(path + "/content", [access, .init(name: "library", value: "1")])
            guard data.count == file.size, data.starts(with: Data("%PDF-".utf8)),
                  SHA256.hash(data: data).map({ String(format: "%02x", $0) }).joined() == file.sha256 else {
                throw CaptureFailure("PDF 与当前版本不一致，请刷新后再试。")
            }
            return data
        }
        return nil
    }
}
