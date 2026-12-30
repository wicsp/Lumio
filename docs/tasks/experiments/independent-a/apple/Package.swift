// swift-tools-version:5.9
import PackageDescription

let package = Package(
  name: "AppleProbe", platforms: [.macOS(.v14)],
  dependencies: [
    .package(url: "https://github.com/swiftlang/swift-markdown.git", exact: "0.9.0"),
    .package(url: "https://github.com/mgriebling/SwiftMath.git", exact: "1.8.1"),
  ],
  targets: [
    .executableTarget(
      name: "AppleProbe",
      dependencies: [
        .product(name: "Markdown", package: "swift-markdown"),
        .product(name: "SwiftMath", package: "SwiftMath"),
      ], path: "Sources")
  ])
