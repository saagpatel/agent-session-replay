// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "SessionStrip",
    platforms: [.macOS(.v14)],
    products: [.library(name: "SessionStripCore", targets: ["SessionStripCore"])],
    targets: [
        .target(name: "SessionStripCore"),
        .testTarget(name: "SessionStripCoreTests", dependencies: ["SessionStripCore"]),
    ],
    swiftLanguageModes: [.v5]
)
