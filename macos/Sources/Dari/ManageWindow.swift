import AppKit
import DariCore

/// The Dari window, laid out as link.dari.dev's Your Plans And Keys: the
/// plans on this Mac with their usage, Add A Plan, this Mac and whether apps
/// reach it, and the Dari account it is signed in with.
///
/// The plans are the same ones the `dari` CLI uses: each can be removed, and
/// another signed in to, here. The Dari account is the one thing in Dari's
/// cloud: the sign-in that lets apps the user approves reach this Mac.
@MainActor
final class ManageWindowController: NSWindowController, NSTextFieldDelegate, NSWindowDelegate {
    /// Something on this Mac changed: read the status again.
    var onChange: (() -> Void)?
    var onSignIn: (() -> Void)?
    var onSignOut: (() -> Void)?

    private var status: LinkStatus?
    private struct LocalModel: Decodable, Equatable {
        let name: String
        let limit: Int
        let installed: Bool
        let minimumGB: Int
        let downloadGB: Double
        var title: String {
            switch name {
            case "inkling-2-mini": "Inkling 2 Mini"
            case "muse-glimmer-1.5-30b": "Muse Glimmer 1.5 30B"
            case "qwen4-35b-a3b": "Qwen4 35B A3B"
            default: name
            }
        }
    }
    private var localModels: [LocalModel] = []
    private struct ModelPickerState: Equatable {
        let models: [LocalModel]
        let active: String?
        let ready, stopping, signedIn: Bool
        let error: String?
    }
    private var visibleModelPicker: ModelPickerState?
    private let sharing = LocalSharing()
    private var localProcess: Process?
    private var activeModel: String?
    private var ready = false
    private var stopping = false
    private var modelListError: String?
    private var localError: String?
    private var lastMessage: String?
    private var shown = false
    private let listPane = NSStackView()
    private let scroll = NSScrollView()
    private var limitRefresh = LimitRefresh()
    private var limitsError: String?
    private let pickPane = NSStackView()
    private let connectPane = NSStackView()

    // The sign-in pane, as Link's one-step sheets: the plan's mark in a tile,
    // one heading, what to do, and one button.
    private enum Step { case starting, browser, code, input }
    private var kind: PlanKind?
    private var signIn: SignIn?
    private var work: Task<Void, Never>?
    private let connectLogo = NSImageView()
    private let connectTile = NSView()
    private let connectTitle = Text.heading("")
    private let connectHelper = Text.wrapping("", size: 14, color: Theme.muted)
    private let userCode = Text.label("", size: 26, weight: .medium, color: Theme.ink)
    private let input = CodeField(placeholder: "", size: 14)
    private let note = Text.wrapping("", size: 12, color: Theme.faint)
    private let message = Text.wrapping("", size: 12, color: Theme.error)
    private let spinner = NSProgressIndicator()
    private let primary = PrimaryButton()
    private let cancelButton = LinkButton()

