import AppKit
import DariCore

/// The Dari window: what is on this Mac, and what is on Dari.
///
/// On This Mac are the plans, the same ones the `dari` CLI uses: each can be
/// disconnected, and another signed in to, here. Dari Account is the one thing
/// in Dari's cloud: the sign-in that lets apps the user approves reach this
/// Mac. Signing a plan in happens in this window too.
@MainActor
final class ManageWindowController: NSWindowController, NSTextFieldDelegate, NSWindowDelegate {
    /// Something on this Mac changed: read the status again.
    var onChange: (() -> Void)?
    var onSignIn: (() -> Void)?
    var onSignOut: (() -> Void)?

    private var status: LinkStatus?
    private var shown = false
    private let listPane = NSStackView()
    private let connectPane = NSStackView()

    // The sign-in pane.
    private enum Step { case starting, browser, code, input }
    private var kind: PlanKind?
    private var signIn: SignIn?
    private var work: Task<Void, Never>?
    private let connectLogo = NSImageView()
    private let connectHelper = Text.wrapping("", size: 13, color: Theme.muted)
    private let userCode = Text.label("", size: 26, weight: .medium, color: Theme.ink)
    private let input = CodeField(placeholder: "", size: 14)
    private let note = Text.wrapping("", size: 12, color: Theme.faint)
    private let message = Text.wrapping("", size: 12, color: Theme.error)
    private let spinner = NSProgressIndicator()
    private let primary = PrimaryButton()
    private let cancelButton = LinkButton()

