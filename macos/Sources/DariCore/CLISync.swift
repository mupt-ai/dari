import Foundation

/// Keeps a `dari` installed on this Mac outside the app (install.sh puts one
/// in ~/.local/bin or /usr/local/bin) on the app's version. Each installs its
/// own version of the gateway, so two versions swap it back and forth and
/// every swap restarts it.
public enum CLISync {
    /// Replaces each `dari` at `paths` older than the app's own copy,
    /// `bundled` at `version`, with that copy; returns the paths replaced.
    /// Links (a package manager's) and files the user cannot write are left
    /// alone, as is everything when `version` is not a release.
    @discardableResult
    public static func update(bundled: URL, version: String, paths: [String]) -> (updated: [String], appBehind: Bool) {
        guard release(version) != nil else { return ([], false) }
        var appBehind = false
        let files = FileManager.default
        let updated = paths.filter { path in
            guard let attributes = try? files.attributesOfItem(atPath: path),
                  attributes[.type] as? FileAttributeType == .typeRegular,
                  let installed = installedVersion(path) else { return false }
            if isOlder(version, than: installed) { appBehind = true }
            guard isOlder(installed, than: version), files.isWritableFile(atPath: path),
                  files.isWritableFile(atPath: (path as NSString).deletingLastPathComponent) else { return false }
            return replace(path, with: bundled, version: version, expected: installed)
        }
        return (updated, appBehind)
    }

    /// Whether release version `a` is older than `b`; false when either is not a release.
    public static func isOlder(_ a: String, than b: String) -> Bool {
        guard let a = release(a), let b = release(b) else { return false }
        return a.lexicographicallyPrecedes(b)
    }

    /// The version in `dari --version`'s output ("dari 1.0.420").
    public static func version(fromOutput output: String) -> String? {
        let words = output.split(whereSeparator: \.isWhitespace)
        guard words.count == 2, words[0] == "dari" else { return nil }
        return String(words[1])
    }

    private static func release(_ version: String) -> [Int]? {
        let parts = (version.hasPrefix("v") ? String(version.dropFirst()) : version).split(separator: ".")
        let numbers = parts.compactMap { Int($0) }
        return parts.count == 3 && numbers.count == 3 ? numbers : nil
    }

    private static func installedVersion(_ path: String) -> String? {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: path)
        process.arguments = ["--version"]
        process.environment = ["DARI_NO_UPDATE_CHECK": "1"]
        let output = Pipe()
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        process.standardInput = FileHandle.nullDevice
        guard (try? process.run()) != nil else { return nil }
        let data = output.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else { return nil }
        return version(fromOutput: String(decoding: data, as: UTF8.self))
    }

    // A copy beside it, renamed over it only once it runs, so the dari on
    // PATH is never half a file or one Gatekeeper refuses. The copy carries
    // no quarantine flag, which an app downloaded from the web may still have.
    private static func replace(_ path: String, with bundled: URL, version: String, expected: String) -> Bool {
        let staged = (path as NSString).deletingLastPathComponent + "/.dari-\(UUID().uuidString)"
        do {
            try FileManager.default.copyItem(at: bundled, to: URL(fileURLWithPath: staged))
            try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: staged)
            removexattr(staged, "com.apple.quarantine", 0)
            guard installedVersion(staged) == version, installedVersion(path) == expected, rename(staged, path) == 0 else {
                throw CocoaError(.fileWriteUnknown)
            }
            return true
        } catch {
            try? FileManager.default.removeItem(atPath: staged)
            return false
        }
    }
}
