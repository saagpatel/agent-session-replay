// swift-tools-version: 6.0
import PackageDescription

// Parsing and drawing live in plain package targets so they can be tested
// without Finder. The Xcode project (see scripts/make_xcodeproj.py) compiles
// the same source files into the Quick Look extension.
let package = Package(
    name: "SessionStrip",
    platforms: [.macOS(.v14)],
    products: [
        .library(name: "SessionStripCore", targets: ["SessionStripCore"]),
        .executable(name: "session-strip", targets: ["session-strip"]),
    ],
    targets: [
        .target(name: "SessionStripCore"),
        .target(name: "SessionStripUI", dependencies: ["SessionStripCore"]),
        .executableTarget(name: "session-strip", dependencies: ["SessionStripCore"]),
        .testTarget(name: "SessionStripCoreTests", dependencies: ["SessionStripCore"]),
        .testTarget(name: "SessionStripUITests", dependencies: ["SessionStripUI", "SessionStripCore"]),
    ],
    swiftLanguageModes: [.v5]
)
