// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "LumioCapture",
    platforms: [.macOS(.v14)],
    products: [.executable(name: "LumioCapture", targets: ["LumioCapture"])],
    dependencies: [.package(url: "https://github.com/swiftlang/swift-markdown.git", exact: "0.9.0")],
    targets: [
        .target(name: "LumioCaptureCore"),
        .executableTarget(name: "LumioCapture", dependencies: ["LumioCaptureCore", .product(name: "Markdown", package: "swift-markdown")]),
        .testTarget(name: "LumioCaptureCoreTests", dependencies: ["LumioCaptureCore"]),
        .testTarget(name: "LumioCaptureTests", dependencies: ["LumioCapture"]),
    ]
)
