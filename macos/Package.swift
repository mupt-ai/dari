// swift-tools-version:5.9
import PackageDescription

// Dari for Mac: a menu bar app that keeps this Mac serving Dari Link with the
// bundled `dari` CLI. Built with `swift build`; build.sh assembles Dari.app.
let package = Package(
    name: "Dari",
    platforms: [.macOS(.v13)],
    dependencies: [
        // Updates the app in place from the release feed (Info.plist SUFeedURL).
        .package(url: "https://github.com/sparkle-project/Sparkle", exact: "2.6.4"),
    ],
    targets: [
        .target(name: "DariCore", path: "Sources/DariCore"),
        .executableTarget(
            name: "Dari",
            dependencies: ["DariCore", .product(name: "Sparkle", package: "Sparkle")],
            path: "Sources/Dari",
            // Sparkle.framework sits in the app's Contents/Frameworks (build.sh).
            linkerSettings: [.unsafeFlags(["-Xlinker", "-rpath", "-Xlinker", "@executable_path/../Frameworks"])]
        ),
        .testTarget(name: "DariCoreTests", dependencies: ["DariCore"], path: "Tests/DariCoreTests"),
    ]
)
