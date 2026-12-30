import AppKit
@testable import LumioCapture
import PDFKit
import SwiftUI
import XCTest

final class WorkspaceReaderTests: XCTestCase {
    @MainActor func testMarkdownPreservesContentAndEnforcesLinkPolicy() async throws {
        let source = #"""
        # 测试笔记

        1. [[第二篇#章节|别名]]
        2. [[第三篇]]
           1. `[[代码]]`

        公式 $x_a+x_b$ 和 **结论**。
        [论文](lumio:pap_123) [原文](https://example.org/) [备注](notes.md)
        [拒绝](javascript:alert) [文件](file:///tmp/no) [越权](https://fake@example.org/)

        |A|B|
        |---|---|
        |1|2|
        """#
        let rendered = WorkspaceMarkdown.render(source, title: "测试笔记")
        XCTAssertFalse(rendered.string.contains("测试笔记"))
        XCTAssertTrue(rendered.string.contains("1.  别名"))
        XCTAssertTrue(rendered.string.contains("2.  第三篇"))
        XCTAssertTrue(rendered.string.contains("[[代码]]"))
        XCTAssertTrue(rendered.string.contains("$x_a+x_b$"))
        XCTAssertTrue(rendered.string.contains("A\tB"))
        var links = [String]()
        rendered.enumerateAttribute(.link, in: NSRange(location: 0, length: rendered.length)) { target, _, _ in
            if let target = target as? String { links.append(target) }
        }
        XCTAssertEqual(links, ["第二篇", "第三篇", "lumio:pap_123", "https://example.org/", "notes.md"])
        XCTAssertEqual(WorkspaceMarkdown.render("# 另一标题", title: "测试笔记").string, "另一标题")
    }

    func testSwitchesOncePerGestureWithoutMomentum() {
        var gesture = DeskGesture()
        XCTAssertNil(gesture.step(delta: 34, at: 0, begins: true, momentum: false))
        XCTAssertEqual(gesture.step(delta: 33, at: 0.01, begins: false, momentum: false), 1)
        XCTAssertNil(gesture.step(delta: 78, at: 0.08, begins: false, momentum: false))
        XCTAssertNil(gesture.step(delta: 100, at: 0.5, begins: false, momentum: true))
        XCTAssertEqual(gesture.step(delta: -60, at: 1, begins: true, momentum: false), -1)
    }

    @MainActor func testReadingPositionsAreScopedAndSurviveLayout() async throws {
        _ = NSApplication.shared
        let reader = ReaderStrip(frame: NSRect(x: 0, y: 0, width: 960, height: 640))
        var saved = ["first/x": 1.0, "first/b/y": 92.0, "second/b/y": 180.0]
        let initial = saved
        let pages = ["a", "b", "c"].map { ReaderPage(id: $0, title: "示例标题", markdown: String(repeating: "长笔记\n\n", count: 96), pdf: nil) }
        func show(_ desk: String, _ selected: String) throws -> NSScrollView {
            reader.apply(WorkspaceReader(deskID: desk, pages: pages, selectedID: selected,
                positions: Binding(get: { saved }, set: { saved = $0 }), select: { _ in }, openLink: { _ in },
                close: { _ in }, switchDesk: { _ in }))
            reader.layoutSubtreeIfNeeded()
            let row = try XCTUnwrap(reader.documentView)
            return try XCTUnwrap(row.subviews[1].subviews.compactMap { $0 as? NSScrollView }.first)
        }
        let first = try show("first", "b")
        XCTAssertEqual(first.contentView.bounds.minY, 92, accuracy: 1)
        XCTAssertGreaterThan(reader.contentView.bounds.minX, 400)
        let second = try show("second", "a")
        XCTAssertEqual(second.contentView.bounds.minY, 180, accuracy: 1)
        XCTAssertEqual(reader.contentView.bounds.minX, 0, accuracy: 1)
        let again = try show("first", "b")
        XCTAssertTrue(again === first)
        XCTAssertEqual(again.contentView.bounds.minY, 92, accuracy: 1)
        XCTAssertEqual(saved, initial, "Restoring positions must not trigger a state update.")
        reader.frame.size.width = 600
        reader.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(reader.contentView.bounds.minX, 600)
        reader.slide(540)
        try await Task.sleep(nanoseconds: 300_000_000)
        XCTAssertEqual(saved["first/x"], 2)
        XCTAssertNil(saved["second/x"])
    }

    @MainActor func testPDFUsesContinuousVerticalPages() async throws {
        _ = NSApplication.shared
        let document = PDFDocument()
        document.insert(PDFPage(), at: 0)
        document.insert(PDFPage(), at: 1)
        let page = ReaderPage(id: "p", title: "文稿", markdown: nil, pdf: try XCTUnwrap(document.dataRepresentation()))
        let reader = ReaderStrip(frame: NSRect(x: 0, y: 0, width: 660, height: 570))
        reader.apply(WorkspaceReader(deskID: "d", pages: [page], selectedID: page.id, positions: .constant([:]),
            select: { _ in }, openLink: { _ in }, close: { _ in }, switchDesk: { _ in }))
        reader.layoutSubtreeIfNeeded()
        let pdf = try XCTUnwrap(reader.documentView?.subviews.first?.subviews.compactMap { $0 as? PDFView }.first)
        XCTAssertEqual(pdf.document?.pageCount, 2)
        XCTAssertEqual(pdf.delegate?.responds(to: NSSelectorFromString("PDFViewWillClickOnLink:withURL:")), true)
        XCTAssertEqual(pdf.displayMode, .singlePageContinuous)
        XCTAssertEqual(pdf.displayDirection, .vertical)
        XCTAssertGreaterThan(pdf.bounds.width, 600)
    }
}
