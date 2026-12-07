import AppKit
import DariCore

/// The setup window. One button signs in to Dari in the browser, which hands
/// this Mac a pairing code with the state the app sent, and the app pairs by
/// itself. The Dari Link popup's Open Dari works too: a dari://pair link
/// without the app's state shows its code, and the user confirms with one
/// click, so no web page can pair this Mac on its own.
final class PairWindowController: NSWindowController, NSTextFieldDelegate {
    private enum Step { case start, code, waiting, working, done }

    private let icon = NSImageView()
    private let title = NSTextField(labelWithString: "")
    private let helper = NSTextField(wrappingLabelWithString: "")
    private let code = CodeField(placeholder: "K7Q-4XP", size: 22)
    private var codeField: NSTextField { code.field }
    private let message = NSTextField(wrappingLabelWithString: "")
    private let primary = PrimaryButton()
    private let secondary = LinkButton()
    private let spinner = NSProgressIndicator()
    private var step = Step.start
    private var baseURL: String?
    // The state "Sign In" sent; a dari://pair link carrying it pairs at once.
    private var pendingState: String?
    /// Called once `dari link pair` has paired this Mac.
    var onPaired: (() -> Void)?
    /// "Connect A Plan" on the last step: the Dari window, where plans are.
    var onManage: (() -> Void)?

    // Where Dari Link is: `DARI_LINK_URL` for a dev or local Dari, else Dari's own.
    private static let defaultBase = ProcessInfo.processInfo.environment["DARI_LINK_URL"] ?? "https://routing.dari.dev"