    init() {
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 580, height: 400),
            styleMask: [.titled, .closable, .fullSizeContentView],
            backing: .buffered, defer: false
        )
        // An empty unified toolbar makes the title bar Link's 52-point header,
        // with the window's buttons centered in it.
        window.toolbar = NSToolbar()
        window.toolbarStyle = .unified
        window.titlebarAppearsTransparent = true
        window.titlebarSeparatorStyle = .none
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
        cancel()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    private func build() {
        guard let content = window?.contentView else { return }
        for pane in [listPane, pickPane] {
            pane.orientation = .vertical
            pane.alignment = .leading
            pane.spacing = 0
        }
        pickPane.isHidden = true

        connectTile.wantsLayer = true
        connectTile.layer?.cornerRadius = 6
        connectTile.layer?.borderWidth = 1
        connectTile.layer?.borderColor = Theme.edge.cgColor
        connectTile.layer?.backgroundColor = Theme.page.cgColor
        connectLogo.contentTintColor = Theme.ink
        connectLogo.translatesAutoresizingMaskIntoConstraints = false
        connectTile.addSubview(connectLogo)
        NSLayoutConstraint.activate([
            connectTile.widthAnchor.constraint(equalToConstant: 48),
            connectTile.heightAnchor.constraint(equalToConstant: 48),
            connectLogo.centerXAnchor.constraint(equalTo: connectTile.centerXAnchor),
            connectLogo.centerYAnchor.constraint(equalTo: connectTile.centerYAnchor),
        ])
        for label in [connectHelper, note, message] { label.alignment = .center }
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
        for view in [connectTile, connectTitle, connectHelper, userCode, input, note, message, spinner, primary, cancelButton] as [NSView] {
            connectPane.addArrangedSubview(view)
        }
        connectPane.orientation = .vertical
        connectPane.alignment = .centerX
        connectPane.spacing = 12
        connectPane.setCustomSpacing(20, after: connectTile)
        connectPane.setCustomSpacing(8, after: connectTitle)
        connectPane.setCustomSpacing(24, after: connectHelper)
        connectPane.setCustomSpacing(8, after: primary)
        connectPane.isHidden = true

        let header = Header()
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.drawsBackground = false
        listPane.translatesAutoresizingMaskIntoConstraints = false
        scroll.documentView = listPane
        let fitList = scroll.heightAnchor.constraint(equalTo: listPane.heightAnchor)
        // Scroll rather than compressing quota captions and account controls.
        fitList.priority = .init(249)
        fitList.isActive = true
        let root = NSStackView(views: [scroll, pickPane, connectPane])
        root.orientation = .vertical
        root.alignment = .leading
        root.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(header)
        content.addSubview(root)
        NSLayoutConstraint.activate([
            content.widthAnchor.constraint(equalToConstant: 580),
            header.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            header.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            header.topAnchor.constraint(equalTo: content.topAnchor),
            root.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 24),
            root.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -24),
            root.topAnchor.constraint(equalTo: header.bottomAnchor, constant: 28),
            root.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -24),
            scroll.widthAnchor.constraint(equalTo: root.widthAnchor),
            scroll.heightAnchor.constraint(lessThanOrEqualToConstant: (NSScreen.main?.visibleFrame.height ?? 800) * 0.68),
            listPane.leadingAnchor.constraint(equalTo: scroll.contentView.leadingAnchor),
            listPane.topAnchor.constraint(equalTo: scroll.contentView.topAnchor),
            listPane.widthAnchor.constraint(equalTo: scroll.contentView.widthAnchor),
            pickPane.widthAnchor.constraint(equalTo: root.widthAnchor),
            connectPane.widthAnchor.constraint(equalTo: root.widthAnchor),
        ])
        for view in [connectHelper, input, note, message, primary] as [NSView] {
            view.widthAnchor.constraint(equalTo: connectPane.widthAnchor).isActive = true
        }
    }

    /// Shows the window in front, with the plans on this Mac.
    func present(setup: LinkSetup? = nil) {
        // Untrusted links only present choices. Starting OAuth or a download
        // still takes a click in this window, and never replaces a pending flow.
        if setup == .chatgpt && !scroll.isHidden {
            showPlanPicker(chatGPTOnly: true)
        }
        loadModels(pickLocal: setup == .local)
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
        refreshLimitsIfNeeded(status)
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
        refreshLimitsIfNeeded(next)
        guard next != status || !shown else { return }
        let previous = status
        status = next
        if let next {
            if let previous, next.needsSignIn || (previous.paired && !next.paired)
                || next.device.id != previous.device.id || next.userEmail != previous.userEmail {
                stopSharing()
            } else if let name = sharing.resume(for: next) {
                do { try share(name, restoring: true) }
                catch { localError = error.localizedDescription }
            }
        }
        shown = true
        rebuildList()
    }

    // MARK: The list

    private func rebuildList() {
        for view in listPane.arrangedSubviews { view.removeFromSuperview() }
        let groups = status?.planGroups ?? []
        let chatGPT = groups.first { $0.group == .shareable }?.plans ?? []
        let otherGroups = groups.filter { $0.group != .shareable }
        let now = Date()

        add(Text.heading("Your Plans"), above: 0)
        if status?.hasRefreshablePlans == true {
            add(Text.label("Limits refresh automatically and are never shared via Dari Link.",
                           size: 12, weight: .regular, color: Theme.muted), above: 5)
            if let limitsError { add(Text.wrapping(limitsError, size: 12, color: Theme.warning), above: 6) }
        }
        for (group, accounts) in otherGroups {
            add(Text.label(group.rawValue, size: 13, weight: .medium, color: Theme.muted), above: 18)
            add(LinkList(rows: accounts.map { planRow($0, now: now) }), above: 8)
        }
        let addPlan = QuietLink("Add A Plan", symbol: "plus") { [weak self] in self?.showPlanPicker() }
        add(addPlan, above: otherGroups.isEmpty ? 6 : 10, fill: false)

        let modelError = localError ?? modelListError
        let showLocalModels = !localModels.isEmpty || modelError != nil
        if showLocalModels || !chatGPT.isEmpty {
            add(Text.heading("Shareable Models"), above: 26)
        }
        if showLocalModels {
            add(Text.label("Local Models", size: 13, weight: .medium, color: Theme.muted), above: 14)
            let installed = localModels.filter { $0.installed || $0.name == activeModel }
            if !installed.isEmpty {
                add(LinkList(rows: installed.map(modelRow)), above: 8)
            }
            if !localModels.isEmpty {
                let addModel = QuietLink("Add A Model", symbol: "plus") { [weak self] in self?.showModelPicker() }
                add(addModel, above: installed.isEmpty ? 6 : 10, fill: false)
            }
            if let modelError {
                add(Text.wrapping(modelError, size: 12, color: Theme.warning), above: 10)
                if localProcess == nil, sharing.enabled {
                    add(QuietLink("Disable Automatic Start", symbol: nil) { [weak self] in
                        self?.sharing.disable()
                        self?.rebuildList()
                    }, above: 8, fill: false)
                }
            }
        }

        if !chatGPT.isEmpty {
            add(Text.label("Sign in with ChatGPT", size: 13, weight: .medium, color: Theme.muted), above: 14)
            add(LinkList(rows: chatGPT.map { planRow($0, now: now, underChatGPT: true) }), above: 8)
        }

        add(Text.label("This Mac", size: 12, weight: .regular, color: Theme.faint), above: 24)
        add(LinkList(rows: [macRow(plans: groups.reduce(0) { $0 + $1.plans.count }, now: now)]), above: 8)

        // As Link's side: who is signed in, and Sign Out. Signed in with the
        // dari CLI, there is no pairing here to end.
        if let status, !status.needsSignIn, status.paired || status.userEmail?.isEmpty == false {
            let who = Text.label(status.userEmail ?? "", size: 12, weight: .regular, color: Theme.faint)
            who.lineBreakMode = .byTruncatingTail
            who.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            who.setContentHuggingPriority(.init(1), for: .horizontal)
            var views: [NSView] = [who]
            if status.paired {
                views.append(QuietLink("Sign Out", symbol: "rectangle.portrait.and.arrow.right") { [weak self] in self?.onSignOut?() })
            }
            let footer = NSStackView(views: views)
            footer.alignment = .centerY
            footer.distribution = .fill
            footer.edgeInsets = NSEdgeInsets(top: 0, left: 2, bottom: 0, right: 2)
            add(footer, above: 24)
        }
        if visibleModelPicker != nil {
            showModelPicker()
        } else if !scroll.isHidden {
            fit()
        }
    }

    private func refreshLimitsIfNeeded(_ snapshot: LinkStatus?) {
        let visible = window?.isVisible == true && window?.isMiniaturized == false && !scroll.isHidden
        guard limitRefresh.begin(visible: visible, status: snapshot) else { return }
        Task {
            let previous = limitsError
            do {
                _ = try await DariCLI.run(["accounts", "limits"])
                limitsError = nil
            } catch {
                limitsError = "Couldn’t refresh limits. Showing saved readings."
            }
            limitRefresh.finish()
            if previous != limitsError { rebuildList() }
            onChange?()
        }
    }

    private func planRow(_ plan: LinkStatus.Plan, now: Date, underChatGPT: Bool = false) -> NSView {
        let logo = PlanLogo.image(plan.provider, size: 20)
        let held = plan.heldUntil(now: now)
        let used = plan.lastUsed.map { "Used " + Self.since($0, now: now) }
        var badges: [NSView] = []
        if plan.needsReconnect == true {
            badges.append(Badge("Sign In Again", .warning))
        } else if plan.provider == "openai_codex" && plan.signIn == nil {
            badges.append(Badge("Sign-In Unknown", .neutral))
        } else if held != nil {
            badges.append(Badge("At Limit", .warning))
        }
        let remove = IconButton(symbol: "trash", label: "Remove \(plan.title)") { [weak self] in self?.remove(plan) }
        let row = linkRow(
            icon: rowIcon(logo: logo, label: plan.providerName),
            title: underChatGPT ? (plan.detail ?? "ChatGPT") : plan.providerName,
            badges: badges,
            detail: underChatGPT ? used : [plan.detail, used].compactMap { $0 }.joined(separator: " · "),
            trailing: [remove]
        )
        guard let limits = status?.localLimits?[plan.id], !limits.isEmpty else { return row }
        let stack = NSStackView(views: [row])
        stack.orientation = .vertical
        stack.alignment = .centerX
        stack.spacing = 12
        stack.setCustomSpacing(0, after: row)
        stack.edgeInsets.bottom = 14
        row.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
        for limit in limits {
            let view = limitView(limit)
            stack.addArrangedSubview(view)
            view.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -28).isActive = true
        }
        return stack
    }

    private func limitView(_ limit: LinkStatus.Limit) -> NSView {
        guard let left = limit.percentLeft, let label = limit.label, let reset = limit.reset else {
            return Text.wrapping(limit.detail ?? "Usage unavailable", size: 12, color: Theme.muted)
        }
        let color = limit.freshness != "fresh" ? Theme.faint : left <= 10 ? Theme.warning : Theme.mint
        let title = Text.label(label == "5 Hour" ? "5-Hour Session" : label, size: 13, weight: .medium, color: Theme.ink)
        title.lineBreakMode = .byTruncatingTail
        title.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let value = Text.label("\(left.formatted())% left", size: 13, weight: .semibold,
                               color: left == 0 ? Theme.error : Theme.ink)
        let heading = NSStackView(views: [title, NSView(), value])
        let bar = QuotaBar(label: label, left: left, even: limit.evenLeft, color: color)
        let resetText = Text.label("Resets in \(reset)", size: 12, weight: .regular, color: Theme.muted)
        let footer = NSStackView(views: [resetText, NSView()])
        if let even = limit.evenLeft {
            footer.addArrangedSubview(Text.label("Even pace: \(Int(even.rounded()))% left", size: 12,
                                                 weight: .regular, color: Theme.muted))
        } else if let detail = limit.detail {
            footer.addArrangedSubview(Text.label(detail, size: 12, weight: .regular,
                                                 color: limit.freshness == "fresh" ? Theme.muted : Theme.warning))
        }
        let stack = NSStackView(views: [heading, bar, footer])
        stack.orientation = .vertical
        stack.spacing = 2
        for view in stack.arrangedSubviews { view.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true }
        return stack
    }

    /// This Mac: whether apps reach it, and what it is serving.
    private func macRow(plans: Int, now: Date) -> NSView {
        let icon = rowIcon(logo: nil, symbol: "laptopcomputer", label: nil)
        let name = status?.device.name ?? Host.current().localizedName ?? "This Mac"
        guard let status, !status.needsSignIn else {
            return linkRow(icon: icon, title: name, detail: "Sign in to share eligible plans or local models.",
                           trailing: [RowButton("Sign In", filled: true) { [weak self] in self?.onSignIn?() }])
        }
        let serving = status.serving
        let detail = if let active = serving?.active, active > 0 {
            "Serving \(active) \(active == 1 ? "request" : "requests")"
        } else if let last = serving?.last {
            "Last served " + Self.since(last, now: now)
        } else {
            "\(plans) \(plans == 1 ? "plan" : "plans")"
        }
        let badge = switch status.state {
        case .online: Badge("Online", .ok)
        case .connecting: Badge("Connecting", .neutral)
        case .paused: Badge("Paused", .neutral)
        case .off: Badge("Offline", .warning)
        }
        return linkRow(icon: icon, title: name, detail: detail, trailing: [badge])
    }

    /// "5 minutes ago".
    private static func since(_ date: Date, now: Date) -> String {
        if now.timeIntervalSince(date) < 60 { return "just now" }
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .full
        return formatter.localizedString(for: date, relativeTo: now)
    }

    private func add(_ view: NSView, above: CGFloat, fill: Bool = true, to pane: NSStackView? = nil) {
        let pane = pane ?? listPane
        if let last = pane.arrangedSubviews.last { pane.setCustomSpacing(above, after: last) }
        pane.addArrangedSubview(view)
        if fill { view.widthAnchor.constraint(equalTo: pane.widthAnchor).isActive = true }
    }

    // MARK: Local Models

    private func loadModels(pickLocal: Bool = false) {
        Task {
            await refreshModels()
            rebuildList()
            if pickLocal && !scroll.isHidden && !localModels.isEmpty && !localModels.contains(where: { $0.installed }) {
                showModelPicker()
            }
        }
    }

    private func refreshModels() async {
        do {
            let data = try await DariCLI.run(["local", "options"])
            localModels = try JSONDecoder().decode([LocalModel].self, from: data)
            modelListError = nil
        } catch {
            modelListError = error.localizedDescription
        }
    }

    private func showModelPicker() {
        // A status poll can change usage or serving counts mid-click. Keep
        // the picker controls in place unless their own inputs changed.
        let picker = ModelPickerState(models: localModels, active: activeModel, ready: ready,
                                      stopping: stopping, signedIn: status?.needsSignIn == false, error: modelListError)
        guard picker != visibleModelPicker else { return }
        visibleModelPicker = picker
        let rows = picker.models.map { model in
            let active = activeModel == model.name
            var detail = "\(model.minimumGB) GB RAM minimum"
            if !model.installed && !active { detail += " · \(model.downloadGB.formatted()) GB download" }
            if model.limit > 0 { detail += " · \(model.limit / 1024)K context" }
            let action: NSView
            if active {
                action = Badge(stopping ? "Stopping…" : ready ? "Running" : "Preparing…", ready && !stopping ? .ok : .neutral)
            } else if model.installed {
                action = Badge("Installed", .neutral)
            } else if model.limit == 0 {
                action = Badge("Not Enough Memory", .warning)
            } else if activeModel != nil {
                action = Badge("Available", .neutral)
            } else {
                action = RowButton(picker.signedIn ? "Download & Enable" : "Sign In") { [weak self] in
                    self?.showList()
                    self?.enableModel(model.name)
                }
            }
            return linkRow(icon: rowIcon(logo: nil, symbol: "cpu", label: nil), title: model.title,
                           detail: detail, trailing: [action])
        }
        showPicker("Add A Model") {
            if !rows.isEmpty { add(LinkList(rows: rows), above: 20, to: pickPane) }
            if let modelListError {
                add(Text.wrapping(modelListError, size: 12, color: Theme.warning), above: 12, to: pickPane)
            } else if rows.isEmpty {
                add(Text.wrapping("No local models are available on this Mac.", size: 12, color: Theme.muted), above: 12, to: pickPane)
            } else if activeModel != nil && localModels.contains(where: { !$0.installed && $0.limit > 0 && $0.name != activeModel }) {
                add(Text.wrapping("Turn off the current model in Local Models before enabling another.",
                                  size: 12, color: Theme.muted), above: 12, to: pickPane)
            }
        }
    }

    private func modelRow(_ model: LocalModel) -> NSView {
        let active = activeModel == model.name
        let detail = active ? (stopping ? "Stopping…" : ready ? "Running on this Mac" : "Preparing model…") : "On this Mac"
        var actions: [NSView] = []
        if active || status?.needsSignIn == false {
            let toggle = NSSwitch()
            toggle.controlSize = .small
            toggle.identifier = NSUserInterfaceItemIdentifier(model.name)
            toggle.setAccessibilityLabel("Enable \(model.title) for Dari Link")
            toggle.state = active && !stopping ? .on : .off
            toggle.isEnabled = !stopping && (active || activeModel == nil)
            toggle.toolTip = toggle.isEnabled ? "Run \(model.title) for approved apps" : "Turn off the current model first"
            toggle.target = self
            toggle.action = #selector(toggleModel(_:))
            actions.append(toggle)
        } else if activeModel == nil {
            actions.append(QuietLink("Sign In", symbol: nil) { [weak self] in self?.onSignIn?() })
        }
        return linkRow(icon: rowIcon(logo: nil, symbol: "cpu", label: nil), title: model.title,
                       detail: detail, trailing: actions)
    }

    @objc private func toggleModel(_ sender: NSSwitch) {
        guard let name = sender.identifier?.rawValue else { return }
        if sender.state == .on { enableModel(name) }
        else if name == activeModel { stopSharing() }
    }

    private func enableModel(_ name: String) {
        guard localProcess == nil else { return }
        guard status?.needsSignIn == false else { onSignIn?(); return }
        sharing.disable()
        do { try share(name) }
        catch { localError = error.localizedDescription; rebuildList() }
    }

    private func share(_ name: String, restoring: Bool = false) throws {
        let child = Process()
        child.executableURL = DariCLI.executable
        child.environment = ProcessInfo.processInfo.environment.merging(["PATH": "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"]) { _, path in path }
        child.arguments = ["local", "share", name, restoring ? "--pull-runtime" : "--pull"]
        child.standardInput = Pipe()
        let output = Pipe()
        child.standardOutput = output
        let errors = Pipe()
        child.standardError = errors
        try child.run()
        activeModel = name
        localError = nil
        localProcess = child
        rebuildList()
        DispatchQueue.global().async {
            let signal = Data("ready\n".utf8)
            guard output.fileHandleForReading.readData(ofLength: signal.count) == signal else { return }
            DispatchQueue.main.async {
                guard self.localProcess === child, !self.stopping else { return }
                if let status = self.status { self.sharing.enable(name, for: status) }
                self.ready = true
                self.loadModels()
                self.rebuildList()
            }
        }
        DispatchQueue.global().async {
            let process = child
            let handle = errors.fileHandleForReading
            while true {
                let data = handle.availableData
                if data.isEmpty { break }
                let message = String(decoding: data.suffix(160), as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
                DispatchQueue.main.async {
                    guard self.localProcess === child, !self.stopping, !self.ready else { return }
                    self.lastMessage = message
                }
            }
            process.waitUntilExit()
            Task { @MainActor in
                guard self.localProcess === process else { return }
                if !self.stopping {
                    self.localError = self.lastMessage ?? "Could not share this model."
                }
                // Keep the current row until the download state is known, even
                // if sharing exited before becoming ready.
                self.stopping = true
                self.rebuildList()
                await self.refreshModels()
                self.lastMessage = nil
                self.ready = false
                self.stopping = false
                self.activeModel = nil
                self.localProcess = nil
                self.rebuildList()
            }
        }
    }

    private func stopSharing() {
        sharing.disable()
        guard localProcess != nil, !stopping else { return }
        (localProcess?.standardInput as? Pipe)?.fileHandleForWriting.closeFile()
        stopping = true
        rebuildList()
    }

    // MARK: Add A Plan

    private func planChoice(_ kind: PlanKind) -> NSView {
        let title = kind == .chatGPT ? "Sign in with ChatGPT" : kind.name
        let chevron = NSImageView(image: NSImage(systemSymbolName: "chevron.right", accessibilityDescription: nil)!
            .withSymbolConfiguration(.init(pointSize: 11, weight: .medium))!)
        chevron.contentTintColor = Theme.faint
        let row = linkRow(icon: rowIcon(logo: PlanLogo.image(kind.provider, size: 20), label: title),
                          title: title, detail: kind.detail, trailing: [chevron])
        row.edgeInsets.right = 14
        return PickRow(row, label: "\(title). \(kind.detail)") { [weak self] in self?.connect(kind) }
    }

    private func showPlanPicker(chatGPTOnly: Bool = false) {
        showPicker(chatGPTOnly ? "Share via Dari Link" : "Add A Plan") {
            if !chatGPTOnly { pickerLabel("Share via Dari Link") }
            add(LinkList(rows: [planChoice(.chatGPT)]), above: 8, to: pickPane)
            if !chatGPTOnly {
                pickerLabel("This Mac Only")
                add(LinkList(rows: PlanKind.localOnly.map(planChoice)), above: 8, to: pickPane)
            }
        }
    }

    private func pickerLabel(_ title: String) {
        add(Text.label(title, size: 13, weight: .medium, color: Theme.muted), above: 18, to: pickPane)
    }

    private func showPicker(_ title: String, content: () -> Void) {
        for view in pickPane.arrangedSubviews { view.removeFromSuperview() }
        add(Text.heading(title), above: 0, to: pickPane)
        content()
        let back = LinkButton()
        back.title = "Cancel"
        back.target = self
        back.action = #selector(cancel)
        let line = NSStackView(views: [back])
        line.alignment = .centerY
        add(line, above: 16, to: pickPane)
        scroll.isHidden = true
        connectPane.isHidden = true
        pickPane.isHidden = false
        fit()
    }

    /// Esc steps back to the list.
    override func cancelOperation(_: Any?) {
        guard scroll.isHidden else { return }
        cancel()
    }

    private func remove(_ plan: LinkStatus.Plan) {
        guard let window else { return }
        let alert = NSAlert()
        alert.messageText = "Remove \(plan.providerName)?"
        alert.informativeText = "\(plan.title) will be signed out on this Mac. Apps and the dari CLI stop using it. You can add it again any time."
        alert.addButton(withTitle: "Remove")
        alert.addButton(withTitle: "Cancel")
        alert.buttons.first?.hasDestructiveAction = true
        alert.beginSheetModal(for: window) { [weak self] answer in
            guard answer == .alertFirstButtonReturn else { return }
            Task { @MainActor in
                do {
                    try await DariCLI.disconnect(plan)
                } catch {
                    let failed = NSAlert()
                    failed.messageText = "Could Not Remove \(plan.providerName)"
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
        show(kind == .chatGPT ? .browser : .starting)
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
        connectLogo.image = PlanLogo.image(kind.provider, size: 24)
        connectLogo.setAccessibilityLabel(kind.name)
        connectTile.isHidden = connectLogo.image == nil
        connectTitle.attributedStringValue = Text.heading(kind == .chatGPT ? "Sign in with ChatGPT" : "Add \(kind.name)").attributedStringValue
        switch step {
        case .starting:
            connectHelper.stringValue = "Starting the sign-in."
        case .browser:
            connectHelper.stringValue = "Sign in to \(kind.name) in your browser. Then return to Dari Link to approve the app."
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
        scroll.isHidden = true
        pickPane.isHidden = true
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
        visibleModelPicker = nil
        spin(false)
        connectPane.isHidden = true
        pickPane.isHidden = true
        scroll.isHidden = false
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
