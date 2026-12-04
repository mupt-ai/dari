import AppKit
import DariCore

/// The small "Pair This Mac" window: a code field and a Pair button. A
/// dari://pair link fills the code in; the user confirms with one click, so
/// no web page can pair this Mac on its own.
final class PairWindowController: NSWindowController, NSTextFieldDelegate {
    private let codeField = NSTextField()
    private let pairButton = NSButton(title: "Pair", target: nil, action: nil)
    private let spinner = NSProgressIndicator()
    private let message = NSTextField(wrappingLabelWithString: "")
    private let icon = NSImageView()
    private let title = NSTextField(labelWithString: "")
    private let helper = NSTextField(wrappingLabelWithString: "")
    private var baseURL: String?
    private var busy = false
    /// Called once `dari link pair` has paired this Mac.
    var onPaired: (() -> Void)?

    init() {
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 360, height: 238),
            styleMask: [.titled, .closable, .fullSizeContentView],
            backing: .buffered, defer: false
        )
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.isMovableByWindowBackground = true
        window.isReleasedWhenClosed = false
        super.init(window: window)
        build()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    private func build() {
        guard let content = window?.contentView else { return }

        icon.symbolConfiguration = .init(pointSize: 30, weight: .regular)

        title.font = .systemFont(ofSize: 17, weight: .semibold)
        title.alignment = .center

        helper.alignment = .center
        helper.textColor = .secondaryLabelColor
        helper.font = .systemFont(ofSize: 13)

        codeField.placeholderString = "K7Q-4XP"
        codeField.alignment = .center
        codeField.font = .monospacedSystemFont(ofSize: 22, weight: .medium)
        codeField.delegate = self
        codeField.bezelStyle = .roundedBezel
        codeField.focusRingType = .default

        message.alignment = .center
        message.font = .systemFont(ofSize: 12)
        message.textColor = .systemRed
        message.isHidden = true

        pairButton.target = self
        pairButton.keyEquivalent = "\r"
        pairButton.bezelStyle = .rounded
        pairButton.controlSize = .large
        pairButton.isEnabled = false

        spinner.style = .spinning
        spinner.controlSize = .small
        spinner.isDisplayedWhenStopped = false

        let buttonRow = NSStackView(views: [spinner, pairButton])
        buttonRow.spacing = 8

        let stack = NSStackView(views: [icon, title, helper, codeField, message, buttonRow])
        stack.orientation = .vertical
        stack.alignment = .centerX
        stack.spacing = 10
        stack.setCustomSpacing(4, after: title)
        stack.setCustomSpacing(16, after: helper)
        stack.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 28),
            stack.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -28),
            stack.topAnchor.constraint(equalTo: content.topAnchor, constant: 28),
            codeField.widthAnchor.constraint(equalToConstant: 180),
            helper.widthAnchor.constraint(equalTo: stack.widthAnchor),
            message.widthAnchor.constraint(equalTo: stack.widthAnchor),
            pairButton.widthAnchor.constraint(greaterThanOrEqualToConstant: 96),
        ])
    }

    /// Asking for a code, or showing whose plans this Mac now serves.
    private func show(pairedTo email: String?) {
        let paired = email != nil
        icon.image = NSImage(systemSymbolName: paired ? "checkmark.circle.fill" : "laptopcomputer.and.arrow.down", accessibilityDescription: nil)
        icon.contentTintColor = paired ? .systemGreen : .controlAccentColor
        title.stringValue = paired ? "This Mac Is Paired" : "Pair This Mac"
        if let email, !email.isEmpty {
            helper.stringValue = "Dari Link apps for \(email) can now use the plans on this Mac."
        } else {
            helper.stringValue = paired ? "Dari Link apps can now use the plans on this Mac." : "Enter the code Dari Link shows."
        }
        codeField.isHidden = paired
        pairButton.title = paired ? "Done" : "Pair"
        pairButton.action = paired ? #selector(done) : #selector(pair)
        pairButton.isEnabled = paired
        message.isHidden = true
    }

    @objc private func done() { close() }

    /// Shows the window in front, with a code from a dari://pair link filled in.
    func present(link: PairLink? = nil) {
        show(pairedTo: nil)
        if let link {
            codeField.stringValue = link.code.uppercased()
            baseURL = link.url
        }
        message.isHidden = true
        updateButton()
        window?.center()
        NSApp.activate(ignoringOtherApps: true)
        showWindow(nil)
        window?.makeFirstResponder(link == nil ? codeField : pairButton)
    }

    func controlTextDidChange(_: Notification) {
        codeField.stringValue = codeField.stringValue.uppercased()
        message.isHidden = true
        updateButton()
    }

    private func updateButton() {
        let code = codeField.stringValue.filter { $0.isLetter || $0.isNumber }
        pairButton.isEnabled = code.count >= 6 && !busy
    }

    @objc private func pair() {
        let code = codeField.stringValue.trimmingCharacters(in: .whitespaces)
        var args = ["link", "pair", code]
        if let baseURL { args += ["--url", baseURL] }
        busy = true
        pairButton.isEnabled = false
        codeField.isEnabled = false
        spinner.startAnimation(nil)
        Task { @MainActor in
            defer {
                busy = false
                spinner.stopAnimation(nil)
                codeField.isEnabled = true
            }
            do {
                _ = try await DariCLI.run(args)
                codeField.stringValue = ""
                let email = (try? await DariCLI.status())?.userEmail
                show(pairedTo: email ?? "")
                window?.makeFirstResponder(pairButton)
                onPaired?()
            } catch {
                message.stringValue = error.localizedDescription
                message.isHidden = false
                updateButton()
            }
        }
    }
}