    init() {
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 400, height: 340),
            styleMask: [.titled, .closable, .fullSizeContentView],
            backing: .buffered, defer: false
        )
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.isMovableByWindowBackground = true
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: .darkAqua)
        window.backgroundColor = Theme.card
        super.init(window: window)
        build()
        show(.start)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    private func build() {
        guard let content = window?.contentView else { return }
        icon.symbolConfiguration = .init(pointSize: 36, weight: .light)
        icon.imageScaling = .scaleProportionallyUpOrDown
        icon.translatesAutoresizingMaskIntoConstraints = false
        icon.widthAnchor.constraint(equalToConstant: 64).isActive = true
        icon.heightAnchor.constraint(equalToConstant: 64).isActive = true

        title.font = .systemFont(ofSize: 20, weight: .medium)
        title.textColor = Theme.ink
        title.alignment = .center

        helper.alignment = .center
        helper.textColor = Theme.muted
        helper.font = .systemFont(ofSize: 13)

        codeField.delegate = self

        message.alignment = .center
        message.font = .systemFont(ofSize: 12)
        message.textColor = Theme.error

        primary.target = self
        primary.keyEquivalent = "\r"

        secondary.target = self

        spinner.style = .spinning
        spinner.controlSize = .small
        spinner.isDisplayedWhenStopped = false

        let stack = NSStackView(views: [icon, title, helper, code, message, spinner, primary, secondary])
        stack.orientation = .vertical
        stack.alignment = .centerX
        stack.spacing = 10
        stack.setCustomSpacing(14, after: icon)
        stack.setCustomSpacing(6, after: title)
        stack.setCustomSpacing(22, after: helper)
        stack.setCustomSpacing(14, after: code)
        stack.setCustomSpacing(8, after: primary)
        stack.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 36),
            stack.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -36),
            // The window fits what the step shows, an error included.
            stack.topAnchor.constraint(equalTo: content.topAnchor, constant: 44),
            stack.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -28),
            content.widthAnchor.constraint(equalToConstant: 400),
            code.widthAnchor.constraint(equalTo: stack.widthAnchor),
            helper.widthAnchor.constraint(equalTo: stack.widthAnchor),
            message.widthAnchor.constraint(equalTo: stack.widthAnchor),
            primary.widthAnchor.constraint(equalTo: stack.widthAnchor),
        ])
    }

    private func show(_ next: Step, email: String? = nil, plans: [String] = []) {
        step = next
        switch next {
        case .start:
            title.stringValue = "Set Up Dari"
            helper.stringValue = "Sign in, and the apps you connect to Dari can use the AI plans on this Mac."
            primary.title = "Sign In With Dari"
            primary.action = #selector(signIn)
            // Plans connect on this Mac with or without a Dari account.
            secondary.title = "Manage Plans"
            secondary.action = #selector(addPlan)
        case .code:
            title.stringValue = "Pair This Mac"
            helper.stringValue = "Pair if this is the code Dari Link shows."
            primary.title = "Pair"
            primary.action = #selector(pairTyped)
            secondary.title = "Sign In Instead"
            secondary.action = #selector(startOver)
        case .waiting:
            title.stringValue = "Finish In Your Browser"
            helper.stringValue = "Sign in to Dari there. This window continues by itself."
            primary.title = "Open Browser Again"
            primary.action = #selector(signIn)
            secondary.title = "Cancel"
            secondary.action = #selector(startOver)
        case .working:
            title.stringValue = "Setting Up This Mac"
            helper.stringValue = "This takes a few seconds."
        case .done:
            title.stringValue = "This Mac Is Set Up"
            let who = email.flatMap { $0.isEmpty ? nil : "Signed in as \($0). " } ?? ""
            if plans.isEmpty {
                helper.stringValue = who + "Connect the AI plans you pay for, and the apps you approve can use them."
                primary.title = "Connect A Plan"
                primary.action = #selector(addPlan)
                secondary.title = "Done"
                secondary.action = #selector(done)
            } else {
                // Plans connected with the dari CLI are already here: nothing to add.
                helper.stringValue = who + "The apps you approve can use \(Self.listed(plans)) from this Mac."
                primary.title = "Done"
                primary.action = #selector(done)
                secondary.title = "Manage Plans"
                secondary.action = #selector(addPlan)
            }
        }
        // Dari's mark, until the Mac is set up: then mint, as Dari confirms.
        if next == .done {
            icon.image = NSImage(systemSymbolName: "checkmark.circle", accessibilityDescription: "Set Up")
            icon.contentTintColor = Theme.mint
        } else {
            icon.image = NSApp.applicationIconImage
        }
        code.isHidden = next != .code
        primary.isHidden = next == .working
        primary.isEnabled = next != .working
        secondary.isHidden = next == .working || secondary.title.isEmpty
        message.isHidden = true
        if next == .working { spinner.startAnimation(nil) } else { spinner.stopAnimation(nil) }
        updateButton()
        fit()
    }

    /// The window shrinks or grows to what the step shows, keeping its top edge.
    private func fit() {
        guard let window, let content = window.contentView else { return }
        content.layoutSubtreeIfNeeded()
        let size = content.fittingSize
        var frame = window.frameRect(forContentRect: NSRect(origin: .zero, size: size))
        frame.origin = NSPoint(x: window.frame.minX, y: window.frame.maxY - frame.height)
        window.setFrame(frame, display: true, animate: window.isVisible)
    }

    /// Shows the window in front, centered. A dari://pair link with the state
    /// "Sign In" sent pairs at once; any other fills its code in.
    func present(link: PairLink? = nil) {
        if let link, let state = link.state, state == pendingState {
            pendingState = nil
            baseURL = link.url
            bringForward()
            pair(code: link.code)
            return
        }
        if let link {
            show(.code)
            codeField.stringValue = link.code.uppercased()
            baseURL = link.url
            updateButton()
        } else if step != .waiting {
            show(.start)
        }
        bringForward()
        // The code field takes the keyboard; Return presses the button either way.
        window?.makeFirstResponder(step == .code && link == nil ? codeField : nil)
    }

    private func bringForward() {
        NSApp.activate(ignoringOtherApps: true)
        showWindow(nil)
        // Centered on the screen in use, a little above the middle: placed
        // before it is shown, a menu bar app's window can land in a corner.
        if let window, let screen = NSScreen.main ?? window.screen {
            let area = screen.visibleFrame
            window.setFrameOrigin(NSPoint(
                x: area.midX - window.frame.width / 2,
                y: area.midY - window.frame.height / 2 + area.height / 8
            ))
        }
        window?.makeKeyAndOrderFront(nil)
    }

    func controlTextDidBeginEditing(_: Notification) { code.setFocused(true) }
    func controlTextDidEndEditing(_: Notification) { code.setFocused(false) }

    func controlTextDidChange(_: Notification) {
        codeField.stringValue = codeField.stringValue.uppercased()
        message.isHidden = true
        updateButton()
    }

    private func updateButton() {
        guard step == .code else {
            primary.isEnabled = true
            return
        }
        primary.isEnabled = codeField.stringValue.filter { $0.isLetter || $0.isNumber }.count >= 6
    }

    @objc private func signIn() {
        let state = pendingState ?? Self.newState()
        pendingState = state
        show(.waiting)
        NSWorkspace.shared.open(signInURL(base: baseURL ?? Self.defaultBase, state: state))
    }

    @objc private func startOver() {
        pendingState = nil
        show(.start)
    }

    @objc private func pairTyped() {
        pair(code: codeField.stringValue.trimmingCharacters(in: .whitespaces))
    }

    private func pair(code: String) {
        // One pairing at a time, and none once this Mac is set up.
        guard step != .working, step != .done else { return }
        // Always named: the CLI would otherwise take DARI_ROUTING_URL from the
        // environment, and redeem a code with a host that did not mint it.
        let args = ["link", "pair", code, "--url", baseURL ?? Self.defaultBase]
        let from = step
        show(.working)
        Task { @MainActor in
            do {
                _ = try await DariCLI.run(args)
                codeField.stringValue = ""
                let status = try? await DariCLI.status()
                show(.done, email: status?.userEmail, plans: status?.plans.map(\.providerName) ?? [])
                onPaired?()
            } catch {
                show(from == .code ? .code : .start)
                message.stringValue = error.localizedDescription
                message.isHidden = false
                fit()
            }
        }
    }

    /// "ChatGPT", "Claude and ChatGPT", "Claude, ChatGPT and Grok": each plan kind once.
    private static func listed(_ plans: [String]) -> String {
        var names: [String] = []
        for name in plans where !names.contains(name) { names.append(name) }
        guard let last = names.popLast() else { return "" }
        return names.isEmpty ? last : "\(names.joined(separator: ", ")) and \(last)"
    }

    @objc private func addPlan() {
        close()
        onManage?()
    }

    @objc private func done() { close() }

    private static func newState() -> String {
        var bytes = [UInt8](repeating: 0, count: 24)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        return Data(bytes).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}