    init() {
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 460, height: 400),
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
        window.delegate = self
        build()
    }

    /// Closing the window ends a sign-in in it: nothing keeps listening or
    /// asking, and nothing brings the window back.
    func windowWillClose(_: Notification) {
        if !connectPane.isHidden { cancel() }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    private func build() {
        guard let content = window?.contentView else { return }
        listPane.orientation = .vertical
        listPane.alignment = .leading
        listPane.spacing = 8

        for label in [connectHelper, note, message] { label.alignment = .center }
        connectLogo.contentTintColor = Theme.ink
        userCode.font = .monospacedSystemFont(ofSize: 26, weight: .medium)
        userCode.isSelectable = true
        input.field.delegate = self
        spinner.style = .spinning
        spinner.controlSize = .small
        primary.target = self
        primary.keyEquivalent = "\r"
        cancelButton.title = "Cancel"
        cancelButton.target = self
        cancelButton.action = #selector(cancel)
        for view in [connectLogo, connectHelper, userCode, input, note, message, spinner, primary, cancelButton] as [NSView] {
            connectPane.addArrangedSubview(view)
        }
        connectPane.orientation = .vertical
        connectPane.alignment = .centerX
        connectPane.spacing = 12
        connectPane.setCustomSpacing(16, after: connectLogo)
        connectPane.setCustomSpacing(22, after: connectHelper)
        connectPane.setCustomSpacing(8, after: primary)
        connectPane.isHidden = true

        let root = NSStackView(views: [listPane, connectPane])
        root.orientation = .vertical
        root.alignment = .leading
        root.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(root)
        NSLayoutConstraint.activate([
            content.widthAnchor.constraint(equalToConstant: 460),
            root.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 28),
            root.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -28),
            root.topAnchor.constraint(equalTo: content.topAnchor, constant: 44),
            root.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -28),
            listPane.widthAnchor.constraint(equalTo: root.widthAnchor),
            connectPane.widthAnchor.constraint(equalTo: root.widthAnchor),
        ])
        for view in [connectHelper, input, note, message, primary] as [NSView] {
            view.widthAnchor.constraint(equalTo: connectPane.widthAnchor).isActive = true
        }
    }

    /// Shows the window in front, with the plans on this Mac.
    func present() {
        NSApp.activate(ignoringOtherApps: true)
        if window?.isVisible != true, let window, let screen = NSScreen.main ?? window.screen {
            fit()
            let area = screen.visibleFrame
            window.setFrameOrigin(NSPoint(
                x: area.midX - window.frame.width / 2,
                y: area.midY - window.frame.height / 2 + area.height / 8
            ))
        }
        window?.makeKeyAndOrderFront(nil)
        // Plans are read from this Mac's gateway, so it is started to show them.
        if let status, status.gateway != "running" {
            Task { @MainActor in
                _ = try? await DariCLI.run(["gateway", "start"])
                onChange?()
            }
        }
    }

    /// The status as last read. The list is drawn again only when it differs.
    func update(_ next: LinkStatus?) {
        guard next != status || !shown else { return }
        status = next
        shown = true
        rebuildList()
    }

    // MARK: The list

    private func rebuildList() {
        for view in listPane.arrangedSubviews { view.removeFromSuperview() }
        let plans = status?.plans ?? []

        add(Text.label("On This Mac", size: 12, weight: .medium, color: Theme.faint))
        // The plan's mark, then which account it is: its label or email.
        var rows: [NSView] = plans.map { plan in
            let button = QuietButton("Disconnect", color: Theme.error) { [weak self] in self?.disconnect(plan) }
            button.setAccessibilityLabel("Disconnect \(plan.title)")
            let known = PlanLogo.image(plan.provider, size: 18) != nil
            return row(title: known ? plan.detail ?? plan.providerName : plan.title, detail: nil,
                       logo: plan.provider, logoName: plan.providerName, button: button)
        }
        if rows.isEmpty {
            rows = [row(title: "No Plans Yet", detail: "Connect one you pay for below.", dimmed: true)]
        }
        add(Box(rows: rows))

        add(Text.label("Connect A Plan", size: 12, weight: .medium, color: Theme.faint), above: 22)
        let kinds = PlanKind.all
        for start in stride(from: 0, to: kinds.count, by: 3) {
            let line = NSStackView(views: kinds[start ..< min(start + 3, kinds.count)].map { kind in
                QuietButton(kind.name, height: 34, logo: kind.provider) { [weak self] in self?.connect(kind) }
            })
            line.distribution = .fillEqually
            line.spacing = 8
            add(line)
        }

        add(Text.label("Dari Account", size: 12, weight: .medium, color: Theme.faint), above: 22)
        let account: NSView
        if let status, !status.needsSignIn {
            let state = AppDelegate.title(for: status.state)
            let detail = [status.userEmail, state].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
            // Signed in with the dari CLI, there is no pairing here to end.
            let button = status.paired ? QuietButton("Sign Out") { [weak self] in self?.onSignOut?() } : nil
            account = row(title: "Signed In", detail: detail, dot: AppDelegate.color(for: status.state), button: button)
        } else {
            account = row(title: "Not Signed In", detail: "Apps cannot use these plans yet.", dimmed: true,
                          button: QuietButton("Sign In", filled: true) { [weak self] in self?.onSignIn?() })
        }
        add(Box(rows: [account]))
        add(Text.wrapping(
            "Your Dari account is how apps find this Mac. Requests from the apps you approve run here, on your plans, while this Mac is on.",
            size: 12, color: Theme.faint
        ))
        fit()
    }

    private func add(_ view: NSView, above: CGFloat? = nil) {
        if let above, let last = listPane.arrangedSubviews.last { listPane.setCustomSpacing(above, after: last) }
        listPane.addArrangedSubview(view)
        view.widthAnchor.constraint(equalTo: listPane.widthAnchor).isActive = true
    }

    private func row(title: String, detail: String?, dot: NSColor? = nil, logo: String? = nil, logoName: String? = nil, dimmed: Bool = false, button: NSView? = nil) -> NSView {
        let name = Text.label(title, size: 13, weight: .medium, color: dimmed ? Theme.muted : Theme.ink)
        name.lineBreakMode = .byTruncatingMiddle
        name.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let text = NSStackView(views: [name])
        text.orientation = .vertical
        text.alignment = .leading
        text.spacing = 2
        if let detail, !detail.isEmpty {
            let line = Text.label(detail, size: 12, weight: .regular, color: Theme.faint)
            line.lineBreakMode = .byTruncatingMiddle
            line.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            text.addArrangedSubview(line)
        }
        text.setContentHuggingPriority(.defaultLow, for: .horizontal)
        var views: [NSView] = []
        if let dot {
            let mark = NSView()
            mark.wantsLayer = true
            mark.layer?.backgroundColor = dot.cgColor
            mark.layer?.cornerRadius = 4
            mark.widthAnchor.constraint(equalToConstant: 8).isActive = true
            mark.heightAnchor.constraint(equalToConstant: 8).isActive = true
            views.append(mark)
        }
        if let logo, let image = PlanLogo.image(logo, size: 18) {
            let mark = NSImageView(image: image)
            mark.contentTintColor = Theme.ink
            mark.setAccessibilityLabel(logoName)
            views.append(mark)
        }
        views.append(text)
        if let button { views.append(button) }
        let row = NSStackView(views: views)
        row.orientation = .horizontal
        row.distribution = .fill
        row.alignment = .centerY
        row.spacing = 10
        row.edgeInsets = NSEdgeInsets(top: 10, left: 12, bottom: 10, right: 12)
        row.heightAnchor.constraint(greaterThanOrEqualToConstant: 52).isActive = true
        return row
    }

    private func disconnect(_ plan: LinkStatus.Plan) {
        guard let window else { return }
        let alert = NSAlert()
        alert.messageText = "Disconnect \(plan.providerName)?"
        alert.informativeText = "\(plan.title) will be signed out on this Mac. Apps and the dari CLI stop using it. You can connect it again any time."
        alert.addButton(withTitle: "Disconnect")
        alert.addButton(withTitle: "Cancel")
        alert.buttons.first?.hasDestructiveAction = true
        alert.beginSheetModal(for: window) { [weak self] answer in
            guard answer == .alertFirstButtonReturn else { return }
            Task { @MainActor in
                do {
                    try await DariCLI.disconnect(plan)
                } catch {
                    let failed = NSAlert()
                    failed.messageText = "Could Not Disconnect \(plan.providerName)"
                    failed.informativeText = error.localizedDescription
                    failed.runModal()
                }
                self?.onChange?()
            }
        }
    }

    // MARK: Signing a plan in

    private func connect(_ kind: PlanKind) {
        self.kind = kind
        signIn = nil
        input.field.stringValue = ""
        // Sign in with ChatGPT comes back to this Mac by itself.
        show(kind.provider == "openai_codex" ? .browser : .starting)
        // After a cancelled sign-in's command has exited: it may hold the
        // port Sign in with ChatGPT returns to.
        let earlier = work
        work = Task { @MainActor in
            await earlier?.value
            if Task.isCancelled { return }
            do {
                let started = try await DariCLI.connect(kind)
                if Task.isCancelled { return }
                if started.connected { return finished() }
                signIn = started
                if let url = started.authorizationUrl.flatMap(URL.init(string:)) { NSWorkspace.shared.open(url) }
                if started.userCode?.isEmpty == false {
                    show(.code)
                    await poll(kind, session: started.sessionToken ?? "")
                } else {
                    show(.input)
                }
            } catch {
                fail(error)
            }
        }
    }

    /// Asks every few seconds whether the code was entered and approved.
    private func poll(_ kind: PlanKind, session: String) async {
        while !Task.isCancelled {
            try? await Task.sleep(nanoseconds: 3_000_000_000)
            if Task.isCancelled { return }
            do {
                let connected = try await DariCLI.finish(kind, session: session).connected
                if Task.isCancelled { return }
                if connected { return finished() }
            } catch {
                return fail(error)
            }
        }
    }

    @objc private func submit() {
        guard let kind, let session = signIn?.sessionToken else { return }
        let value = input.field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty else { return }
        message.isHidden = true
        primary.isEnabled = false
        spin(true)
        fit()
        work = Task { @MainActor in
            do {
                _ = try await DariCLI.finish(kind, session: session, code: value)
                if Task.isCancelled { return }
                finished()
            } catch {
                fail(error)
            }
        }
    }

    @objc private func openAgain() {
        if let url = signIn?.authorizationUrl.flatMap(URL.init(string:)) { NSWorkspace.shared.open(url) }
    }

    @objc private func cancel() {
        work?.cancel()
        showList()
    }

    private func finished() {
        showList()
        NSApp.activate(ignoringOtherApps: true)
        window?.makeKeyAndOrderFront(nil)
        onChange?()
    }

    /// A sign-in that failed says why, and offers the plan again.
    private func fail(_ error: Error) {
        guard !(error is CancellationError), !Task.isCancelled, !connectPane.isHidden else { return }
        spin(false)
        userCode.isHidden = true
        input.isHidden = true
        note.isHidden = true
        connectHelper.stringValue = "That sign-in did not finish."
        message.stringValue = error.localizedDescription
        message.isHidden = false
        primary.title = "Try Again"
        primary.action = #selector(retry)
        primary.isHidden = false
        primary.isEnabled = true
        fit()
    }

    @objc private func retry() {
        if let kind { connect(kind) }
    }

    private func show(_ step: Step) {
        guard let kind else { return }
        connectLogo.image = PlanLogo.image(kind.provider, size: 36)
        connectLogo.setAccessibilityLabel(kind.name)
        connectLogo.isHidden = connectLogo.image == nil
        switch step {
        case .starting:
            connectHelper.stringValue = "Starting the sign-in."
        case .browser:
            connectHelper.stringValue = "Sign in to \(kind.name) in your browser. This window continues by itself."
        case .code:
            connectHelper.stringValue = "Enter this code on the page that opened. This window continues by itself."
            userCode.stringValue = signIn?.userCode ?? ""
            primary.title = "Open The Page Again"
            primary.action = #selector(openAgain)
        case .input:
            let key = signIn?.input == "key"
            connectHelper.stringValue = key
                ? "Copy your \(kind.name) key from the page that opened, and paste it here."
                : "Approve on the page that opened, then paste the code it shows here."
            input.field.placeholderAttributedString = NSAttributedString(string: key ? "Paste Key" : "Paste Code", attributes: [
                .font: NSFont.monospacedSystemFont(ofSize: 14, weight: .regular),
                .foregroundColor: Theme.faint,
            ])
            primary.title = "Connect"
            primary.action = #selector(submit)
        }
        note.stringValue = signIn?.note ?? ""
        note.isHidden = note.stringValue.isEmpty || step == .starting || step == .browser
        userCode.isHidden = step != .code
        input.isHidden = step != .input
        primary.isHidden = step == .starting || step == .browser
        primary.isEnabled = step != .input
        message.isHidden = true
        if step == .starting || step == .browser || step == .code { spin(true) } else { spin(false) }
        listPane.isHidden = true
        connectPane.isHidden = false
        fit()
        window?.makeFirstResponder(step == .input ? input.field : nil)
    }

    /// Stopped, the spinner takes no room in the pane.
    private func spin(_ on: Bool) {
        spinner.isHidden = !on
        if on { spinner.startAnimation(nil) } else { spinner.stopAnimation(nil) }
    }

    private func showList() {
        spin(false)
        connectPane.isHidden = true
        listPane.isHidden = false
        fit()
    }

    func controlTextDidBeginEditing(_: Notification) { input.setFocused(true) }
    func controlTextDidEndEditing(_: Notification) { input.setFocused(false) }

    func controlTextDidChange(_: Notification) {
        message.isHidden = true
        primary.isEnabled = !input.field.stringValue.trimmingCharacters(in: .whitespaces).isEmpty
    }

    /// The window is as tall as what it shows, keeping its top edge.
    private func fit() {
        guard let window, let content = window.contentView else { return }
        content.layoutSubtreeIfNeeded()
        var frame = window.frameRect(forContentRect: NSRect(origin: .zero, size: content.fittingSize))
        frame.origin = NSPoint(x: window.frame.minX, y: window.frame.maxY - frame.height)
        window.setFrame(frame, display: true, animate: window.isVisible)
    }
}

