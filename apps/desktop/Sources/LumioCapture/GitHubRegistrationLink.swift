import Foundation

struct GitHubRegistrationLink {
    let hub: URL
    let owner: String

    init?(url: URL) {
        guard let link = URLComponents(url: url, resolvingAgainstBaseURL: false),
              link.scheme == "lumio-capture", link.host == "register-github-app",
              link.user == nil, link.password == nil, link.port == nil, link.fragment == nil, link.path.isEmpty,
              let items = link.queryItems, items.count == 2,
              let origin = items.first(where: { $0.name == "hub" })?.value,
              let parsed = URLComponents(string: origin), parsed.scheme == "https", parsed.host != nil,
              parsed.user == nil, parsed.password == nil, parsed.query == nil, parsed.fragment == nil,
              parsed.path.isEmpty || parsed.path == "/", let hub = try? Hub.origin(from: origin),
              let owner = items.first(where: { $0.name == "owner" })?.value,
              owner.range(of: #"^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$"#, options: .regularExpression) != nil
        else { return nil }
        self.hub = hub
        self.owner = owner
    }
}