/// Dari's colors (dari.dev and the Link pages): charcoal, bright secondary
/// text, hairline edges, one mint accent.
enum Theme {
    static let card = NSColor(srgbRed: 0x19 / 255, green: 0x19 / 255, blue: 0x1A / 255, alpha: 1)
    static let page = NSColor(srgbRed: 0x14 / 255, green: 0x14 / 255, blue: 0x15 / 255, alpha: 1)
    static let ink = NSColor(srgbRed: 0xED / 255, green: 0xED / 255, blue: 0xED / 255, alpha: 1)
    static let muted = NSColor(srgbRed: 0xB9 / 255, green: 0xB9 / 255, blue: 0xBD / 255, alpha: 1)
    static let faint = NSColor(srgbRed: 0x80 / 255, green: 0x80 / 255, blue: 0x87 / 255, alpha: 1)
    static let edge = NSColor(srgbRed: 0x40 / 255, green: 0x40 / 255, blue: 0x41 / 255, alpha: 1)
    /// A list's border and the rules between its rows.
    static let rule = NSColor(srgbRed: 0x30 / 255, green: 0x30 / 255, blue: 0x31 / 255, alpha: 1)
    static let warning = NSColor(srgbRed: 0xD6 / 255, green: 0xAD / 255, blue: 0x67 / 255, alpha: 1)
    /// A usage meter once full.
    static let full = NSColor(srgbRed: 0xD6 / 255, green: 0x45 / 255, blue: 0x48 / 255, alpha: 1)
    static let mint = NSColor(srgbRed: 0x8E / 255, green: 0xE6 / 255, blue: 0xBD / 255, alpha: 1)
    static let error = NSColor(srgbRed: 0xE6 / 255, green: 0x67 / 255, blue: 0x67 / 255, alpha: 1)
}