/// Labels in Dari's type.
enum Text {
    static func label(_ string: String, size: CGFloat, weight: NSFont.Weight, color: NSColor) -> NSTextField {
        let field = NSTextField(labelWithString: string)
        field.font = .systemFont(ofSize: size, weight: weight)
        field.textColor = color
        return field
    }

    static func wrapping(_ string: String, size: CGFloat, color: NSColor) -> NSTextField {
        let field = NSTextField(wrappingLabelWithString: string)
        field.font = .systemFont(ofSize: size)
        field.textColor = color
        return field
    }
}

/// A square, hairline-edged panel of rows, ruled apart.
final class Box: NSView {
    init(rows: [NSView]) {
        super.init(frame: .zero)
        wantsLayer = true
        layer?.borderWidth = 1
        layer?.borderColor = Theme.edge.cgColor
        layer?.backgroundColor = Theme.page.cgColor
        var views: [NSView] = []
        for (index, row) in rows.enumerated() {
            if index > 0 {
                let rule = NSView()
                rule.wantsLayer = true
                rule.layer?.backgroundColor = Theme.edge.cgColor
                rule.heightAnchor.constraint(equalToConstant: 1).isActive = true
                views.append(rule)
            }
            views.append(row)
        }
        let stack = NSStackView(views: views)
        stack.orientation = .vertical
        stack.spacing = 0
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: trailingAnchor),
            stack.topAnchor.constraint(equalTo: topAnchor),
            stack.bottomAnchor.constraint(equalTo: bottomAnchor),
        ])
        for view in views { view.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }
}

