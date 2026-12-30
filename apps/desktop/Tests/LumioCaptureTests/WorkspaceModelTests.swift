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
}
