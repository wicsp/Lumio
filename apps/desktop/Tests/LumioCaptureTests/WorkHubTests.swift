import CryptoKit
import Foundation
@testable import LumioCapture
import XCTest

final class WorkHubTests: XCTestCase {
    private let origin = URL(string: "https://example.org")!
    private let noteID = "pap_00000000000000000000000001"
    private let deskID = "desk_00000000000000000000000001"
    private let conversation = "conv_00000000000000000000000001"
    private let requestID = "desktop-workbench-request-01"
    private let fileID = "art_00000000000000000000000001"

    private func hub(_ respond: @escaping (URLRequest) throws -> Data) -> Hub {
        Hub(origin: origin, token: "synthetic") { request in
            let url = try XCTUnwrap(request.url)
            XCTAssertEqual(url.host, "example.org")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer synthetic")
            let response = try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil))
            return (try respond(request), response)
        }
    }

    func testLayoutPreservesOrderAndFreeDeskAndSkipsArchives() async throws {
        let client = hub { request in
            XCTAssertEqual(request.url?.absoluteString, "https://example.org/v2/desk?topics=1")
            return Data("""
            {"active_desk":"desk_00000000000000000000000002","revision":9,
            "topics":[{"id":"\(self.deskID)","title":"阅读","home":"\(self.noteID)"},
            {"id":"desk_00000000000000000000000002","title":"归档","home":"\(self.noteID)","archived":true}],
            "desks":{"free":[],"\(self.deskID)":[
                {"kind":"task","id":"task_00000000000000000000000002"},
                {"kind":"note","id":"\(self.noteID)"},{"kind":"note","id":"\(self.noteID)"}]}}
            """.utf8)
        }
        let layout = try await client.workLayout()
        XCTAssertEqual(layout.active, "free")
        XCTAssertEqual(layout.revision, 9)
        XCTAssertEqual(layout.desks.map(\.id), [deskID, "free"])
        XCTAssertEqual(layout.desks[0].papers, [WorkRef(id: noteID, title: "阅读")])
        XCTAssertTrue(layout.desks[1].papers.isEmpty)
    }

    func testSearchAndNoteReferencesCannotEscapeURL() async throws {
        let client = hub { request in
            if request.url?.path == "/v2/knowledge/search" {
                XCTAssertTrue(request.url!.absoluteString.contains("q=C%2B%2B%20%26%20%23"))
                return Data("""
                {"hits":[{"note":{"id":"\(self.noteID)","title":"C++","path":"library/papers/sample.md"}}]}
                """.utf8)
            }
            XCTAssertTrue(request.url!.absoluteString.contains("/v2/knowledge/notes/folder%2Fa%3Fb%23c"))
            return Data("""
            {"note":{"id":"\(self.noteID)","title":"C++","path":"sample.md"},"body":"正文 [v1](lumio:\(self.fileID))"}
            """.utf8)
        }
        let results = try await client.workSearch("C++ & #")
        XCTAssertEqual(results, [WorkRef(id: noteID, title: "C++")])
        let note = try await client.workNote("folder/a?b#c")
        XCTAssertEqual(note.id, noteID)
        XCTAssertEqual(note.artifacts, [fileID])
        do {
            _ = try await client.workNote("..")
            XCTFail("unsafe path")
        } catch is CaptureFailure {}
    }

    func testOnlyLibraryPDFWithMatchingDigestIsShown() async throws {
        let image = "art_00000000000000000000000002"
        let missing = "art_00000000000000000000000003"
        let body = "[missing](lumio:\(missing)) ![image](lumio:\(image)) [read](lumio:\(fileID)) [duplicate](lumio:\(fileID))"
        let note = WorkNote(id: noteID, title: "PDF", body: body, revision: nil, artifacts: WorkNote.fileLinks(body))
        XCTAssertEqual(note.artifacts, [missing, fileID])
        let data = Data("%PDF-1.7".utf8)
        let hash = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        func library(_ corrupt: Bool) -> Hub {
            hub { request in
                if request.url?.lastPathComponent == missing {
                    throw Hub.RequestFailure(status: 404, detail: nil)
                }
                if request.url?.path.hasSuffix("/content") == true {
                    XCTAssertTrue(request.url!.absoluteString.contains("library=1"))
                    return corrupt ? Data("%PDF-1.6".utf8) : data
                }
                XCTAssertEqual(request.url?.path, "/v2/execution/artifacts/\(self.fileID)")
                return Data("""
                {"status":"ready","owner":{"module":"library"},"id":"\(self.fileID)",
                "media_type":"application/pdf","size":\(data.count),"sha256":"\(hash)"}
                """.utf8)
            }
        }
        let received = try await library(false).workPDF(note)
        XCTAssertEqual(received, data)
        do {
            _ = try await library(true).workPDF(note)
            XCTFail("digest mismatch")
        } catch is CaptureFailure {}
    }

    func testDiscussionMergesForegroundDeliveriesAndPaginatesGlobally() async throws {
        let client = hub { request in
            XCTAssertEqual(request.url?.path, "/v2/assistant/discussion")
            let payload = try JSONDecoder().decode([String: String].self, from: XCTUnwrap(request.httpBody))
            XCTAssertEqual(payload, ["conversation": self.conversation, "before": "turn_00000000000000000000000003"])
            return Data("""
            {"items":[{"request_id":"\(self.requestID)","status":"done","desk":"free",
            "question":{"id":"q","content":"阅读","created":"2026-12-30T00:00:00Z"},
            "answer":{"id":"a","content":"结果","created":"2026-12-30T00:00:02Z"}}],
            "utterances":[{"id":"j","request_id":"\(self.requestID)","created":"2026-12-30T00:00:01Z","content":"已保存"}],
            "before":"turn_00000000000000000000000002"}
            """.utf8)
        }
        let history = try await client.workHistory(conversation, before: "turn_00000000000000000000000003")
        XCTAssertEqual(history.messages.map(\.content), ["阅读", "已保存", "结果"])
        XCTAssertEqual(history.messages.map(\.role), ["user", "assistant", "assistant"])
        XCTAssertEqual(history.before, "turn_00000000000000000000000002")
    }

    func testInputAndChatUseSameFrozenFocusAndRequestID() async throws {
        let input = WorkInput(requestID: requestID, conversation: conversation, message: "继续阅读", desk: deskID,
                              revision: 9, primary: noteID, sent: Date(timeIntervalSince1970: 1_800_000_000),
                              timeZone: try XCTUnwrap(TimeZone(identifier: "Asia/Shanghai")))
        let recovered = try JSONDecoder().decode(WorkInput.self, from: JSONEncoder().encode(input))
        let client = hub { request in
            let body = try XCTUnwrap(request.httpBody)
            let values = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
            let accepting = values["action"] as? String == "accept"
            XCTAssertEqual(request.url?.path, "/v2/assistant/inputs")
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-Lumio-Resume"), accepting ? "1" : nil)
            try self.checkSample(accepting ? "main-input-command.workbench" : "main-input-command.workbench-list", body)
            return Data("""
            {"items":[{"request_id":"\(self.requestID)","status":"\(accepting ? "waiting" : "running")"}]}
            """.utf8)
        }
        let status = try await client.workAccept(input)
        XCTAssertEqual(status, "waiting")
        let receipt = try await client.workReceipt(recovered)
        XCTAssertEqual(receipt, "running")
        let chat = try client.workChatRequest(recovered)
        XCTAssertEqual(chat.url?.path, "/v2/assistant/chat")
        XCTAssertEqual(chat.value(forHTTPHeaderField: "Accept"), "application/x-ndjson")
        try checkSample("assistant-chat-request.workbench", XCTUnwrap(chat.httpBody))
    }

    func testRestartPreservesRequestBytesAndDoesNotInventIdentityForLegacyNotes() throws {
        let original = WorkInput(requestID: requestID, conversation: conversation, message: "原始输入🌱", desk: "free",
                                 revision: 11, primary: "filename.md", sent: Date(timeIntervalSince1970: 1_800_000_000.1234),
                                 timeZone: try XCTUnwrap(TimeZone(identifier: "Asia/Shanghai")))
        let restored = try JSONDecoder().decode(WorkInput.self, from: JSONEncoder().encode(original))
        for operation in [WorkInput.Action.accept, .list, .chat] {
            XCTAssertEqual(try original.body(operation), try restored.body(operation))
        }
        let accepted = try XCTUnwrap(JSONSerialization.jsonObject(with: restored.body(.accept)) as? [String: Any])
        let focus = try XCTUnwrap(accepted["focus"] as? [String: Any])
        XCTAssertNil(focus["primary"])
        let scene = try XCTUnwrap(focus["scene"] as? [String: Any])
        XCTAssertEqual(scene["desk"] as? String, "free")
        XCTAssertEqual(scene["timezone"] as? String, "Asia/Shanghai")
        XCTAssertEqual(scene["captured_at"] as? String, "2027-01-15T08:00:00.123Z")
    }

    private func checkSample(_ name: String, _ data: Data) throws {
        let path = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../Fixtures/\(name).json")
        let value = try JSONSerialization.jsonObject(with: data)
        if let sent = (value as? [String: Any])?["sent"] as? String {
            XCTAssertTrue(sent.hasSuffix("Z"))
        }
        let normalized = try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .prettyPrinted, .withoutEscapingSlashes]) + Data("\n".utf8)
        if ProcessInfo.processInfo.environment["LUMIO_UPDATE_DESKTOP_FIXTURES"] == "1" {
            try normalized.write(to: path, options: .atomic)
        } else {
            XCTAssertEqual(normalized, try Data(contentsOf: path))
        }
    }

    func testStreamRetryAndFinalReplaceInterimOnly() throws {
        var stream = WorkReplyStream()
        XCTAssertFalse(try stream.consume(#"{"type":"reasoning","delta":"internal"}"#))
        XCTAssertTrue(try stream.consume(#"{"type":"token","delta":"查阅中"}"#))
        XCTAssertEqual(stream.text, "查阅中")
        XCTAssertTrue(try stream.consume(#"{"type":"model_waiting","retry":true}"#))
        XCTAssertEqual(stream.text, "")
        XCTAssertTrue(try stream.consume(#"{"type":"token","delta":"重试"}"#))
        XCTAssertFalse(stream.finished)
        XCTAssertTrue(try stream.consume(#"{"type":"result","messages":[{"role":"user","content":"问题"},{"role":"assistant","content":"已完成"}]}"#))
        XCTAssertEqual(stream.text, "已完成")
        XCTAssertTrue(stream.finished)
        var failed = WorkReplyStream()
        XCTAssertThrowsError(try failed.consume(#"{"type":"error","error":"busy"}"#))
        XCTAssertFalse(failed.finished)
    }
    func testNavigationCannotStealAnotherDeskOrOpenExternalAddresses() throws {
        var stream = WorkReplyStream()
        _ = try stream.consume(#"{"type":"ui","action":{"action":"desk_place","target":{"module":"knowledge","id":"pap_00000000000000000000000001"}}}"#)
        XCTAssertEqual(stream.navigation?.note(on: "free", sentFrom: "free"), noteID)
        XCTAssertNil(stream.navigation?.note(on: "free", sentFrom: deskID))
        _ = try stream.consume(#"{"type":"token","delta":"合成内容"}"#)
        XCTAssertNil(stream.navigation)
        _ = try stream.consume(#"{"type":"ui","action":{"action":"navigate","target":{"module":"knowledge","id":"https://example.org"}}}"#)
        XCTAssertNil(stream.navigation?.note(on: "free", sentFrom: "free"))
    }
}