/// A small outlined button, or filled for the one thing to do next.
final class QuietButton: NSButton {
    private let handler: () -> Void
    private let filled: Bool
    private let color: NSColor
    private let logo: NSImage?

    /// `color` is the title's and, for a destructive button, its edge's.
    init(_ title: String, height: CGFloat = 28, filled: Bool = false, color: NSColor = Theme.ink, logo: String? = nil,
         handler: @escaping () -> Void) {
        self.handler = handler
        self.filled = filled
        self.color = color
        self.logo = logo.flatMap { PlanLogo.image($0, size: 14) }.map { PlanLogo.tinted($0, color) }
        super.init(frame: .zero)
        self.title = title
        isBordered = false
        focusRingType = .none
        setButtonType(.momentaryChange)
        target = self
        action = #selector(fire)
        translatesAutoresizingMaskIntoConstraints = false
        heightAnchor.constraint(equalToConstant: height).isActive = true
        setContentHuggingPriority(.required, for: .horizontal)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    private var text: NSAttributedString {
        NSAttributedString(string: title, attributes: [
            .font: NSFont.systemFont(ofSize: 13, weight: .medium),
            .foregroundColor: filled ? Theme.page : color,
        ])
    }

    override var intrinsicContentSize: NSSize {
        NSSize(width: ceil(text.size().width) + 24 + (logo.map { $0.size.width + 7 } ?? 0), height: NSView.noIntrinsicMetric)
    }

    override func draw(_: NSRect) {
        let shape = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: 6, yRadius: 6)
        if filled {
            Theme.ink.withAlphaComponent(isHighlighted ? 0.85 : 1).setFill()
            shape.fill()
        } else {
            color.withAlphaComponent(isHighlighted ? 0.1 : 0).setFill()
            shape.fill()
            (color == Theme.ink ? Theme.edge : color.withAlphaComponent(0.5)).setStroke()
            shape.stroke()
        }
        let size = text.size()
        let mark = logo.map { $0.size.width + 7 } ?? 0
        var x = bounds.midX - (size.width + mark) / 2
        if let logo {
            logo.draw(in: NSRect(x: x, y: bounds.midY - logo.size.height / 2, width: logo.size.width, height: logo.size.height))
            x += mark
        }
        text.draw(at: NSPoint(x: x, y: bounds.midY - size.height / 2))
    }

    @objc private func fire() { handler() }
}

/// A plan kind's mark (Resources/Plans, monochrome, from @lobehub/icons, MIT;
/// the names they stand for are their owners' trademarks), drawn in the text color.
enum PlanLogo {
    @MainActor private static var read: [String: NSImage] = [:]

    /// A copy at `size`: each use sets its own description.
    @MainActor static func image(_ provider: String, size: CGFloat) -> NSImage? {
        if read[provider] == nil, let url = Bundle.main.url(forResource: provider, withExtension: "svg") {
            read[provider] = NSImage(contentsOf: url)
        }
        guard let image = read[provider]?.copy() as? NSImage else { return nil }
        image.size = NSSize(width: size, height: size)
        image.isTemplate = true
        return image
    }

    /// `image` in `color`, for drawing outside an image view.
    static func tinted(_ image: NSImage, _ color: NSColor) -> NSImage {
        NSImage(size: image.size, flipped: false) { rect in
            image.draw(in: rect)
            color.set()
            rect.fill(using: .sourceAtop)
            return true
        }
    }
}