/// The page's one action: ink on charcoal, full width, rounded like Link's buttons.
final class PrimaryButton: NSButton {
    override var isEnabled: Bool { didSet { needsDisplay = true } }
    override var title: String { didSet { needsDisplay = true } }

    init() {
        super.init(frame: .zero)
        isBordered = false
        focusRingType = .none
        setButtonType(.momentaryChange)
        translatesAutoresizingMaskIntoConstraints = false
        heightAnchor.constraint(equalToConstant: 40).isActive = true
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func draw(_ dirtyRect: NSRect) {
        let fill = isHighlighted ? Theme.ink.withAlphaComponent(0.85) : Theme.ink
        (isEnabled ? fill : fill.withAlphaComponent(0.4)).setFill()
        NSBezierPath(roundedRect: bounds, xRadius: 6, yRadius: 6).fill()
        let text = NSAttributedString(string: title, attributes: [
            .font: NSFont.systemFont(ofSize: 14, weight: .medium),
            .foregroundColor: Theme.page,
        ])
        let size = text.size()
        text.draw(at: NSPoint(x: bounds.midX - size.width / 2, y: bounds.midY - size.height / 2))
    }
}

/// A quiet text button under the action.
final class LinkButton: NSButton {
    override var title: String {
        didSet {
            attributedTitle = NSAttributedString(string: title, attributes: [
                .font: NSFont.systemFont(ofSize: 13),
                .foregroundColor: Theme.muted,
            ])
        }
    }

    init() {
        super.init(frame: .zero)
        isBordered = false
        focusRingType = .none
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func resetCursorRects() { addCursorRect(bounds, cursor: .pointingHand) }
}

/// The code field: a rounded input with the code large and spaced, centered
/// in its box (an NSTextField draws text from the top and clips a big font).
final class CodeField: NSView {
    let field = NSTextField()

    init(placeholder: String, size: CGFloat) {
        super.init(frame: .zero)
        wantsLayer = true
        layer?.cornerRadius = 6
        layer?.borderWidth = 1
        layer?.borderColor = Theme.edge.cgColor
        layer?.backgroundColor = Theme.page.cgColor
        translatesAutoresizingMaskIntoConstraints = false
        field.isBezeled = false
        field.drawsBackground = false
        field.focusRingType = .none
        field.alignment = .center
        field.usesSingleLineMode = true
        field.cell?.isScrollable = true
        field.font = .monospacedSystemFont(ofSize: size, weight: .medium)
        field.textColor = Theme.ink
        field.placeholderAttributedString = NSAttributedString(string: placeholder, attributes: [
            .font: NSFont.monospacedSystemFont(ofSize: size, weight: .medium),
            .foregroundColor: Theme.faint,
        ])
        field.translatesAutoresizingMaskIntoConstraints = false
        addSubview(field)
        NSLayoutConstraint.activate([
            heightAnchor.constraint(equalToConstant: size + 30),
            field.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 12),
            field.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -12),
            field.centerYAnchor.constraint(equalTo: centerYAnchor),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    /// Mint edge while typing, as Link's inputs focus.
    func setFocused(_ focused: Bool) {
        layer?.borderColor = (focused ? Theme.mint : Theme.edge).cgColor
    }
}
