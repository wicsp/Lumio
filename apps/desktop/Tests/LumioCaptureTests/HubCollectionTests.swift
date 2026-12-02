import Foundation
@testable import LumioCapture
import XCTest

final class HubCollectionTests: XCTestCase {
    func testAnswerAndTaskFromSpokenCaptureLinkToTheCreatedTask() async throws {
        let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../Fixtures/collection.hold-task.json")
        let response = try Data(contentsOf: fixture)
        let collectionID = "col_00000000000000000000000001"
        let hub = Hub(origin: URL(string: "https://example.com")!, token: "synthetic") { request in
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(request.url?.path, "/v2/collections/\(collectionID)")
            let url = try XCTUnwrap(request.url)
            return (response, try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
        }

        let result = try await hub.collection(collectionID)
        XCTAssertEqual(result.outcomes.first?.intent.text, "会用同一批合成短问题离线比较重排。")
        let link = try XCTUnwrap(hub.taskLinks(for: result).first)
        XCTAssertEqual(hub.taskLinks(for: result).count, 1)
        XCTAssertEqual(link.title, "四条短问题的重排对照")
        XCTAssertEqual(link.url.absoluteString, "https://example.com#work/task_00000000000000000000000002")
    }

    func testLinksOnlyReadyTasksAndKeepsTheirOrder() throws {
        let result = try JSONDecoder().decode(Hub.Collected.self, from: Data("""
            {"id":"col_00000000000000000000000001","state":"completed","outcomes":[
              {"intent":{"kind":"task","title":"Pending"},"state":"pending"},
              {"intent":{"kind":"task","title":"First"},"state":"ready",
               "resource":{"module":"work","id":"task_00000000000000000000000002"}},
              {"intent":{"kind":"task","title":"Wrong resource"},"state":"ready",
               "resource":{"module":"work","id":"prj_00000000000000000000000003"}},
              {"intent":{"kind":"task","title":"Failed"},"state":"failed"},
              {"intent":{"kind":"task","title":"Second"},"state":"ready",
               "resource":{"module":"work","id":"task_00000000000000000000000004"}}
            ]}
            """.utf8))
        let hub = Hub(origin: URL(string: "http://127.0.0.1:7420")!, token: nil)
        let links = hub.taskLinks(for: result)
        XCTAssertEqual(links.map(\.title), ["First", "Second"])
        XCTAssertEqual(links.map { $0.url.fragment }, [
            "work/task_00000000000000000000000002", "work/task_00000000000000000000000004"
        ])
    }
}
