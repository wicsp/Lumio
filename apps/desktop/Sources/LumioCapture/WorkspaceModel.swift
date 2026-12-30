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
    @Published var inbox = false
    @Published var showTasks = false
    @Published var showPersonal = false
    @Published var showNewDeskSheet = false
    @Published var showNewNoteSheet = false
    // Phase 2: Inline Editing & Backlinks
    @Published var editingNoteID: String?
    @Published var editTitle = ""
    @Published var editBody = ""
    @Published var savingNote = false
    @Published var editStatus: String?
    @Published private(set) var backlinks: [String: WorkNoteLinks] = [:]
    @Published var showBacklinks = false
    // Phase 3 & Features 1-4: Inbox, Readings, Runtimes, Tools, Tasks, Personal
    @Published private(set) var proposals: [WorkProposal] = []
    @Published private(set) var readings: [WorkReadingItem] = []
    @Published private(set) var runtimes: [WorkRuntime] = []
    @Published private(set) var toolCalls: [WorkToolCall] = []
    @Published private(set) var tasks: [WorkTaskItem] = []
    @Published private(set) var personal: WorkPersonalSnapshot?
    @Published var decidingProposals: Set<String> = []
    @Published var stoppingChat = false
    @Published var dispatchingTasks: Set<String> = []
    @Published var togglingTodos: Set<String> = []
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
    var focusedNote: WorkNote? {
        focus.flatMap { notes[$0] }
    }
    var canEditFocusedNote: Bool {
        guard let note = focusedNote, note.revision != nil else { return false }
        return !canTogglePDF || displayingSource
    }
    var isEditing: Bool { editingNoteID != nil }
    var isEditDirty: Bool {
        guard let id = editingNoteID, let note = notes[id] else { return false }
        return editTitle != note.title || editBody != note.body
    }
    var focusedBacklinks: WorkNoteLinks? {
        focus.flatMap { backlinks[$0] }
    }
    var inboxCount: Int {
        proposals.count + readings.filter(\.isUnread).count
    }
    var activeReadings: [WorkReadingItem] {
        readings.filter(\.isActive)
    }
    var onlineRuntimeCount: Int {
        runtimes.filter(\.online).count
    }
    var openHumanTaskCount: Int {
        tasks.filter(\.isHumanTurn).count
    }
    var openPersonalTodoCount: Int {
        personal?.todos.filter { !$0.completed }.count ?? 0
    }
    var activeTurnRequestID: String? {
        if let sending { return sending }
        return messages.last(where: { $0.role == "user" && $0.status == "running" })?.requestID
    }
    var isCenterShowingDesk: Bool {
        !overview && !inbox && !showTasks && !showPersonal
    }
    func clearSecondaryViews() {
        overview = false
        inbox = false
        showTasks = false
        showPersonal = false
    }
    func showView(_ target: String) {
        editingNoteID = nil
        clearSecondaryViews()
        switch target {
        case "overview": overview = true
        case "inbox": inbox = true
        case "tasks": showTasks = true
        case "personal": showPersonal = true
        default: break
        }
    }
    func createDesk(title: String, scope: String) async {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let revision = layout?.revision else { return }
        do {
            try await hub.workOpenDesk(title: trimmed, scope: scope, expectedRevision: revision)
            showNewDeskSheet = false
            await refresh()
            if let created = desks.first(where: { $0.title == trimmed }) {
                visit(created.id, showHUD: true)
            }
        } catch {
            notice = "创建书桌失败：\(error.localizedDescription)"
        }
    }
    func closeDesk(_ id: String) async {
        guard id != "free", let revision = layout?.revision else { return }
        do {
            try await hub.workCloseDesk(id: id, expectedRevision: revision)
            await refresh()
        } catch {
            notice = "关闭书桌失败：\(error.localizedDescription)"
        }
    }
    func createNote(title: String, body: String) async {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        do {
            let ref = try await hub.workCreateIdea(title: trimmed, body: body)
            showNewNoteSheet = false
            clearSecondaryViews()
            open(ref)
            if let loaded = try? await hub.workNote(ref.id) {
                notes[ref.id] = loaded
                storage.store(loaded)
                beginEditingFocusedNote()
            }
        } catch {
            notice = "新建笔记失败：\(error.localizedDescription)"
        }
    }
    func stopActiveChat() async {
        guard let conversation, let reqID = activeTurnRequestID, !stoppingChat else { return }
        stoppingChat = true
        defer { stoppingChat = false }
        do {
            try await hub.workStopChat(conversation: conversation, requestID: reqID)
            await history()
        } catch {
            notice = "停止回复失败，请稍后刷新核对"
        }
    }
    func dispatchTask(_ task: WorkTaskItem, to target: String? = nil) async {
        guard !task.isBlocked, dispatchingTasks.insert(task.id).inserted else { return }
        defer { dispatchingTasks.remove(task.id) }
        do {
            try await hub.workDispatchTask(taskID: task.id, expectedRevision: task.revision, to: target)
            notice = "已委派任务「\(task.title)」"
            await refreshOperations()
        } catch {
            notice = "委派任务失败：\(error.localizedDescription)"
        }
    }
    func togglePersonalTodo(_ todo: WorkPersonalTodo) async {
        guard !todo.readOnly, togglingTodos.insert(todo.id).inserted else { return }
        defer { togglingTodos.remove(todo.id) }
        do {
            try await hub.workTogglePersonalTodo(id: todo.id, revision: todo.revision, complete: !todo.completed)
            await refreshOperations()
        } catch {
            notice = "更新待办状态失败"
        }
    }
    func decidePersonalProposal(_ id: String, approve: Bool) async {
        do {
            try await hub.workDecidePersonalProposal(id: id, approve: approve)
            await refreshOperations()
        } catch {
            notice = "处理个人提议失败"
        }
    }
    func handleDeepLink(_ url: URL) {
        let combined = url.path + " " + (url.fragment ?? "") + " " + (url.query ?? "")
        let notePattern = #"(?:idea|pap|src|exp|post)_[0-9A-HJKMNP-TV-Z]{26}"#
        if let range = combined.range(of: notePattern, options: .regularExpression) {
            let noteID = String(combined[range])
            clearSecondaryViews()
            editingNoteID = nil
            openLink("lumio:" + noteID)
            return
        }
        if combined.contains("/tasks") || combined.contains("task_") {
            showView("tasks")
            return
        }
        if !session.discussion { session.discussion = true }
    }
    var activeContextTitle: String? {
        draftTitle ?? focusedTitle
    }
    func beginEditingFocusedNote() {
        guard let note = focusedNote, note.revision != nil else {
            notice = "当前笔记暂不支持内联编辑（请先刷新获取最新版本）"
            return
        }
        if canTogglePDF && !displayingSource { showSource.insert(note.id) }
        overview = false
        inbox = false
        editingNoteID = note.id
        editTitle = note.title
        editBody = note.body
        editStatus = nil
    }
    func cancelEditing() {
        editingNoteID = nil
        editStatus = nil
    }
    func saveEditing(exitAfter: Bool = false) async {
        guard let id = editingNoteID, let current = notes[id], let revision = current.revision else { return }
        let trimmedTitle = editTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedTitle.isEmpty else { editStatus = "标题不能为空"; return }
        guard !savingNote else { return }
        savingNote = true
        editStatus = "保存中…"
        defer { savingNote = false }
        do {
            let updated = try await hub.workUpdateNote(id: id, title: trimmedTitle, body: editBody, expectedRevision: revision)
            guard !invalidated else { return }
            notes[id] = updated
            storage.store(updated)
            editTitle = updated.title
            editBody = updated.body
            editStatus = "已保存"
            if exitAfter { editingNoteID = nil }
        } catch let failure as Hub.RequestFailure where failure.status == 409 {
            editStatus = "版本冲突：笔记已在别处修改，请先刷新"
        } catch {
            editStatus = "保存失败：\(error.localizedDescription)"
        }
    }
    func loadBacklinks(for id: String? = nil) {
        guard let target = id ?? focus, !invalidated else { return }
        Task {
            guard let links = try? await hub.workLinks(target), !invalidated else { return }
            backlinks[target] = links
        }
    }
    func refreshOperations() async {
        guard !invalidated else { return }
        let conv = conversation
        async let fetchedProposals: [WorkProposal]? = try? hub.workProposals()
        async let fetchedFeed: WorkReadingFeed? = try? hub.workReadingsFeed()
        async let fetchedRuntimes: [WorkRuntime]? = try? hub.workRuntimes()
        async let fetchedTasks: [WorkTaskItem]? = try? hub.workTasks()
        async let fetchedPersonal: WorkPersonalSnapshot? = try? hub.workPersonalView()
        async let fetchedTools: [WorkToolCall]? = conv == nil ? nil : (try? hub.workAssistantTools(conversation: conv!))
        let (p, f, r, t, pers, tl) = await (fetchedProposals, fetchedFeed, fetchedRuntimes, fetchedTasks, fetchedPersonal, fetchedTools)
        guard !invalidated else { return }
        if let p { proposals = p }
        if let f { readings = f.items }
        if let r { runtimes = r }
        if let t { tasks = t }
        if let pers { personal = pers }
        if let tl { toolCalls = tl }
    }
    func decideProposal(_ id: String, accept: Bool) async {
        guard decidingProposals.insert(id).inserted else { return }
        defer { decidingProposals.remove(id) }
        do {
            try await hub.workDecideProposal(id: id, accept: accept)
            proposals.removeAll { $0.id == id }
            notice = accept ? "已批准该操作" : "已拒绝该操作"
            await refreshOperations()
        } catch {
            notice = "审批提交失败，请刷新后核对状态"
        }
    }
    func toggleReadingNotify(_ item: WorkReadingItem) async {
        do {
            try await hub.workReadingSubscription(job: item.job, subscribed: !item.subscribed)
            await refreshOperations()
        } catch {
            notice = "无法更新精读提醒设置"
        }
    }
    func ackReading(_ item: WorkReadingItem) async {
        guard let event = item.event else { return }
        do {
            try await hub.workAckReading(job: item.job, event: event)
            await refreshOperations()
        } catch {
            notice = "无法确认已读状态"
        }
    }
    func cancelReading(_ item: WorkReadingItem) async {
        do {
            try await hub.workCancelReading(job: item.job)
            await refreshOperations()
        } catch {
            notice = "无法取消该后台精读"
        }
    }
    func openReadingSource(_ sourceID: String) {
        inbox = false
        overview = false
        editingNoteID = nil
        openLink("lumio:" + sourceID)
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
        clearSecondaryViews()
        editingNoteID = nil
        session.visit(id, in: layout)
        restore()
        loadPages()
        loadBacklinks()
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
        loadBacklinks(for: id)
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
            await refreshOperations()
            loadBacklinks()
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
        await refreshOperations()
        if !paused { accept(); deliver() }
    }
}
