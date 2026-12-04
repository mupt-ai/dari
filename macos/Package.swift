// swift-tools-version:5.9
import PackageDescription

// Dari for Mac: a menu bar app that keeps this Mac serving Dari Link with the
// bundled `dari` CLI. Built with `swift build`; build.sh assembles Dari.app.
let package = Package(
    name: "Dari",
    platforms: [.macOS(.v13)],
    targets: [
        .target(name: "DariCore", path: "Sources/DariCore"),
        .executableTarget(name: "Dari", dependencies: ["DariCore"], path: "Sources/Dari"),
        .testTarget(name: "DariCoreTests", dependencies: ["DariCore"], path: "Tests/DariCoreTests"),
    ]
)
