import AppKit
import Sparkle

/// Keeps Dari up to date with Sparkle: it checks the release feed
/// (Info.plist `SUFeedURL`) in the background, downloads a newer signed build,
/// and installs it. Dari has no windows of work to lose, so an update is
/// installed and the app started again at once, where Sparkle would otherwise
/// wait for a quit that a menu bar app never gets. The bundled `dari` and the
/// gateway it runs come with the app.
@MainActor
final class Updates: NSObject, SPUUpdaterDelegate {
    private var controller: SPUStandardUpdaterController?

    /// Whether this copy can be updated: a release build, installed in
    /// Applications, not run from a read-only translocated copy.
    static var supported: Bool {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
        let release = version.range(of: #"^\d+\.\d+\.\d+$"#, options: .regularExpression) != nil
        return release && Bundle.main.object(forInfoDictionaryKey: "SUFeedURL") != nil
            && Install.isInApplications && !Install.isTranslocated
    }

    func start() {
        guard Self.supported, controller == nil else { return }
        controller = SPUStandardUpdaterController(startingUpdater: true, updaterDelegate: self, userDriverDelegate: nil)
    }

    var canCheck: Bool { controller?.updater.canCheckForUpdates ?? false }

    // Launch Services can deliver the URL before Sparkle starts, or while
    // another check is finishing. Coalesce requests until it can accept one.
    private var pendingCLIUpdate = false

    func followCLI() {
        pendingCLIUpdate = true
        checkIfPending()
    }

    func checkIfPending() {
        guard pendingCLIUpdate, canCheck else { return }
        pendingCLIUpdate = false
        controller?.updater.checkForUpdatesInBackground()
    }

    /// The menu's Check For Updates…: says so when there is none.
    func check() {
        NSApp.activate(ignoringOtherApps: true)
        controller?.checkForUpdates(nil)
    }

    // A downloaded update installs now, not at the next quit.
    nonisolated func updater(
        _: SPUUpdater,
        willInstallUpdateOnQuit _: SUAppcastItem,
        immediateInstallationBlock immediateInstallHandler: @escaping () -> Void
    ) -> Bool {
        // After this call returns, as Sparkle asks; it calls its delegate on the main thread.
        let install = Unchecked(immediateInstallHandler)
        DispatchQueue.main.async { install.value() }
        return true
    }
}

private struct Unchecked<Value>: @unchecked Sendable {
    let value: Value
    init(_ value: Value) { self.value = value }
}
