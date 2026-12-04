import AppKit
import DariCore
import ServiceManagement

/// The menu bar item: whether this Mac is serving Dari Link, who it serves,
/// the plans on it, and the few controls a non-developer needs.
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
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
        if let button = statusItem.button {
            button.image = NSImage(systemSymbolName: "link.circle", accessibilityDescription: "Dari")
            button.image?.isTemplate = true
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
            showSomething()
        }
        timer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.refresh() }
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
            menu.addItem(headline("Not Paired", color: .tertiaryLabelColor))
            menu.addItem(.separator())
            menu.addItem(item("Pair This Mac…", #selector(showPair)))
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
            menu.addItem(.separator())
            let pause = item(status.paused ? "Resume Serving" : "Pause Serving", #selector(togglePause))
            pause.isEnabled = !busy
            menu.addItem(pause)
        }

        let login = item("Open At Login", #selector(toggleLogin))
        login.state = SMAppService.mainApp.status == .enabled ? .on : .off
        menu.addItem(login)
        if status.paired {
            let unpair = item("Unpair This Mac…", #selector(unpair))
            unpair.isEnabled = !busy
            menu.addItem(unpair)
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
        let item = info(title)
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
        case .online: return .systemGreen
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

    @objc private func togglePause() {
        guard let status else { return }
        perform(["link", status.paused ? "resume" : "pause"])
    }

    @objc private func unpair() {
        let alert = NSAlert()
        alert.messageText = "Unpair This Mac?"
        alert.informativeText = "Apps you approved in Dari Link stop using the plans on this Mac."
        alert.addButton(withTitle: "Unpair")
        alert.addButton(withTitle: "Cancel")
        alert.buttons.first?.hasDestructiveAction = true
        NSApp.activate(ignoringOtherApps: true)
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        perform(["link", "unpair"])
    }

    @objc private func toggleLogin() {
        do {
            if SMAppService.mainApp.status == .enabled {
                try SMAppService.mainApp.unregister()
            } else {
                try SMAppService.mainApp.register()
            }
        } catch {
            show(error)
        }
        rebuildMenu()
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
