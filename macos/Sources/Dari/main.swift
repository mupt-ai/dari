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
    private let manageWindow = ManageWindowController()
    private let updates = Updates()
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
        pairWindow.onManage = { [weak self] in self?.manageWindow.present() }
        manageWindow.onChange = { [weak self] in self?.refresh() }
        manageWindow.onSignIn = { [weak self] in self?.pairWindow.present() }
        manageWindow.onSignOut = { [weak self] in self?.unpair() }
        rebuildMenu()
        updates.start()
        Task { @MainActor in
            await load()
            showSomething()
            if !(await syncInstalledCLI()) { await keepGatewayHere() }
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
              let url = URL(string: text) else { return }
        if text == "dari://sync-update" {
            // An external URL can only request a check of our signed feed.
            updates.followCLI()
        } else if let setup = LinkSetup(rawValue: text) {
            manageWindow.present(setup: setup)
        } else if let link = PairLink(url) {
            pairWindow.present(link: link)
        }
    }

    /// Opening the app again, from Finder or Launchpad, shows it: the setup
    /// window, or the Dari window.
    func applicationShouldHandleReopen(_: NSApplication, hasVisibleWindows _: Bool) -> Bool {
        showSomething(opened: true)
        return false
    }

    /// The app lives in the menu bar, where a crowded bar or the notch can hide
    /// it. Opened by the user, it shows the Dari window, which has the plans
    /// and Sign In whether or not this Mac is signed in. Started at login or
    /// after an update it stays quiet, except on a Mac with nothing set up,
    /// which gets the setup window.
    private func showSomething(opened: Bool = false) {
        if opened {
            manageWindow.present()
        } else if let status, !status.isSetUp, manageWindow.window?.isVisible != true {
            pairWindow.present()
        }
    }

    /// A paired Mac's gateway starts at login from the `dari` this app ships.
    /// One set up by another copy of the app (an old download, a translocated
    /// run) points somewhere else, so it is pointed here again.
    private static let keptVersionKey = "GatewayKeptByVersion"

    private func keepGatewayHere() async {
        // Only an installed copy: a translocated or downloaded one is temporary.
        guard Install.isInApplications, !Install.isTranslocated,
              let status, status.isSetUp, let cli = Bundle.main.url(forResource: "dari", withExtension: nil) else { return }
        let plist = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/LaunchAgents/dev.dari.gateway.plist")
        let arguments = (NSDictionary(contentsOf: plist)?["ProgramArguments"] as? [String]) ?? []
        // Signed in with the dari CLI, not paired here: unless the CLI keeps
        // the gateway running itself, it is started now, which also brings one
        // left by an older Dari up to this version and the account as it is.
        guard status.paired else {
            guard arguments.isEmpty else { return }
            _ = try? await DariCLI.run(["gateway", "start"])
            return await load()
        }
        // Or by this copy before an update: the gateway's keeper still runs the
        // old `dari`, and starting it again brings the gateway up to this version.
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
        let kept = UserDefaults.standard.string(forKey: Self.keptVersionKey)
        guard arguments.first != cli.path || kept != version else { return }
        guard (try? await DariCLI.run(["link", "keep"])) != nil else { return }
        UserDefaults.standard.set(version, forKey: Self.keptVersionKey)
        await load()
    }

    /// Brings a `dari` installed outside the app up to the app's version, so
    /// the two never install their own gateways over each other's. Only an
    /// installed release copy: a translocated or downloaded one is temporary.
    @discardableResult
    private func syncInstalledCLI() async -> Bool {
        guard Updates.supported, let cli = Bundle.main.url(forResource: "dari", withExtension: nil) else { return false }
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
        let result = await Task.detached(priority: .utility) {
            CLISync.update(bundled: cli, version: version, paths: DariCLI.installedPaths)
        }.value
        if result.appBehind { updates.followCLI() }
        return result.appBehind
    }

    func menuWillOpen(_: NSMenu) { refresh() }

    private func refresh() {
        updates.checkIfPending()
        Task { @MainActor in await load() }
    }

    private func load() async {
        do {
            status = try await DariCLI.status()
            lastError = nil
        } catch {
            lastError = error.localizedDescription
        }
        manageWindow.update(status)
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

        // The cloud half: whether this Mac is signed in to Dari, and reachable.
        if !status.needsSignIn {
            menu.addItem(headline(Self.title(for: state), color: Self.color(for: state)))
            if let email = status.userEmail {
                menu.addItem(info("Signed In As \(email)"))
            }
        } else {
            menu.addItem(headline("Not Signed In", color: .tertiaryLabelColor))
            menu.addItem(item("Sign In To Dari…", #selector(showPair)))
        }
        // The local half: the plans on this Mac.
        menu.addItem(.separator())
        let groups = status.planGroups
        if groups.isEmpty { menu.addItem(info("No Plans Yet")) }
        for (group, plans) in groups {
            menu.addItem(sectionHeader(group.rawValue))
            for plan in plans {
                let row = info(plan.title)
                row.image = PlanLogo.image(plan.provider, size: 16)
                menu.addItem(row)
            }
        }
        menu.addItem(item("Manage…", #selector(manage)))
        menu.addItem(.separator())
        if Updates.supported {
            let check = item("Check For Updates…", #selector(checkForUpdates))
            check.isEnabled = updates.canCheck
            menu.addItem(check)
        }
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

    @objc private func manage() { manageWindow.present() }

    private func unpair() {
        let alert = NSAlert()
        alert.messageText = "Sign Out Of Dari?"
        alert.informativeText = "Apps you connected stop reaching this Mac. Its plans stay on it."
        alert.addButton(withTitle: "Sign Out")
        alert.addButton(withTitle: "Cancel")
        alert.buttons.first?.hasDestructiveAction = true
        NSApp.activate(ignoringOtherApps: true)
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        perform(["link", "unpair"])
    }

    @objc private func checkForUpdates() { updates.check() }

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

/// Never shown, since a menu bar app has no main menu of its own, but AppKit
/// finds the editing shortcuts here: without it ⌘V does nothing in a text field.
@MainActor
private func editMenu() -> NSMenu {
    let edit = NSMenu(title: "Edit")
    edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
    edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
    edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
    edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
    edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
    edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
    let main = NSMenu()
    main.addItem(withTitle: "Edit", action: nil, keyEquivalent: "").submenu = edit
    return main
}

MainActor.assumeIsolated {
    let app = NSApplication.shared
    let delegate = AppDelegate()
    app.delegate = delegate
    app.setActivationPolicy(.accessory)
    app.mainMenu = editMenu()
    app.run()
}
