import AppKit
import SwiftUI

@MainActor
final class WorkspaceModel: ObservableObject {
    let hub: Hub
    private let storage: WorkspaceStorage
    @Published private(set) var layout: WorkLayout?
    @Published var session: DeskSession { didSet { scheduleSave() } }
    @Published private(set) var conversation: String?
    @Published private(set) var messages: [WorkMessage] = []
    @Published private(set) var before: String?
    @Published private(set) var partial = ""
    @Published private(set) var sending: String?
    @Published private(set) var synced: Date?
    @Published var notice: String?
    @Published var offline = false
    @Published var search = false
    @Published var query = ""
    @Published var results: [WorkRef] = []
    @Published var searching = false
    private var resolvingLink = false
    @Published var loadingHistory = false
    @Published var deskHUD: String?
    @Published var deskTransitionToken = 0
    @Published var deskTransitionDirection = 0
    @Published var overview = false
    private var hudJob: Task<Void, Never>?
    private var savedChrome: (sidebar: Bool, discussion: Bool)?
    @Published private var notes: [String: WorkNote] = [:]
    @Published private var pdfs: [String: Data] = [:]
    @Published private var failures: [String: String] = [:]
    @Published private var showSource: Set<String> = []
    private var acceptJob: Task<Void, Never>?
    private var sendJob: Task<Void, Never>?
    private var saveJob: Task<Void, Never>?
    private var loading = Set<String>()
    private var invalidated = false
    private var refreshing = false
    private var paused = false

    init(hub: Hub, root: URL? = nil) {
        self.hub = hub
        storage = WorkspaceStorage(hub: hub, root: root)
        session = storage.session()
        if let copy = storage.copy() {
            layout = copy.layout
            conversation = copy.conversation
            messages = copy.messages
            synced = copy.synced
            offline = true
            selectInitial(copy.layout)
            restore()
        }
    }

