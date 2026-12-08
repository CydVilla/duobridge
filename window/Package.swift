// swift-tools-version: 6.0
// The request window: a small Mac window that comes forward when DuoBridge asks a person for a
// physical step (docs/request-window.md). No third-party packages.
import PackageDescription

let package = Package(
    name: "DuoBridgeRequests",
    platforms: [.macOS(.v14)],
    products: [
        .executable(name: "DuoBridgeRequests", targets: ["DuoBridgeRequests"]),
    ],
    targets: [
        // The pure parts: the feed's lines, the requests' states, the step's picture and its clock.
        .target(name: "RequestWindowCore"),
        .executableTarget(name: "DuoBridgeRequests", dependencies: ["RequestWindowCore"]),
        .testTarget(name: "RequestWindowCoreTests", dependencies: ["RequestWindowCore"]),
    ]
)
