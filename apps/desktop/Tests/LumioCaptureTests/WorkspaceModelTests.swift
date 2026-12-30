import AppKit
import SwiftUI
@testable import LumioCapture
import XCTest

final class WorkspaceModelTests: XCTestCase {
    private let a = WorkRef(id: "idea_00000000000000000000000001", title: "记忆在何时变得清晰")
    private let b = WorkRef(id: "idea_00000000000000000000000002", title: "间隔练习的记录")
    private let c = "conv_00000000000000000000000001"
    private let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    private var host: URL { URL(string: "https://example.org")! }
    private var hub: Hub { Hub(origin: host, token: "fixture") { _ in throw URLError(.notConnectedToInternet) } }
    private var layout: WorkLayout {
        WorkLayout(desks: [WorkDesk(id: "desk_00000000000000000000000001", title: "阅读与记忆", home: a.id, papers: [b, b]),
                            WorkDesk(id: "free", title: "自由书桌", home: nil, papers: [])],
                   active: "desk_00000000000000000000000001", revision: 1)
    }

    override func tearDownWithError() throws {
        if FileManager.default.fileExists(atPath: root.path) { try FileManager.default.removeItem(at: root) }
    }
    private func seed() {
        let dir = WorkspaceStorage(hub: hub, root: root)
        let sample = [WorkMessage(id: "q", requestID: "1", role: "user", content: "第七天的差异说明了什么？", status: "done", desk: nil),
                      WorkMessage(id: "a", requestID: "1", role: "assistant", content: "需要对照**练习前的分数**，并检查两组的材料难度。", status: "done", desk: nil)]
        dir.store(ReadingCopy(layout: layout, conversation: c, messages: sample, synced: Date()))
        dir.store(WorkNote(id: a.id, title: a.title, body: "# " + a.title + "\n\n一段经历被记住的那一刻，和它被重新提取的那一刻，往往不同。\n\n## 把阅读与回忆分开\n\n先读一段短文，合上后写下三个关键词。第二轮只给关键词，请读者复原它们之间的关系。\n\n打开 [[间隔练习的记录]] 对照第七天的数据。", revision: nil, artifacts: []))
        dir.store(WorkNote(id: b.id, title: b.title, body: "## 第二轮观察\n\n| 条件 | 即时 | 七天后 |\n|---|---|---|\n| 重复阅读 | 90 | 54 |\n| 主动提取 | 85 | 68 |\n\n数值为合成样本，仅用于演示。", revision: nil, artifacts: []))
    }

    @MainActor func testSwitchDraftAndReadingRestore() async throws {
        seed()
        let model = WorkspaceModel(hub: hub, root: root)
        XCTAssertEqual(model.refs.map(\.id), [a.id, b.id])
        XCTAssertEqual(model.pages.first?.title, a.title)
        model.draft = "先看第二组。"
        model.select(b.id)
        XCTAssertEqual(model.draftTitle, a.title)
        model.session.offsets["page"] = 208
        model.step(1)
        XCTAssertEqual(model.draft, "")
        model.draft = "另一张桌的想法"
        model.step(-1)
        XCTAssertEqual(model.draft, "先看第二组。")
        model.session.close(a.id)
        XCTAssertTrue(model.flush())
        let restored = WorkspaceModel(hub: hub, root: root)
        XCTAssertEqual(restored.refs, [b])
        XCTAssertEqual(restored.focus, b.id)
        XCTAssertEqual(restored.session.offsets["page"], 208)
        XCTAssertEqual(restored.draft, model.draft)
        XCTAssertEqual(restored.pages.first?.markdown?.contains("第二轮"), true)
        XCTAssertEqual(restored.lines.count, 2)
        restored.step(1)
        XCTAssertEqual(restored.draft, "另一张桌的想法")
        restored.invalidate()
        model.invalidate()
    }