    private func scheduleSave() {
        saveJob?.cancel()
        saveJob = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(200)) } catch { return }
            self?.flush()
        }
    }
    @discardableResult func flush() -> Bool {
        guard !invalidated else { return false }
        do { try storage.save(session); return true }
        catch { notice = "本机无法保存草稿，请检查磁盘空间"; return false }
    }
    func invalidate() {
        invalidated = true
        saveJob?.cancel()
        sendJob?.cancel()
        acceptJob?.cancel()
        hudJob?.cancel()
        storage.erase()
    }
    var desks: [WorkDesk] { layout?.desks ?? [] }
    var desk: WorkDesk? { desks.first { $0.id == session.selected } }
    var refs: [WorkRef] { session.visible[session.selected] ?? [] }
    var focus: String? { session.focused[session.selected] }
    var pages: [ReaderPage] {
        refs.map { ref in
            let note = notes[ref.id]
            let pdf = showSource.contains(ref.id) ? nil : pdfs[ref.id]
            return ReaderPage(id: ref.id, title: note?.title ?? ref.title,
                              markdown: pdf == nil ? note?.body ?? failures[ref.id] : nil, pdf: pdf)
        }
    }
    var canTogglePDF: Bool { focus.flatMap { pdfs[$0] } != nil }
    var displayingSource: Bool { focus.map { showSource.contains($0) } ?? false }
    func toggleSource() {
        guard let focus else { return }
        if showSource.contains(focus) { showSource.remove(focus) } else { showSource.insert(focus) }
    }
    var draft: String {
        get { session.drafts[session.selected] ?? "" }
        set {
            let key = session.selected
            if draft.isEmpty { session.draftFocus[key] = focus }
            if newValue.isEmpty { session.draftFocus[key] = nil }
            session.drafts[key] = newValue
        }
    }
    var draftTitle: String? {
        guard let id = session.draftFocus[session.selected] else { return nil }
        return notes[id]?.title ?? refs.first(where: { $0.id == id })?.title
    }
    var focusedTitle: String? {
        guard let id = focus else { return nil }
        return notes[id]?.title ?? refs.first(where: { $0.id == id })?.title
    }
    var activeContextTitle: String? {
        draftTitle ?? focusedTitle
    }
    var hubHostLabel: String {
        hub.origin.host ?? hub.origin.absoluteString
    }
    var isFocusMode: Bool {
        !session.sidebar && !session.discussion
    }
    func toggleFocusMode() {
        if isFocusMode {
            let restore = savedChrome ?? (true, true)
            session.sidebar = restore.sidebar
            session.discussion = restore.discussion
            savedChrome = nil
        } else {
            savedChrome = (session.sidebar, session.discussion)
            session.sidebar = false
            session.discussion = false
        }
    }
    func pinToDiscussion(_ id: String) {
        session.draftFocus[session.selected] = id
        if !session.discussion { session.discussion = true }
    }
    func clearDraftFocus() {
        session.draftFocus[session.selected] = nil
    }
    func visibleRefs(for deskID: String) -> [WorkRef] {
        if let list = session.visible[deskID] { return list }
        guard let desk = desks.first(where: { $0.id == deskID }) else { return [] }
        var list = desk.papers
        if let home = desk.home, !list.contains(where: { $0.id == home }) {
            list.insert(WorkRef(id: home, title: desk.title), at: 0)
        }
        var seen = Set<String>()
        return list.filter { seen.insert($0.id).inserted }
    }
    func stepPaper(_ direction: Int) {
        guard !refs.isEmpty else { return }
        let current = refs.firstIndex(where: { $0.id == focus }) ?? 0
        let target = current + direction
        guard refs.indices.contains(target) else { return }
        select(refs[target].id)
    }
    func visitPaper(deskID: String, paperID: String) {
        overview = false
        if session.selected != deskID { visit(deskID) }
        if refs.contains(where: { $0.id == paperID }) {
            select(paperID)
        } else if let ref = visibleRefs(for: deskID).first(where: { $0.id == paperID }) {
            open(ref)
        }
    }

    private func showDeskHUD() {
        guard let desk, let index = desks.firstIndex(where: { $0.id == desk.id }) else { return }
        deskHUD = "\(index + 1) / \(desks.count)  ·  \(desk.title)"
        hudJob?.cancel()
        hudJob = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(950)) } catch { return }
            self?.deskHUD = nil
        }
    }

    private func selectInitial(_ layout: WorkLayout) {
        let valid = Set(layout.desks.map(\.id))
        let chosen = valid.contains(session.selected) ? session.selected :
            (valid.contains(layout.active) ? layout.active : layout.desks.first?.id ?? "free")
        session.visit(chosen, in: layout)
    }
    func visit(_ id: String, showHUD: Bool = false) {
        guard let layout, session.selected != id else { return }
        let oldIndex = desks.firstIndex(where: { $0.id == session.selected })
        let newIndex = desks.firstIndex(where: { $0.id == id })
        if let oldIndex, let newIndex {
            deskTransitionDirection = newIndex > oldIndex ? 1 : -1
            deskTransitionToken += 1
        }
        overview = false
        session.visit(id, in: layout)
        restore()
        loadPages()
        if showHUD { showDeskHUD() }
    }
    func step(_ direction: Int) {
        guard let i = desks.firstIndex(where: { $0.id == session.selected }),
              desks.indices.contains(i + direction) else { return }
        visit(desks[i + direction].id, showHUD: true)
    }
    func select(_ id: String) {
        guard refs.contains(where: { $0.id == id }), focus != id else { return }
        session.focused[session.selected] = id
    }
    func open(_ ref: WorkRef) {
        search = false
        session.open(ref)
        restore()
        loadPages()
    }
    func openLink(_ link: String) {
        if let url = URL(string: link), let scheme = url.scheme?.lowercased() {
            if ["http", "https"].contains(scheme), url.host != nil {
                NSWorkspace.shared.open(url)
                return
            }
            guard scheme == "lumio" else { notice = "此链接暂时无法在工作台打开"; return }
        }
        let target = link.hasPrefix("lumio:") ? String(link.dropFirst(6)) : link
        if let existing = refs.first(where: { $0.id == target || $0.title == target }) {
            open(existing)
        } else if target.range(of: #"^[a-z]+_[0-9A-Z]{26}$"#, options: .regularExpression) != nil {
            if target.hasPrefix("art_"), let note = notes.first(where: { $0.value.artifacts.contains(target) }) {
                select(note.key)
                showSource.remove(note.key)
                if pdfs[note.key] == nil { notice = "此附件暂时无法在工作台打开" }
            } else { open(WorkRef(id: target, title: "笔记")) }
        } else {
            resolvingLink = true
            query = target
            search = true
        }
    }
    func find() async {
        let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolve = resolvingLink
        resolvingLink = false
        results = []
        guard !text.isEmpty else { searching = false; return }
        searching = true
        do {
            try await Task.sleep(for: .milliseconds(220))
            let hits = try await hub.workSearch(text)
            guard !Task.isCancelled else { return }
            results = hits
        } catch {
            guard !Task.isCancelled else { return }
            results = notes.values.filter { $0.title.localizedCaseInsensitiveContains(text) }
                .map { WorkRef(id: $0.id, title: $0.title) }
        }
        searching = false
        let exact = results.filter { $0.title == text || $0.id == text }
        if resolve, exact.count == 1, let ref = exact.first, search { open(ref) }
    }

    func reopenHome() {
        guard let desk, let home = desk.home else { return }
        open(WorkRef(id: home, title: desk.title))
    }

    private func restore() {
        for ref in refs {
            if notes[ref.id] == nil { notes[ref.id] = storage.note(ref.id) }
            if let note = notes[ref.id], !note.artifacts.isEmpty, pdfs[ref.id] == nil {
                pdfs[ref.id] = storage.pdf(ref.id)
            }
        }
    }
    func loadPages(force: Bool = false) {
        let ids = refs.map(\.id).filter { force || notes[$0] == nil || failures[$0] != nil }
        let kept = Set(session.visible.values.flatMap { $0.map(\.id) })
        if notes.count > kept.count {
            notes = notes.filter { kept.contains($0.key) }
        }
        let onDesk = Set(refs.map(\.id))
        pdfs = pdfs.filter { onDesk.contains($0.key) }
        Task {
            // Keep page prefetch bounded even on very large desks.
            for start in stride(from: 0, to: ids.count, by: 3) {
                guard !invalidated else { return }
                await withTaskGroup(of: Void.self) { group in
                    for id in ids[start..<min(start + 3, ids.count)] where refs.contains(where: { $0.id == id }) {
                        group.addTask { await self.loadPage(id) }
                    }
                }
            }
        }
    }
    private func loadPage(_ id: String) async {
        guard !invalidated, loading.insert(id).inserted else { return }
        defer { loading.remove(id) }
        do {
            let note = try await hub.workNote(id)
            guard !invalidated else { return }
            let changed = notes[id]?.artifacts != note.artifacts
            if changed { pdfs[id] = nil; storage.forget(id) }
            failures[id] = nil
            notes[id] = note
            storage.store(note)
            if !note.artifacts.isEmpty, pdfs[id] == nil {
                let pdf = try await hub.workPDF(note)
                guard !invalidated else { return }
                if let pdf {
                    if refs.contains(where: { $0.id == id }) { pdfs[id] = pdf }
                    storage.storePDF(pdf, id: id)
                }
            }
            storage.trim()
        } catch {
            guard !invalidated else { return }
            if let failure = error as? Hub.RequestFailure, [401, 403, 404].contains(failure.status) {
                storage.forget(id)
                notes[id] = nil
                pdfs[id] = nil
            }
            failures[id] = "未能打开这页。请检查连接后刷新，或从搜索中重新选择。"
        }
    }

    func refresh() async {
        guard !refreshing, !invalidated else { return }
        refreshing = true
        defer { refreshing = false }
        notice = nil
        paused = false
        do {
            let next = try await hub.workLayout()
            guard !invalidated else { return }
            layout = next
            selectInitial(next)
            restore()
            loadPages(force: true)
            let main = try await hub.mainConversation()
            guard !invalidated else { return }
            if main != conversation { messages = []; before = nil }
            conversation = main
            await history()
            accept()
            deliver()
        } catch {
            guard !invalidated, !Task.isCancelled else { return }
            offline = true
            if let failure = error as? Hub.RequestFailure, [401, 403].contains(failure.status) {
                notes = [:]; pdfs = [:]; messages = []; layout = nil; conversation = nil
                notice = "登录已失效，请在菜单栏重新配对"
            } else if layout == nil { notice = "暂时连不上 Lumio，请检查网络后刷新" }
        }
    }
    func history(older: Bool = false) async {
        guard let conversation, !invalidated, !loadingHistory else { return }
        if older && before == nil { return }
        loadingHistory = true
        defer { loadingHistory = false }
        do {
            let page = try await hub.workHistory(conversation, before: older ? before : nil)
            guard !invalidated, conversation == self.conversation else { return }
            if older {
                let ids = Set(messages.map(\.id))
                messages = page.messages.filter { !ids.contains($0.id) } + messages
                before = page.before
            } else {
                let old = messages
                if let first = page.messages.first, let keep = old.firstIndex(where: { $0.id == first.id }) {
                    messages = Array(old.prefix(keep)) + page.messages
                    if keep == 0 { before = page.before }
                } else {
                    messages = page.messages
                    before = page.before
                }
            }
            offline = false
            synced = Date()
            if let layout, let synced {
                storage.store(ReadingCopy(layout: layout, conversation: conversation, messages: Array(messages.suffix(40)), synced: synced))
            }
            let done = Set(page.messages.filter { $0.role == "user" && $0.status != "running" }.map(\.requestID))
            for input in session.outbox where done.contains(input.requestID) { finish(input) }
        } catch { if !Task.isCancelled { offline = true } }
    }

    func submit() {
        let text = draft
        guard let conversation, let layout, desk != nil, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        guard text.utf16.count <= 50000 else { notice = "单条消息最多五万字"; return }
        let input = WorkInput(requestID: "mac-" + UUID().uuidString.lowercased(), conversation: conversation,
                              message: text, desk: session.selected, revision: layout.revision,
                              primary: session.draftFocus[session.selected], sent: Date())
        let old = session
        session.outbox.append(input)
        draft = ""
        guard flush() else { session = old; return }
        paused = false
        notice = nil
        accept()
    }

    private func accept() {
        guard acceptJob == nil, !invalidated, !paused else { return }
        acceptJob = Task {
            defer { acceptJob = nil }
            while let input = session.outbox.first(where: { !session.submitted.contains($0.requestID) }) {
                guard !invalidated, !paused else { return }
                do {
                    _ = try await hub.workAccept(input)
                    guard !invalidated else { return }
                    if session.outbox.contains(where: { $0.requestID == input.requestID }) {
                        session.submitted.insert(input.requestID)
                        flush()
                        deliver()
                    }
                } catch {
                    paused = true
                    notice = "发言保存在本机，刷新后将用原编号核对并继续"
                    return
                }
            }
        }
    }
    private func finish(_ input: WorkInput) {
        session.outbox.removeAll { $0.requestID == input.requestID }
        session.submitted.remove(input.requestID)
        flush()
    }
    private func deliver() {
        guard sendJob == nil, !invalidated, !paused else { return }
        sendJob = Task {
            defer { sendJob = nil; sending = nil; partial = "" }
            while let input = session.outbox.first, session.submitted.contains(input.requestID) {
                guard !invalidated, !paused else { return }
                let status: String?
                do { status = try await hub.workReceipt(input) }
                catch { offline = true; return }
                guard !invalidated else { return }
                switch status {
                case "waiting":
                    if messages.contains(where: { $0.status == "running" }) { return }
                    sending = input.requestID
                    partial = ""
                    do {
                        partial = try await hub.workSend(input, navigate: { [weak self] action in
                            guard let self, !invalidated,
                                  let id = action.note(on: session.selected, sentFrom: input.desk) else { return }
                            open(WorkRef(id: id, title: "笔记"))
                        }, update: { [weak self] text in self?.partial = text })
                    } catch {
                        guard !invalidated else { return }
                        // Never start a second turn on a transport error.
                        await history()
                        if session.submitted.contains(input.requestID) {
                            if let state = try? await hub.workReceipt(input), state == "waiting" {
                                paused = true
                                notice = "已收到发言，尚未开始。刷新可继续"
                            }
                        }
                        return
                    }
                    await history()
                    if let next = try? await hub.workLayout(), !invalidated {
                        layout = next
                        selectInitial(next)
                        restore()
                    }
                    loadPages(force: true)
                    sending = nil; partial = ""
                    if session.submitted.contains(input.requestID) { return }
                case "running": await history(); return
                case "done", "cancelled", "failed", "unknown", "withdrawn", "held":
                    if status != "done" { notice = "这一轮未正常完成，请核对讨论记录" }
                    finish(input)
                    await history()
                default:
                    paused = true
                    notice = "暂未查到回执，已保留原发言，请稍后刷新"
                    return
                }
            }
        }
    }
    func poll() async {
        if offline || conversation == nil { await refresh(); return }
        await history()
        if !paused { accept(); deliver() }
    }
}
