import AppKit

// The pieces of Dari Link's pages (dari-frontend `components/link-ui.tsx`),
// so the Dari window looks like link.dari.dev.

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

    /// A page's heading: "Your Plans".
    static func heading(_ string: String) -> NSTextField {
        let field = NSTextField(labelWithString: "")
        field.attributedStringValue = NSAttributedString(string: string, attributes: [
            .font: NSFont.systemFont(ofSize: 20, weight: .semibold),
            .foregroundColor: Theme.ink,
            .kern: -0.4,
        ])
        return field
    }
}

/// The window's top: the Dari mark over a hairline, as Link's card.
final class Header: NSView {
    init() {
        super.init(frame: .zero)
        translatesAutoresizingMaskIntoConstraints = false
        let mark = NSImageView()
        if let url = Bundle.main.url(forResource: "LogoMark", withExtension: "svg"), let image = NSImage(contentsOf: url) {
            image.size = NSSize(width: 24, height: 24)
            mark.image = image
        }
        mark.setAccessibilityLabel("Dari")
        let rule = Rule()
        for view in [mark, rule] as [NSView] {
            view.translatesAutoresizingMaskIntoConstraints = false
            addSubview(view)
        }
        NSLayoutConstraint.activate([
            heightAnchor.constraint(equalToConstant: 52),
            mark.centerXAnchor.constraint(equalTo: centerXAnchor),
            mark.centerYAnchor.constraint(equalTo: centerYAnchor),
            mark.widthAnchor.constraint(equalToConstant: 24),
            mark.heightAnchor.constraint(equalToConstant: 24),
            rule.leadingAnchor.constraint(equalTo: leadingAnchor),
            rule.trailingAnchor.constraint(equalTo: trailingAnchor),
            rule.bottomAnchor.constraint(equalTo: bottomAnchor),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }
}

/// A one-point line in the rule color.
final class Rule: NSView {
    init() {
        super.init(frame: .zero)
        wantsLayer = true
        layer?.backgroundColor = Theme.rule.cgColor
        heightAnchor.constraint(equalToConstant: 1).isActive = true
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }
}

/// A bordered, rounded list of rows, divided by rules.
final class LinkList: NSView {
    init(rows: [NSView]) {
        super.init(frame: .zero)
        wantsLayer = true
        layer?.cornerRadius = 6
        layer?.borderWidth = 1
        layer?.borderColor = Theme.rule.cgColor
        layer?.masksToBounds = true
        var views: [NSView] = []
        for (index, row) in rows.enumerated() {
            if index > 0 { views.append(Rule()) }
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

/// A row: its mark, its name (and badges) over a faint detail, and what sits at its end.
func linkRow(icon: NSView, title: String, badges: [NSView] = [], detail: String? = nil,
             trailing: [NSView] = []) -> NSStackView {
    let name = Text.label(title, size: 13, weight: .medium, color: Theme.ink)
    name.lineBreakMode = .byTruncatingTail
    name.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    let titleLine = NSStackView(views: [name] + badges)
    titleLine.spacing = 6
    titleLine.alignment = .centerY
    let text = NSStackView(views: [titleLine])
    text.orientation = .vertical
    text.alignment = .leading
    text.spacing = 1
    if let detail, !detail.isEmpty {
        let line = Text.label(detail, size: 12, weight: .regular, color: Theme.faint)
        line.lineBreakMode = .byTruncatingTail
        line.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        text.addArrangedSubview(line)
    }
    text.setContentHuggingPriority(.init(1), for: .horizontal)
    text.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    for view in trailing { view.setContentHuggingPriority(.required, for: .horizontal) }
    let row = NSStackView(views: [icon, text] + trailing)
    row.orientation = .horizontal
    row.distribution = .fill
    row.alignment = .centerY
    row.spacing = 10
    row.edgeInsets = NSEdgeInsets(top: 8, left: 12, bottom: 8, right: 8)
    row.heightAnchor.constraint(greaterThanOrEqualToConstant: 52).isActive = true
    return row
}

/// A row's mark in a 20-point square: the plan's logo, or a symbol.
func rowIcon(logo: NSImage?, symbol: String = "key", label: String?) -> NSView {
    let view = NSImageView()
    if let logo {
        view.image = logo
        view.contentTintColor = Theme.ink
    } else {
        view.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)?
            .withSymbolConfiguration(.init(pointSize: 14, weight: .regular))
        view.contentTintColor = Theme.muted
    }
    view.setAccessibilityLabel(label)
    view.translatesAutoresizingMaskIntoConstraints = false
    view.widthAnchor.constraint(equalToConstant: 20).isActive = true
    view.heightAnchor.constraint(equalToConstant: 20).isActive = true
    return view
}

/// A small badge: amber for a warning, mint when ok, grey when neutral.
final class Badge: NSView {
    enum Style { case warning, ok, neutral }

    init(_ title: String, _ style: Style) {
        super.init(frame: .zero)
        let color: NSColor = switch style {
        case .warning: Theme.warning
        case .ok: Theme.mint
        case .neutral: Theme.muted
        }
        wantsLayer = true
        layer?.cornerRadius = 4
        layer?.borderWidth = 1
        layer?.borderColor = (style == .neutral ? Theme.rule : color.withAlphaComponent(0.4)).cgColor
        layer?.backgroundColor = (style == .neutral ? Theme.ink.withAlphaComponent(0.04) : color.withAlphaComponent(0.1)).cgColor
        let label = Text.label(title, size: 11, weight: style == .neutral ? .regular : .medium, color: color)
        let stack = NSStackView(views: [label])
        stack.edgeInsets = NSEdgeInsets(top: 1, left: 5, bottom: 1, right: 5)
        stack.setHuggingPriority(.required, for: .horizontal)
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: trailingAnchor),
            stack.topAnchor.constraint(equalTo: topAnchor),
            stack.bottomAnchor.constraint(equalTo: bottomAnchor),
        ])
        setContentHuggingPriority(.required, for: .horizontal)
        setContentCompressionResistancePriority(.required, for: .horizontal)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }
}

/// A control that lights up under the pointer.
class HoverButton: NSButton {
    private let handler: () -> Void
    var hovered = false { didSet { needsDisplay = true; hoverChanged() } }

