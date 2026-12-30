import CryptoKit
import Foundation

/// The unsent input is not a disposable cache. Keep it separate from reading copies.
struct DeskSession: Codable {
    var selected = ""
    var visible: [String: [WorkRef]] = [:]
    var focused: [String: String] = [:]
    var offsets: [String: Double] = [:]
    var drafts: [String: String] = [:]
    var draftFocus: [String: String] = [:]
    var outbox: [WorkInput] = []
    var submitted: Set<String> = []
    var discussion = true
    var sidebar = true
    var sidebarWidth: Double = 236
    var discussionWidth: Double = 376
    var noteDrafts: [String: String] = [:]

    init() {}

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        selected = try c.decodeIfPresent(String.self, forKey: .selected) ?? ""
        visible = try c.decodeIfPresent([String: [WorkRef]].self, forKey: .visible) ?? [:]
        focused = try c.decodeIfPresent([String: String].self, forKey: .focused) ?? [:]
        offsets = try c.decodeIfPresent([String: Double].self, forKey: .offsets) ?? [:]
        drafts = try c.decodeIfPresent([String: String].self, forKey: .drafts) ?? [:]
        draftFocus = try c.decodeIfPresent([String: String].self, forKey: .draftFocus) ?? [:]
        outbox = try c.decodeIfPresent([WorkInput].self, forKey: .outbox) ?? []
        submitted = try c.decodeIfPresent(Set<String>.self, forKey: .submitted) ?? []
        discussion = try c.decodeIfPresent(Bool.self, forKey: .discussion) ?? true
        sidebar = try c.decodeIfPresent(Bool.self, forKey: .sidebar) ?? true
        sidebarWidth = try c.decodeIfPresent(Double.self, forKey: .sidebarWidth) ?? 236
        discussionWidth = try c.decodeIfPresent(Double.self, forKey: .discussionWidth) ?? 376
        noteDrafts = try c.decodeIfPresent([String: String].self, forKey: .noteDrafts) ?? [:]
    }

    mutating func visit(_ id: String, in layout: WorkLayout) {
        guard let desk = layout.desks.first(where: { $0.id == id }) else { return }
        selected = id
        if visible[id] == nil {
            var refs = desk.papers
            if let home = desk.home, !refs.contains(where: { $0.id == home }) {
                refs.insert(WorkRef(id: home, title: desk.title), at: 0)
            }
            var seen = Set<String>()
            visible[id] = refs.filter { seen.insert($0.id).inserted }
        }
        if visible[id]?.contains(where: { $0.id == focused[id] }) != true {
            focused[id] = visible[id]?.first?.id
        }
    }

    mutating func open(_ ref: WorkRef) {
        var list = visible[selected] ?? []
        if !list.contains(where: { $0.id == ref.id }) {
            let at = list.firstIndex { $0.id == focused[selected] }.map { $0 + 1 } ?? list.count
            list.insert(ref, at: at)
            visible[selected] = list
        }
        focused[selected] = ref.id
    }

    mutating func close(_ id: String) {
        guard var list = visible[selected], let index = list.firstIndex(where: { $0.id == id }) else { return }
        list.remove(at: index)
        visible[selected] = list
        if focused[selected] == id {
            focused[selected] = list.isEmpty ? nil : list[min(index, list.count - 1)].id
        }
    }
}

struct ReadingCopy: Codable {
    let layout: WorkLayout
    let conversation: String?
    let messages: [WorkMessage]
    let synced: Date
}

struct WorkspaceStorage {
    private let durable: URL
    private let cache: URL
    private let fs = FileManager.default

    init(hub: Hub, root: URL? = nil) {
        let identity = Self.key(hub.origin.absoluteString + "\n" + (hub.token ?? ""))
        func base(_ dir: FileManager.SearchPathDirectory, _ name: String) -> URL {
            let path = root?.appendingPathComponent(name) ?? FileManager.default.urls(for: dir, in: .userDomainMask)[0]
            return path.appendingPathComponent("io.lumio.capture/workspace-v1/\(identity)", isDirectory: true)
        }
        durable = base(.applicationSupportDirectory, "local")
        cache = base(.cachesDirectory, "cache")
    }

    private static func key(_ value: String) -> String {
        SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
    }
    private func write(_ data: Data, at url: URL) throws {
        let directory = url.deletingLastPathComponent()
        try fs.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try data.write(to: url, options: .atomic)
    }
    private func read<T: Decodable>(_ name: String, in directory: URL) -> T? {
        guard let data = try? Data(contentsOf: directory.appendingPathComponent(name)) else { return nil }
        return try? JSONDecoder().decode(T.self, from: data)
    }
    func session() -> DeskSession { read("session", in: durable) ?? DeskSession() }
    func save(_ state: DeskSession) throws {
        try write(JSONEncoder().encode(state), at: durable.appendingPathComponent("session"))
    }
    func copy() -> ReadingCopy? { read("overview", in: cache) }
    func store(_ copy: ReadingCopy) {
        try? write(JSONEncoder().encode(copy), at: cache.appendingPathComponent("overview"))
    }
    func note(_ id: String) -> WorkNote? { read(Self.key(id), in: cache) }
    func store(_ note: WorkNote) {
        try? write(JSONEncoder().encode(note), at: cache.appendingPathComponent(Self.key(note.id)))
    }
    func pdf(_ id: String) -> Data? {
        try? Data(contentsOf: cache.appendingPathComponent(Self.key(id) + ".pdf"), options: .mappedIfSafe)
    }
    func storePDF(_ data: Data, id: String) {
        try? write(data, at: cache.appendingPathComponent(Self.key(id) + ".pdf"))
    }
    func forget(_ id: String) {
        for suffix in ["", ".pdf"] { try? fs.removeItem(at: cache.appendingPathComponent(Self.key(id) + suffix)) }
    }
    func trim(limit: Int = 128 * 1024 * 1024) {
        let keys: Set<URLResourceKey> = [.fileSizeKey, .contentModificationDateKey]
        guard let files = try? fs.contentsOfDirectory(at: cache, includingPropertiesForKeys: Array(keys)) else { return }
        let entries = files.compactMap { url -> (URL, Date, Int)? in
            guard url.lastPathComponent != "overview", let info = try? url.resourceValues(forKeys: keys) else { return nil }
            return (url, info.contentModificationDate ?? .distantPast, info.fileSize ?? 0)
        }
        var bytes = 0
        for (url, _, size) in entries.sorted(by: { $0.1 > $1.1 }) {
            bytes += size
            if bytes > limit { try? fs.removeItem(at: url) }
        }
    }
    func erase() {
        try? fs.removeItem(at: cache)
        try? fs.removeItem(at: durable)
    }
}
