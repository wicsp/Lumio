import Foundation
@testable import LumioCapture
import XCTest

final class GitHubRegistrationLinkTests: XCTestCase {
    func testOnlyOpensTheRegistrationRouteForAnHTTPSHubAndAccount() throws {
        var url = try XCTUnwrap(URLComponents(string: "lumio-capture://register-github-app"))
        func link(_ hub: String, _ owner: String) throws -> GitHubRegistrationLink? {
            url.queryItems = [URLQueryItem(name: "hub", value: hub), URLQueryItem(name: "owner", value: owner)]
            return GitHubRegistrationLink(url: try XCTUnwrap(url.url))
        }
        XCTAssertEqual(try link("https://fixture.example", "sample-owner")?.hub.host, "fixture.example")
        XCTAssertNil(try link("http://fixture.example", "owner"))
        XCTAssertNil(try link("https://other@fixture.example", "owner"))
        XCTAssertNil(try link("https://fixture.example/a", "owner"))
        XCTAssertNil(try link("https://fixture.example", "owner/name"))
        url.host = "unknown-action"
        XCTAssertNil(try link("https://fixture.example", "owner"))
    }
}
