import AppKit
import DariCore
import ServiceManagement

/// The menu bar item: whether this Mac is serving Dari Link, who it serves,
/// the plans on it, and the few controls a non-developer needs.
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let menu = NSMenu()
    private let pairWindow = PairWindowController()
    private var status: LinkStatus?
    private var lastError: String?
    private var busy = false
    private var timer: Timer?

    func applicationWillFinishLaunching(_: Notification) {
        NSAppleEventManager.shared().setEventHandler(
            self, andSelector: #selector(handleURL(_:reply:)),
            forEventClass: AEEventClass(kInternetEventClass), andEventID: AEEventID(kAEGetURL)
        )
    }

    func applicationDidFinishLaunching(_: Notification) {
        if !moveToApplications() { start() }
    }

    private func start() {
        if let button = statusItem.button {
            // The Dari mark, drawn in the menu bar's own color.
            let mark = Bundle.main.image(forResource: "MenuBarIcon")
                ?? NSImage(systemSymbolName: "link.circle", accessibilityDescription: "Dari")
            mark?.size = NSSize(width: 24, height: 13)
            mark?.isTemplate = true
            mark?.accessibilityDescription = "Dari"
            button.image = mark
            button.imageScaling = .scaleProportionallyDown
        }
        menu.delegate = self
        menu.autoenablesItems = false
        statusItem.menu = menu
        pairWindow.onPaired = { [weak self] in
            // A paired Mac should be serving after a restart without a thought.
            if SMAppService.mainApp.status != .enabled { try? SMAppService.mainApp.register() }
            self?.refresh()
        }
        rebuildMenu()
        Task { @MainActor in
            await load()
            await keepGatewayHere()
            showSomething()
        }
        timer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.refresh() }
        }
    }

    /// Run from a download, Dari offers to move itself to Applications, so it
    /// opens at login and stays where people look for it. True when this copy
    /// is quitting for the one there.
    private func moveToApplications() -> Bool {
        // Already moved, but still flagged from the download, so macOS runs it
        // from a read-only copy: clear the flag and start it in place.
        if Install.isInApplications {
            guard Install.isTranslocated else { return false }
            do {
                try Install.removeQuarantine(Install.original)
            } catch {
                show(error)
                return false
            }
            relaunch(Install.original, removing: nil)
            return true
        }
        let alert = NSAlert()
        alert.messageText = "Move Dari To Applications?"
        alert.informativeText = "Dari keeps running in the menu bar and opens when you log in."
        alert.addButton(withTitle: "Move To Applications")
        alert.addButton(withTitle: "Not Now")
        NSApp.activate(ignoringOtherApps: true)
        guard alert.runModal() == .alertFirstButtonReturn else { return false }
        do {
            try Install.copyToApplications()
        } catch {
            show(error)
            return false
        }
        relaunch(Install.destination, removing: Install.original)
        return true
    }

    /// Starts `app`, then quits this copy and moves `old` to the Trash. If it
    /// cannot start, this copy says why and carries on.
    private func relaunch(_ app: URL, removing old: URL?) {
        Install.launch(app) { error in
            if let error {
                self.show(error)
                self.start()
                return
            }
            if let old { try? FileManager.default.trashItem(at: old, resultingItemURL: nil) }
            NSApp.terminate(nil)
        }
    }

    @objc private func handleURL(_ event: NSAppleEventDescriptor, reply _: NSAppleEventDescriptor) {
        guard let text = event.paramDescriptor(forKeyword: AEKeyword(keyDirectObject))?.stringValue,
              let url = URL(string: text), let link = PairLink(url) else { return }
        pairWindow.present(link: link)
    }

    /// Opening the app again, from Finder or Launchpad, shows it again.
    func applicationShouldHandleReopen(_: NSApplication, hasVisibleWindows _: Bool) -> Bool {
        showSomething()
        return false
    }

    /// The app lives in the menu bar, where a crowded bar or the notch can hide
    /// it, so opening it always shows something: the pairing window while this
    /// Mac serves Link neither paired nor signed in, else the menu (which also
    /// says why, when the status could not be read).
    private func showSomething() {
        if let status, !status.isSetUp {
            pairWindow.present()
        } else {
            statusItem.button?.performClick(nil)
        }
    }

    /// A paired Mac's gateway starts at login from the `dari` this app ships.
    /// One set up by another copy of the app (an old download, a translocated
    /// run) points somewhere else, so it is pointed here again.
    private func keepGatewayHere() async {
        // Only an installed copy: a translocated or downloaded one is temporary.
        guard Install.isInApplications, !Install.isTranslocated,
              status?.paired == true, let cli = Bundle.main.url(forResource: "dari", withExtension: nil) else { return }
        let plist = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/LaunchAgents/dev.dari.gateway.plist")
        let arguments = (NSDictionary(contentsOf: plist)?["ProgramArguments"] as? [String]) ?? []
        guard arguments.first != cli.path else { return }
        _ = try? await DariCLI.run(["link", "keep"])
        await load()
    }

    func menuWillOpen(_: NSMenu) { refresh() }

    private func refresh() {
        Task { @MainActor in await load() }
    }

    private func load() async {
        do {
            status = try await DariCLI.status()
            lastError = nil
        } catch {
            lastError = error.localizedDescription
        }
        rebuildMenu()
    }

    // MARK: Menu

    private func rebuildMenu() {
        menu.removeAllItems()
        let state = status?.state ?? .off
        statusItem.button?.appearsDisabled = state != .online

        guard let status else {
            menu.addItem(info(lastError ?? "Starting…"))
            menu.addItem(.separator())
            menu.addItem(item("Quit Dari", #selector(quit), key: "q"))
            return
        }

        if !status.isSetUp {
            menu.addItem(headline("Not Set Up", color: .tertiaryLabelColor))
            menu.addItem(.separator())
            menu.addItem(item("Set Up This Mac…", #selector(showPair)))
        } else {
            menu.addItem(headline(Self.title(for: state), color: Self.color(for: state)))
            if let email = status.userEmail {
                menu.addItem(info("Signed In As \(email)"))
            }
            menu.addItem(.separator())
            menu.addItem(sectionHeader("Plans On This Mac"))
            if status.plans.isEmpty {
                menu.addItem(info("No Plans Yet"))
            }
            for plan in status.plans {
                let row = info(plan.title)
                row.indentationLevel = 1
                menu.addItem(row)
            }
            menu.addItem(item("Add Plan…", #selector(addPlan)))
        }
        if status.paired {
            menu.addItem(.separator())
            let signOut = item("Sign Out", #selector(unpair))
            signOut.isEnabled = !busy
            menu.addItem(signOut)
        }
        menu.addItem(.separator())
        menu.addItem(item("Quit Dari", #selector(quit), key: "q"))
    }

    private func item(_ title: String, _ action: Selector, key: String = "") -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
        item.target = self
        return item
    }

    private func info(_ title: String) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        item.isEnabled = false
        return item
    }

    private func sectionHeader(_ title: String) -> NSMenuItem {
        if #available(macOS 14, *) { return NSMenuItem.sectionHeader(title: title) }
        return info(title)
    }

    /// The first row: a colored dot and the state, like a Wi-Fi network row.
    private func headline(_ title: String, color: NSColor) -> NSMenuItem {
        // Enabled, with no action: read at full strength, not dimmed like a detail.
        let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        let dot = NSImage(size: NSSize(width: 10, height: 10), flipped: false) { rect in
            color.setFill()
            NSBezierPath(ovalIn: rect.insetBy(dx: 1, dy: 1)).fill()
            return true
        }
        item.image = dot
        item.attributedTitle = NSAttributedString(string: title, attributes: [
            .font: NSFont.menuFont(ofSize: 0).bold,
            .foregroundColor: NSColor.labelColor,
        ])
        return item
    }

    static func title(for state: LinkStatus.State) -> String {
        switch state {
        case .online: return "Online"
        case .connecting: return "Connecting…"
        case .paused: return "Paused"
        case .off: return "Offline"
        }
    }

    static func color(for state: LinkStatus.State) -> NSColor {
        switch state {
        case .online: return Theme.mint
        case .connecting: return .systemYellow
        case .paused, .off: return .tertiaryLabelColor
        }
    }

    // MARK: Actions

    @objc private func showPair() { pairWindow.present() }

    @objc private func addPlan() {
        guard let url = status.flatMap({ URL(string: $0.addPlanUrl) }) else { return }
        NSWorkspace.shared.open(url)
    }

    @objc private func unpair() {
        let alert = NSAlert()
        alert.messageText = "Sign Out Of Dari?"
        alert.informativeText = "Apps you connected stop using the plans on this Mac."
        alert.addButton(withTitle: "Sign Out")
        alert.addButton(withTitle: "Cancel")
        alert.buttons.first?.hasDestructiveAction = true
        NSApp.activate(ignoringOtherApps: true)
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        perform(["link", "unpair"])
    }

    @objc private func quit() { NSApp.terminate(nil) }

    private func perform(_ args: [String]) {
        busy = true
        rebuildMenu()
        Task { @MainActor in
            defer { busy = false }
            do {
                _ = try await DariCLI.run(args)
            } catch {
                show(error)
            }
            await load()
        }
    }

    private func show(_ error: Error) {
        let alert = NSAlert()
        alert.messageText = "Something Went Wrong"
        alert.informativeText = error.localizedDescription
        NSApp.activate(ignoringOtherApps: true)
        alert.runModal()
    }
}

private extension NSFont {
    var bold: NSFont { NSFontManager.shared.convert(self, toHaveTrait: .boldFontMask) }
}

MainActor.assumeIsolated {
    let app = NSApplication.shared
    let delegate = AppDelegate()
    app.delegate = delegate
    app.setActivationPolicy(.accessory)
    app.run()
}