    init(handler: @escaping () -> Void) {
        self.handler = handler
        super.init(frame: .zero)
        title = ""
        isBordered = false
        focusRingType = .none
        setButtonType(.momentaryChange)
        target = self
        action = #selector(fire)
        translatesAutoresizingMaskIntoConstraints = false
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        for area in trackingAreas { removeTrackingArea(area) }
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInActiveApp, .inVisibleRect], owner: self))
    }

    override var intrinsicContentSize: NSSize { NSSize(width: NSView.noIntrinsicMetric, height: NSView.noIntrinsicMetric) }

    /// The whole control takes the click: the labels and marks drawn in it
    /// would otherwise take it themselves and drop it.
    override func hitTest(_ point: NSPoint) -> NSView? {
        isHidden || !frame.contains(point) ? nil : self
    }

    override func mouseEntered(with _: NSEvent) { hovered = true }
    override func mouseExited(with _: NSEvent) { hovered = false }
    override func resetCursorRects() { addCursorRect(bounds, cursor: .pointingHand) }
    func hoverChanged() {}

    @objc private func fire() { handler() }
}

/// A square icon button at a row's end, as Link's remove.
final class IconButton: HoverButton {
    private let icon = NSImageView()

    init(symbol: String, label: String, handler: @escaping () -> Void) {
        super.init(handler: handler)
        setAccessibilityLabel(label)
        toolTip = label
        icon.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)?
            .withSymbolConfiguration(.init(pointSize: 13, weight: .regular))
        icon.contentTintColor = Theme.faint
        icon.translatesAutoresizingMaskIntoConstraints = false
        addSubview(icon)
        NSLayoutConstraint.activate([
            widthAnchor.constraint(equalToConstant: 28),
            heightAnchor.constraint(equalToConstant: 28),
            icon.centerXAnchor.constraint(equalTo: centerXAnchor),
            icon.centerYAnchor.constraint(equalTo: centerYAnchor),
        ])
    }

    override func hoverChanged() { icon.contentTintColor = hovered ? Theme.ink : Theme.faint }

    override func draw(_: NSRect) {
        guard hovered else { return }
        Theme.ink.withAlphaComponent(0.06).setFill()
        NSBezierPath(roundedRect: bounds, xRadius: 6, yRadius: 6).fill()
    }
}

/// A quiet text action, faint until pointed at: "+ Add A Plan", "Sign Out".
final class QuietLink: HoverButton {
    private let label: NSTextField
    private let icon = NSImageView()

    init(_ title: String, symbol: String?, handler: @escaping () -> Void) {
        label = Text.label(title, size: 13, weight: .regular, color: Theme.faint)
        super.init(handler: handler)
        setAccessibilityLabel(title)
        var views: [NSView] = [label]
        if let symbol {
            icon.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)?
                .withSymbolConfiguration(.init(pointSize: 11, weight: .medium))
            icon.contentTintColor = Theme.faint
            views.insert(icon, at: 0)
        }
        let stack = NSStackView(views: views)
        stack.spacing = 6
        stack.alignment = .centerY
        stack.setHuggingPriority(.required, for: .horizontal)
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: trailingAnchor),
            stack.topAnchor.constraint(equalTo: topAnchor, constant: 2),
            stack.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -2),
        ])
        setContentHuggingPriority(.required, for: .horizontal)
    }

    override func hoverChanged() {
        label.textColor = hovered ? Theme.ink : Theme.faint
        icon.contentTintColor = label.textColor
    }

    override func draw(_: NSRect) {}
}