    @MainActor func testUnsyncedInputKeepsOriginalReceiptAcrossOfflineRestart() async throws {
        seed()
        let model = WorkspaceModel(hub: hub, root: root)
        model.draft = "  请继续  "
        model.submit()
        model.submit()
        await model.refresh()
        XCTAssertEqual(model.session.outbox.count, 1)
        let first = try XCTUnwrap(model.session.outbox.first)
        XCTAssertEqual(first.message, "  请继续  ")
        XCTAssertEqual(first.primary, a.id)
        XCTAssertEqual(first.desk, layout.active)
        let store = WorkspaceStorage(hub: hub, root: root)
        store.trim(limit: 0)
        XCTAssertNil(store.note(a.id))
        XCTAssertEqual(store.session().outbox, [first])
        let other = WorkspaceStorage(hub: Hub(origin: host, token: "different"), root: root)
        XCTAssertNil(other.copy())
        XCTAssertTrue(other.session().outbox.isEmpty)
        model.invalidate()
        XCTAssertNil(store.copy())
        XCTAssertTrue(store.session().outbox.isEmpty)
    }

    @MainActor func testNativeWorkspaceLayoutWithFixture() async throws {
        _ = NSApplication.shared
        seed()
        let model = WorkspaceModel(hub: hub, root: root)
        let host = NSHostingView(rootView: WorkspaceView(model: model))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1380, height: 780),
                              styleMask: [.titled, .resizable], backing: .buffered, defer: false)
        window.contentView = host
        host.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(150))
        host.layoutSubtreeIfNeeded()
        func collect(_ item: NSView) -> [NSView] { [item] + item.subviews.flatMap(collect) }
        let strip = try XCTUnwrap(collect(host).compactMap { $0 as? ReaderStrip }.first)
        XCTAssertGreaterThan(strip.bounds.width, 650)
        let texts = collect(host).compactMap { ($0 as? NSTextView)?.string }.joined()
        XCTAssertTrue(texts.contains("第二轮观察"))
        XCTAssertTrue(texts.contains("练习前的分数"))
        model.session.sidebar = false
        host.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(80))
        host.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(strip.bounds.width, 800)
        window.setContentSize(NSSize(width: 800, height: 550))
        host.layoutSubtreeIfNeeded()
        XCTAssertLessThan(strip.bounds.width, 600)
        model.invalidate()
    }
    @MainActor func testLongDiscussionFollowsUntilReadingAndResumesAtBottom() async throws {
        _ = NSApplication.shared
        var rows = (1...15).map { DiscussionLine(id: String($0), label: "Lumio", text: "这是第\($0)条合成消息。", mine: false) }
        let host = NSHostingView(rootView: DiscussionLog(lines: rows, link: { _ in }))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 360, height: 310),
                              styleMask: [.titled, .resizable], backing: .buffered, defer: false)
        window.contentView = host
        func settle() async throws {
            host.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(80))
            host.layoutSubtreeIfNeeded()
        }
        try await settle()
        func find(_ item: NSView) -> NSScrollView? {
            if let scroll = item as? NSScrollView { return scroll }
            return item.subviews.compactMap(find).first
        }
        let scroll = try XCTUnwrap(find(host))
        let text = try XCTUnwrap(scroll.documentView as? NSTextView)
        XCTAssertGreaterThan(text.frame.height, 400)
        XCTAssertTrue(text.visibleRect.contains(NSPoint(x: 10, y: text.bounds.maxY - 1)), "The end of the discussion must be visible, including during initial reflow")
        scroll.contentView.scroll(to: NSPoint(x: 0, y: 130))
        // NSTextView may snap the requested point to a line boundary. The user's
        // position is the actual clip origin after AppKit finishes that scroll.
        scroll.reflectScrolledClipView(scroll.contentView)
        try await settle()
        let reading = scroll.contentView.bounds.minY
        XCTAssertGreaterThan(reading, 0)
        XCTAssertLessThan(scroll.contentView.bounds.maxY, text.bounds.maxY - 100)
        rows.append(DiscussionLine(id: "flow", label: "Lumio", text: "流式", mine: false))
        host.rootView = DiscussionLog(lines: rows, link: { _ in })
        try await settle()
        XCTAssertEqual(scroll.contentView.bounds.minY, reading, accuracy: 1)
        scroll.contentView.scroll(to: NSPoint(x: 0, y: text.frame.height - scroll.contentSize.height))
        rows[rows.count - 1] = DiscussionLine(id: "flow", label: "Lumio", text: String(repeating: "继续生成。", count: 100), mine: false)
        host.rootView = DiscussionLog(lines: rows, link: { _ in })
        try await settle()
        XCTAssertTrue(text.visibleRect.contains(NSPoint(x: 10, y: text.bounds.maxY - 1)), "The end of the discussion must be visible, including during initial reflow")
    }

    @MainActor func testRedesignedNavigationFocusModeAndPinning() async throws {
        seed()
        let model = WorkspaceModel(hub: hub, root: root)
        XCTAssertTrue(model.session.sidebar)
        XCTAssertTrue(model.session.discussion)
        XCTAssertEqual(model.focus, a.id)

        // Step papers horizontally with bounds clamping
        model.stepPaper(1)
        XCTAssertEqual(model.focus, b.id)
        model.stepPaper(1)
        XCTAssertEqual(model.focus, b.id)
        model.stepPaper(-1)
        XCTAssertEqual(model.focus, a.id)

        // Toggle focus mode collapses both sidebars and restores previous state
        model.toggleFocusMode()
        XCTAssertTrue(model.isFocusMode)
        XCTAssertFalse(model.session.sidebar)
        XCTAssertFalse(model.session.discussion)
        model.toggleFocusMode()
        XCTAssertFalse(model.isFocusMode)
        XCTAssertTrue(model.session.sidebar)
        XCTAssertTrue(model.session.discussion)

        // Pinning a paper opens discussion and attaches context chip
        model.session.discussion = false
        model.pinToDiscussion(b.id)
        XCTAssertTrue(model.session.discussion)
        XCTAssertEqual(model.draftTitle, b.title)
        model.clearDraftFocus()
        XCTAssertNil(model.draftTitle)

        // Visiting a paper from sidebar switches desk and focuses it
        model.step(1)
        XCTAssertEqual(model.session.selected, "free")
        model.visitPaper(deskID: "desk_00000000000000000000000001", paperID: b.id)
        XCTAssertEqual(model.session.selected, "desk_00000000000000000000000001")
        XCTAssertEqual(model.focus, b.id)

        // Legacy DeskSession JSON without `sidebar` decodes cleanly
        let legacyJSON = Data(#"{"selected":"free","discussion":false}"#.utf8)
        let decoded = try JSONDecoder().decode(DeskSession.self, from: legacyJSON)
        XCTAssertEqual(decoded.selected, "free")
        XCTAssertFalse(decoded.discussion)
        XCTAssertTrue(decoded.sidebar)

        model.invalidate()
    }

    @MainActor func testPhase2And3InlineEditBacklinksApprovalsReadingsAndRuntimes() async throws {
        var acceptedProposal = false
        var savedBody: String?
        let mockHub = Hub(origin: host, token: "fixture") { request in
            let url = try XCTUnwrap(request.url)
            let path = url.path
            func ok(_ json: String) -> (Data, URLResponse) {
                (Data(json.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }
            if path.hasSuffix("/document"), request.httpMethod == "PUT" {
                let obj = try JSONSerialization.jsonObject(with: try XCTUnwrap(request.httpBody)) as? [String: Any]
                savedBody = obj?["body"] as? String
                return ok("""
                {"request_id":"req_1","revision":"rev_2","document":{"note":{"id":"\(self.a.id)","title":"新标题","path":"ideas/a.md"},"body":"更新后的正文","revision":"rev_2"}}
                """)
            }
            if path.hasSuffix("/links") {
                return ok("""
                {"incoming":[{"note":{"id":"\(self.b.id)","title":"\(self.b.title)","path":"ideas/b.md"}}],"work_incoming":[{"task":{"id":"task_01J00000000000000000000001","title":"验证实验"}}]}
                """)
            }
            if path.hasSuffix("/v2/approval/proposals") {
                if acceptedProposal { return ok("[]") }
                return ok("""
                [{"id":"prop_01J00000000000000000000001","operation":{"op":"exec.privileged","args":{"runtime":"act_01J00000000000000000000001","job":"job_01J00000000000000000000001","argv":["pytest","tests/kv.py"]}},"reason":"运行基准测试","created":"2026-12-30T12:00:00Z"}]
                """)
            }
            if path.hasSuffix("/accept"), request.httpMethod == "POST" {
                acceptedProposal = true
                return ok("{}")
            }
            if path.hasSuffix("/v2/assistant/readings/feed") {
                return ok("""
                {"revision":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","items":[{"job":"job_01J00000000000000000000002","question":"总结实验结论","status":"done","runtime":"macsp","model":"codex","sources":["\(self.a.id)"],"subscribed":true,"event":"job_01J00000000000000000000002:done","report":{"answer":"效果提升显著","evidence":[{"source":"\(self.a.id)","quote":"主动提取保留率更高"}]},"created":"2026-12-30T12:00:00Z"}]}
                """)
            }
            if path.hasSuffix("/v2/execution/runtimes") {
                return ok("""
                [{"actor":"act_01J00000000000000000000001","online":true,"last_seen":"2026-12-30T12:00:00Z","registration":{"name":"macsp","engines":[{"name":"codex","version":"0.166.0"}],"tags":["gpu:1"],"max_concurrent":2}}]
                """)
            }
            throw URLError(.badURL)
        }

        let dir = WorkspaceStorage(hub: mockHub, root: root)
        dir.store(ReadingCopy(layout: layout, conversation: c, messages: [], synced: Date()))
        dir.store(WorkNote(id: a.id, title: a.title, body: "初始正文", revision: "rev_1", artifacts: []))

        let model = WorkspaceModel(hub: mockHub, root: root)
        XCTAssertTrue(model.canEditFocusedNote)
        model.beginEditingFocusedNote()
        XCTAssertTrue(model.isEditing)
        model.editTitle = "新标题"
        model.editBody = "更新后的正文"
        XCTAssertTrue(model.isEditDirty)
        await model.saveEditing(exitAfter: true)
        XCTAssertFalse(model.isEditing)
        XCTAssertEqual(savedBody, "更新后的正文")
        XCTAssertEqual(model.focusedNote?.title, "新标题")
        XCTAssertEqual(model.focusedNote?.revision, "rev_2")

        // Backlinks
        let links = try await mockHub.workLinks(a.id)
        XCTAssertEqual(links.incoming.count, 1)
        XCTAssertEqual(links.taskIncoming.count, 1)

        // Phase 3 operations: proposals + readings + runtimes
        await model.refreshOperations()
        XCTAssertEqual(model.proposals.count, 1)
        XCTAssertEqual(model.proposals.first?.command, "pytest tests/kv.py")
        XCTAssertEqual(model.readings.count, 1)
        XCTAssertEqual(model.runtimes.count, 1)
        XCTAssertEqual(model.onlineRuntimeCount, 1)
        XCTAssertEqual(model.inboxCount, 2) // 1 proposal + 1 unread reading

        await model.decideProposal("prop_01J00000000000000000000001", accept: true)
        XCTAssertTrue(acceptedProposal)
        XCTAssertTrue(model.proposals.isEmpty)
        XCTAssertEqual(model.inboxCount, 1)

        model.invalidate()
    }

    @MainActor func testFeatures1To4DeskNoteChatStopTasksPersonalAndDeepLink() async throws {
        var stoppedRequest: String?
        var createdNoteTitle: String?
        var toggledTodo = false
        var dispatchedTask = false
        let mockHub = Hub(origin: host, token: "fixture") { request in
            let url = try XCTUnwrap(request.url)
            let path = url.path
            func ok(_ json: String) -> (Data, URLResponse) {
                (Data(json.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }
            if path == "/v2/knowledge/notes", request.httpMethod == "POST" {
                let obj = try JSONSerialization.jsonObject(with: try XCTUnwrap(request.httpBody)) as? [String: Any]
                createdNoteTitle = (obj?["note"] as? [String: Any])?["title"] as? String
                return ok(#"{"id":"idea_01J00000000000000000000009","path":"ideas/new.md"}"#)
            }
            if path == "/v2/assistant/chat/stop", request.httpMethod == "POST" {
                let obj = try JSONSerialization.jsonObject(with: try XCTUnwrap(request.httpBody)) as? [String: Any]
                stoppedRequest = obj?["request_id"] as? String
                return ok("{}")
            }
            if path.hasSuffix("/tools") {
                return ok(#"[{"id":"tool_01J00000000000000000000001","turn":"turn_01J00000000000000000000001","name":"knowledge__search","status":"succeeded","created":"2026-12-30T12:00:00Z"}]"#)
            }
            if path == "/v2/work/tasks" {
                return ok("""
                [
                  {"id":"task_01J00000000000000000000001","title":"开放任务","description":"可委派","revision":2,"outcome":"open","turn":{"kind":"human"},"blocked_by":[],"next_target":{"target":"codex@macsp"},"tags":["ui"],"updated":"2026-12-30T12:00:00Z"},
                  {"id":"task_01J00000000000000000000002","title":"受阻任务","description":"等前置","revision":1,"outcome":"open","turn":{"kind":"human"},"blocked_by":["task_01J00000000000000000000001"],"tags":[],"updated":"2026-12-30T12:00:00Z"}
                ]
                """)
            }
            if path == "/v2/work/commands", request.httpMethod == "POST" {
                dispatchedTask = true
                return ok("{}")
            }
            if path == "/v2/personal" {
                return ok("""
                {"timezone":"Asia/Shanghai","sync_ok":true,"events":[{"id":"pev_01J00000000000000000000001","title":"组会","schedule":{"kind":"timed","start":"2026-12-30T14:00:00+08:00","end":"2026-12-30T15:00:00+08:00"}}],"todos":[{"id":"ptd_01J00000000000000000000001","revision":1,"title":"买咖啡","status":"open","read_only":false}],"proposals":[]}
                """)
            }
            if path == "/v2/personal/todo-status", request.httpMethod == "POST" {
                toggledTodo = true
                return ok("{}")
            }
            throw URLError(.badURL)
        }

        let dir = WorkspaceStorage(hub: mockHub, root: root)
        let runningMsg = [WorkMessage(id: "m1", requestID: "req_running", role: "user", content: "测试", status: "running", desk: nil)]
        dir.store(ReadingCopy(layout: layout, conversation: c, messages: runningMsg, synced: Date()))
        let model = WorkspaceModel(hub: mockHub, root: root)

        // Feature 1: createNote
        await model.createNote(title: "新灵感", body: "正文")
        XCTAssertEqual(createdNoteTitle, "新灵感")

        // Feature 2: stopActiveChat & toolCalls
        XCTAssertEqual(model.activeTurnRequestID, "req_running")
        await model.stopActiveChat()
        XCTAssertEqual(stoppedRequest, "req_running")

        // Feature 4: tasks + blocked delegation guard + personal todos
        await model.refreshOperations()
        XCTAssertEqual(model.toolCalls.count, 1)
        XCTAssertEqual(model.tasks.count, 2)
        XCTAssertEqual(model.openHumanTaskCount, 1) // blocked task excluded
        let blocked = try XCTUnwrap(model.tasks.first(where: \.isBlocked))
        await model.dispatchTask(blocked)
        XCTAssertFalse(dispatchedTask)
        let ready = try XCTUnwrap(model.tasks.first(where: \.isHumanTurn))
        await model.dispatchTask(ready)
        XCTAssertTrue(dispatchedTask)

        XCTAssertEqual(model.personal?.events.count, 1)
        XCTAssertEqual(model.openPersonalTodoCount, 1)
        let todo = try XCTUnwrap(model.personal?.todos.first)
        await model.togglePersonalTodo(todo)
        XCTAssertTrue(toggledTodo)

        // Feature 3: deep link routing from F18 capture panel
        model.handleDeepLink(URL(string: "https://example.org/#/tasks/task_01J00000000000000000000001")!)
        XCTAssertTrue(model.showTasks)
        model.handleDeepLink(URL(string: "https://example.org/#/notes/\(a.id)")!)
        XCTAssertFalse(model.showTasks)
        XCTAssertEqual(model.focus, a.id)

        model.invalidate()
    }
}
