import AppKit

/// Where Dari runs from, and getting it into /Applications.
///
/// A downloaded app keeps the quarantine flag, and macOS runs a quarantined
/// app it has not seen moved from a random read-only copy (App Translocation).
/// So `Bundle.main.bundleURL` is not where the app is: the original path comes
/// from the translocation API, and a copy put in /Applications has the flag
/// removed, or it too would run translocated and ask to move again.
enum Install {
    static let applications = URL(fileURLWithPath: "/Applications", isDirectory: true)
    static let destination = applications.appendingPathComponent("Dari.app", isDirectory: true)

    /// Where this app really is, translocated or not.
    static var original: URL {
        let running = Bundle.main.bundleURL
        return Translocation.originalURL(of: running) ?? running
    }

    static var isTranslocated: Bool { Translocation.isTranslocated(Bundle.main.bundleURL) }

    /// Whether this app is installed: in /Applications or ~/Applications.
    static var isInApplications: Bool {
        let path = original.standardizedFileURL.path
        let home = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications").path
        return path.hasPrefix(applications.path + "/") || path.hasPrefix(home + "/")
    }

    /// Copies this app to /Applications/Dari.app, replacing one there only once
    /// the copy is whole, without the quarantine flag.
    static func copyToApplications() throws {
        let staged = applications.appendingPathComponent(".Dari-\(UUID().uuidString).app")
        do {
            try FileManager.default.copyItem(at: original, to: staged)
            try removeQuarantine(staged)
            quitOthers(at: destination)
            if FileManager.default.fileExists(atPath: destination.path) {
                _ = try FileManager.default.replaceItemAt(destination, withItemAt: staged)
            } else {
                try FileManager.default.moveItem(at: staged, to: destination)
            }
        } catch {
            try? FileManager.default.removeItem(at: staged)
            throw error
        }
    }

    struct QuarantineError: LocalizedError {
        var errorDescription: String? { "Dari could not be opened from Applications. Move it there yourself and open it again." }
    }

    /// Clears the quarantine flag from an app the user already moved, so the
    /// next launch runs it in place. Throws when the flag is still there.
    static func removeQuarantine(_ app: URL) throws {
        let xattr = Process()
        xattr.executableURL = URL(fileURLWithPath: "/usr/bin/xattr")
        xattr.arguments = ["-dr", "com.apple.quarantine", app.path]
        try xattr.run()
        xattr.waitUntilExit()
        guard xattr.terminationStatus == 0, !hasQuarantine(app) else { throw QuarantineError() }
    }

    private static func hasQuarantine(_ app: URL) -> Bool {
        getxattr(app.path, "com.apple.quarantine", nil, 0, 0, 0) >= 0
    }

    /// Quits the Dari running from `app`, which is about to be replaced: asked
    /// first, forced if it has not gone in three seconds, and waited for. Dari
    /// copies running from anywhere else are left alone.
    private static func quitOthers(at app: URL) {
        let mine = ProcessInfo.processInfo.processIdentifier
        let target = app.standardizedFileURL
        let running = NSRunningApplication.runningApplications(withBundleIdentifier: Bundle.main.bundleIdentifier ?? "dev.dari.app")
            .filter { $0.processIdentifier != mine }
            .filter { other in other.bundleURL.map { (Translocation.originalURL(of: $0) ?? $0).standardizedFileURL } == target }
        running.forEach { $0.terminate() }
        let deadline = Date().addingTimeInterval(3)
        while running.contains(where: { !$0.isTerminated }), Date() < deadline {
            RunLoop.current.run(until: Date().addingTimeInterval(0.1))
        }
        let stubborn = running.filter { !$0.isTerminated }
        stubborn.forEach { $0.forceTerminate() }
        let forced = Date().addingTimeInterval(2)
        while stubborn.contains(where: { !$0.isTerminated }), Date() < forced {
            RunLoop.current.run(until: Date().addingTimeInterval(0.1))
        }
    }

    /// Opens `app` as a new instance; the error when it cannot start.
    static func launch(_ app: URL, done: @escaping (Error?) -> Void) {
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.createsNewApplicationInstance = true
        NSWorkspace.shared.openApplication(at: app, configuration: configuration) { _, error in
            DispatchQueue.main.async { done(error) }
        }
    }
}

/// The Security framework's App Translocation calls, looked up at run time:
/// they are public C functions with no Swift declaration.
private enum Translocation {
    private typealias IsTranslocated = @convention(c) (CFURL, UnsafeMutablePointer<Bool>, UnsafeMutablePointer<Unmanaged<CFError>?>?) -> Bool
    private typealias OriginalPath = @convention(c) (CFURL, UnsafeMutablePointer<Unmanaged<CFError>?>?) -> Unmanaged<CFURL>?

    private static let security = dlopen("/System/Library/Frameworks/Security.framework/Security", RTLD_LAZY)

    static func isTranslocated(_ url: URL) -> Bool {
        guard let symbol = dlsym(security, "SecTranslocateIsTranslocatedURL") else { return false }
        var translocated = false
        let call = unsafeBitCast(symbol, to: IsTranslocated.self)
        return call(url as CFURL, &translocated, nil) && translocated
    }

    static func originalURL(of url: URL) -> URL? {
        guard isTranslocated(url), let symbol = dlsym(security, "SecTranslocateCreateOriginalPathForURL") else { return nil }
        let call = unsafeBitCast(symbol, to: OriginalPath.self)
        return call(url as CFURL, nil)?.takeRetainedValue() as URL?
    }
}