/// A row's own small action: outlined, or filled for the one thing to do next.
final class RowButton: HoverButton {
    private let filled: Bool
    private let text: NSAttributedString

    init(_ title: String, filled: Bool = false, handler: @escaping () -> Void) {
        self.filled = filled
        text = NSAttributedString(string: title, attributes: [
            .font: NSFont.systemFont(ofSize: 12, weight: .medium),
            .foregroundColor: filled ? Theme.page : Theme.ink,
        ])
        super.init(handler: handler)
        setAccessibilityLabel(title)
        heightAnchor.constraint(equalToConstant: 28).isActive = true
        setContentHuggingPriority(.required, for: .horizontal)
        setContentCompressionResistancePriority(.required, for: .horizontal)
    }

    override var intrinsicContentSize: NSSize {
        NSSize(width: ceil(text.size().width) + 20, height: NSView.noIntrinsicMetric)
    }

    override func draw(_: NSRect) {
        let shape = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: 6, yRadius: 6)
        if filled {
            Theme.ink.withAlphaComponent(hovered || isHighlighted ? 0.85 : 1).setFill()
            shape.fill()
        } else {
            (hovered ? Theme.ink.withAlphaComponent(0.06) : Theme.page).setFill()
            shape.fill()
            (hovered ? Theme.ink.withAlphaComponent(0.3) : Theme.rule).setStroke()
            shape.stroke()
        }
        let size = text.size()
        text.draw(at: NSPoint(x: bounds.midX - size.width / 2, y: bounds.midY - size.height / 2))
    }
}

/// A whole row to click, lit under the pointer, as Add A Plan's choices.
final class PickRow: HoverButton {
    init(_ row: NSView, label: String, handler: @escaping () -> Void) {
        super.init(handler: handler)
        setAccessibilityLabel(label)
        row.translatesAutoresizingMaskIntoConstraints = false
        addSubview(row)
        NSLayoutConstraint.activate([
            row.leadingAnchor.constraint(equalTo: leadingAnchor),
            row.trailingAnchor.constraint(equalTo: trailingAnchor),
            row.topAnchor.constraint(equalTo: topAnchor),
            row.bottomAnchor.constraint(equalTo: bottomAnchor),
        ])
    }

    override func draw(_: NSRect) {
        guard hovered else { return }
        Theme.ink.withAlphaComponent(0.05).setFill()
        bounds.fill()
    }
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
}

/// Solid fill is remaining quota. The tick is the amount that would remain
/// at an even pace, measured at the same instant as the provider reading.
final class QuotaBar: NSView {
    private let left: Double
    private let even: Double?
    private let color: NSColor

    init(label: String, left: Double, even: Double?, color: NSColor) {
        self.left = left
        self.even = even
        self.color = color
        super.init(frame: .zero)
        heightAnchor.constraint(equalToConstant: 14).isActive = true
        setAccessibilityElement(true)
        setAccessibilityRole(.levelIndicator)
        setAccessibilityLabel(label)
        setAccessibilityValue("\(left.formatted())% left")
        if let even { toolTip = "Even pace: \(Int(even.rounded()))% left at the last reading" }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func draw(_: NSRect) {
        let track = bounds.insetBy(dx: 0, dy: 3)
        NSGraphicsContext.saveGraphicsState()
        NSBezierPath(roundedRect: track, xRadius: 4, yRadius: 4).addClip()
        Theme.rule.setFill()
        track.fill()
        let stripes = NSBezierPath()
        for x in stride(from: -track.height, to: track.width, by: 5) {
            stripes.move(to: NSPoint(x: x, y: track.minY))
            stripes.line(to: NSPoint(x: x + track.height, y: track.maxY))
        }
        Theme.ink.withAlphaComponent(0.16).setStroke()
        stripes.stroke()
        color.setFill()
        NSRect(x: 0, y: track.minY, width: track.width * left / 100, height: track.height).fill()
        NSGraphicsContext.restoreGraphicsState()
        if let even {
            let x = min(bounds.width - 1, max(1, (bounds.width * even / 100).rounded()))
            let tick = NSRect(x: x - 1, y: 0, width: 2, height: bounds.height)
            Theme.card.setFill()
            tick.insetBy(dx: -1, dy: 0).fill()
            Theme.ink.setFill()
            tick.fill()
        }
    }
}
