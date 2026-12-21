import Foundation

/// What `dari link status --json` reports.
public struct LinkStatus: Decodable, Equatable {
    public struct Device: Decodable, Equatable {
        public let id: String
        public let name: String
    }

    public struct Plan: Decodable, Equatable {
        public let id: String
        public let provider: String
        public let name: String?
        public let label: String?
        public let accountEmail: String?
        public let signIn: String?
        public let linkEligible: Bool?
        public let needsReconnect: Bool?
        /// Set while the plan is held at its usage limit.
        public let unavailableUntil: String?
        /// The quota windows the plan last reported; nil from a gateway that
        /// does not report them.
        public let usage: [UsageWindow]?
        /// When `usage` was read; nil from a gateway that does not say.
        public let usageObservedAt: String?
        /// When it last served a request, to the minute.
        public let lastUsedAt: String?

        enum CodingKeys: String, CodingKey {
            case id, provider, name, label, usage
            case signIn = "sign_in"
            case linkEligible = "link_eligible"
            case needsReconnect = "needs_reconnect"
            case accountEmail = "account_email"
            case unavailableUntil = "unavailable_until"
            case usageObservedAt = "usage_observed_at"
            case lastUsedAt = "last_used_at"
        }

        /// How old a usage reading is before it says when it was read, as
        /// `dari accounts` and Dari Link's pages show it.
        public static let usageStaleAfter: TimeInterval = 15 * 60

        /// When its usage was read, while that reading is stale at `now`.
        public func staleUsageReadAt(now: Date = Date()) -> Date? {
            guard !windows(now: now).isEmpty, let read = parseDate(usageObservedAt) else { return nil }
            return now.timeIntervalSince(read) > Self.usageStaleAfter ? read : nil
        }

        /// Its most-used quota window that has not reset by `now`, as Link shows it.
        public func currentWindow(now: Date = Date()) -> UsageWindow? {
            (usage ?? []).filter { ($0.resets ?? .distantPast) > now }.max { $0.utilization < $1.utilization }
        }

        /// Its quota windows that have not reset by `now`, shortest first.
        public func windows(now: Date = Date()) -> [UsageWindow] {
            (usage ?? []).filter { ($0.resets ?? .distantPast) > now }.sorted { $0.minutes < $1.minutes }
        }

        /// When it comes back, while it is held at its usage limit.
        public func heldUntil(now: Date = Date()) -> Date? {
            parseDate(unavailableUntil).flatMap { $0 > now ? $0 : nil }
        }

        public var lastUsed: Date? { parseDate(lastUsedAt) }

        // A provider alone doesn't distinguish Codex from Sign in with ChatGPT.
        public var providerName: String {
            if provider == "openai_codex" {
                switch signIn {
                case "chatgpt": return "Sign in with ChatGPT"
                case "codex": return "Codex"
                default: return "ChatGPT"
                }
            }
            return PlanKind.all.first { $0.provider == provider }?.name
                ?? provider.split(separator: "_").map { $0.prefix(1).uppercased() + $0.dropFirst() }.joined(separator: " ")
        }

        /// Which one it is: the user's label, else the account's email.
        public var detail: String? { [label, accountEmail].compactMap { $0 }.first { !$0.isEmpty } }

        public var title: String { detail.map { "\(providerName) · \($0)" } ?? providerName }
    }

    /// A quota window a plan reported: a share of it used, and when it resets.
    public struct UsageWindow: Decodable, Equatable {
        public let modelFamily: String?
        public let minutes: Int
        /// Share used, 0 to 1.
        public let utilization: Double
        public let resetsAt: String

        enum CodingKeys: String, CodingKey {
            case minutes, utilization
            case modelFamily = "model_family"
            case resetsAt = "resets_at"
        }

        public var resets: Date? { parseDate(resetsAt) }

        public var percent: Int { Int((utilization * 100).rounded()) }

        /// What Link calls it: "5 Hour", "Weekly", "Claude Fable Weekly".
        public var label: String {
            let length = minutes == 10080 ? "Weekly"
                : minutes == 43200 ? "Monthly"
                : minutes % 1440 == 0 ? "\(minutes / 1440) Day"
                : minutes % 60 == 0 ? "\(minutes / 60) Hour"
                : "\(minutes) Minute"
            return modelFamily == "fable" ? "Claude Fable \(length)" : length
        }
    }

    /// What this Mac is serving: requests in flight, and when it last served one.
    public struct Serving: Decodable, Equatable {
        public let active: Int
        public let lastAt: String?

        enum CodingKeys: String, CodingKey {
            case active
            case lastAt = "last_at"
        }

        public var last: Date? { parseDate(lastAt) }
    }

    public let paired: Bool
    public let signedIn: Bool
    public let paused: Bool
    public let gateway: String
    public let relay: String
    public let userEmail: String?
    public let device: Device
    public let plans: [Plan]
    public let serving: Serving?

    enum CodingKeys: String, CodingKey {
        case paired, paused, gateway, relay, device, plans, serving
        case signedIn = "signed_in"
        case userEmail = "user_email"
    }

    /// Whether this Mac can serve Link at all: paired, or signed in with the CLI.
    public var isSetUp: Bool { paired || signedIn }

    /// Dari turned this Mac away: the relay ended its gateway's connection
    /// for good. The Mac was signed out of Dari, here or from Dari's
    /// connections page, and a sign-in with the dari CLI does not bring it back.
    public var refused: Bool { relay == "refused" }

    /// Whether "Sign In" is what this Mac needs before apps can reach it.
    public var needsSignIn: Bool { !isSetUp || refused }

    public enum PlanGroup: String, CaseIterable {
        case shareable = "Shareable via Dari Link"
        case unavailable = "Sharing Unavailable"
        case localOnly = "This Mac Only"
    }

    public var planGroups: [(group: PlanGroup, plans: [Plan])] {
        let subscriptions = plans.filter { $0.provider != "local" }
        let groups = Dictionary(grouping: subscriptions) { plan -> PlanGroup in
            guard plan.provider == "openai_codex", plan.signIn != "codex" else { return .localOnly }
            guard plan.signIn == "chatgpt", plan.linkEligible == true, plan.needsReconnect == false,
                  plan.unavailableUntil == nil, !needsSignIn, state == .online else { return .unavailable }
            return .shareable
        }
        return PlanGroup.allCases.compactMap { group in groups[group].map { (group, $0) } }
    }

    public enum State { case online, connecting, paused, off }

    public var state: State {
        if paused { return .paused }
        if gateway != "running" { return .off }
        switch relay {
        case "connected": return .online
        case "connecting": return .connecting
        default: return .off
        }
    }
}

public enum LinkSetup: String {
    case chatgpt = "dari://setup/chatgpt"
    case local = "dari://setup/local"
}

/// A sign-in choice, including the exact CLI arguments for the two OpenAI flows.
public struct PlanKind: Equatable {
    public let provider: String
    public let alias: String
    public let name: String
    public let detail: String
    public private(set) var signIn: String? = nil

    public var startArguments: [String] {
        var args = ["accounts", "subscription", "connect", alias, "--start"]
        if let signIn { args += ["--sign-in", signIn] }
        return args
    }

    public static let chatGPT = PlanKind(provider: "openai_codex", alias: "codex", name: "ChatGPT",
        detail: "Allow a supported app on this Mac to send requests directly to OpenAI.", signIn: "chatgpt")
    public static let localOnly = [
        PlanKind(provider: "openai_codex", alias: "codex", name: "Codex",
                 detail: "Codex CLI sign-in uses your ChatGPT plan. No Dari Link sharing.", signIn: "codex"),
        PlanKind(provider: "anthropic_claude_code", alias: "claude-code", name: "Claude", detail: "Anthropic"),
        PlanKind(provider: "xai_grok", alias: "grok", name: "Grok", detail: "xAI"),
        PlanKind(provider: "meta_muse", alias: "muse-code", name: "Muse", detail: "Meta"),
        PlanKind(provider: "opencode_go", alias: "opencode-go", name: "OpenCode Go", detail: "OpenCode"),
        PlanKind(provider: "vercel_token_pass", alias: "vercel-token-pass", name: "Token Pass", detail: "Vercel"),
    ]
    public static let all = [chatGPT] + localOnly
}

/// The gateway's times, as JavaScript writes them: with milliseconds, or without.
func parseDate(_ text: String?) -> Date? {
    guard let text else { return nil }
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let date = formatter.date(from: text) { return date }
    formatter.formatOptions = [.withInternetDateTime]
    return formatter.date(from: text)
}

/// What `dari accounts subscription connect --start` prints: a sign-in that started (the page to open,
/// and the code to enter there or what to bring back), or its status.
public struct SignIn: Decodable, Equatable {
    public let status: String?
    public let sessionToken: String?
    public let authorizationUrl: String?
    public let userCode: String?
    /// What the page gives to bring back: "code", "key", or nothing.
    public let input: String?
    public let note: String?

    enum CodingKeys: String, CodingKey {
        case status, input, note
        case sessionToken = "session_token"
        case authorizationUrl = "authorization_url"
        case userCode = "user_code"
    }

    public var connected: Bool { status == "connected" }
}

/// Runs the `dari` CLI bundled in the app.
public enum DariCLI {
    public struct Failure: LocalizedError {
        let message: String
        public var errorDescription: String? { message }
    }

    /// Where a `dari` installed on this Mac outside the app may be.
    public static var installedPaths: [String] {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        return ["/usr/local/bin/dari", "/opt/homebrew/bin/dari", home + "/.local/bin/dari"]
    }

    /// The bundled binary, else one installed on this Mac (for `swift run`).
    public static var executable: URL? {
        if let bundled = Bundle.main.url(forResource: "dari", withExtension: nil) {
            return bundled
        }
        for path in installedPaths where FileManager.default.isExecutableFile(atPath: path) {
            return URL(fileURLWithPath: path)
        }
        return nil
    }

    /// Runs `dari args…` off the main thread and returns its standard output.
    /// Cancelling the task stops the command.
    public static func run(_ args: [String]) async throws -> Data {
        guard let executable else { throw Failure(message: "Dari is missing from this app. Reinstall Dari.") }
        let process = Process()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                process.executableURL = executable
                process.arguments = args
                var environment = ProcessInfo.processInfo.environment
                // Apps start with a bare PATH; the gateway it starts gets the usual one.
                environment["PATH"] = "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
                // The menu bar app manages this computer, never a remote gateway.
                environment.removeValue(forKey: "DARI_GATEWAY_URL")
                process.environment = environment
                let stdout = Pipe()
                let stderr = Pipe()
                process.standardOutput = stdout
                process.standardError = stderr
                process.standardInput = FileHandle.nullDevice
                process.terminationHandler = { process in
                    let out = stdout.fileHandleForReading.readDataToEndOfFile()
                    let err = stderr.fileHandleForReading.readDataToEndOfFile()
                    if process.terminationStatus == 0 {
                        continuation.resume(returning: out)
                    } else if process.terminationReason == .uncaughtSignal {
                        continuation.resume(throwing: CancellationError())
                    } else {
                        let text = String(decoding: err, as: UTF8.self)
                            .split(separator: "\n").last.map(String.init) ?? "Dari stopped unexpectedly."
                        continuation.resume(throwing: Failure(message: friendly(text)))
                    }
                }
                do {
                    try process.run()
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        } onCancel: {
            if process.isRunning { process.terminate() }
        }
    }

    /// Starts a plan's sign-in on this Mac. Sign in with ChatGPT returns to
    /// this Mac, so its call lasts until the browser comes back, connected.
    public static func connect(_ kind: PlanKind) async throws -> SignIn {
        let result = try JSONDecoder().decode(SignIn.self, from: try await run(kind.startArguments))
        // Never present a device code in place of the requested browser callback.
        if kind == .chatGPT && !result.connected {
            throw Failure(message: "Sign in with ChatGPT is unavailable. Update Dari and try again.")
        }
        return result
    }

    /// Asks whether a started sign-in has finished, handing over what its page gave.
    public static func finish(_ kind: PlanKind, session: String, code: String? = nil) async throws -> SignIn {
        var args = ["accounts", "subscription", "connect", kind.alias, "--session", session]
        if let code { args += ["--code", code] }
        return try JSONDecoder().decode(SignIn.self, from: try await run(args))
    }

    /// Removes a plan from this Mac.
    public static func disconnect(_ plan: LinkStatus.Plan) async throws {
        _ = try await run(["accounts", "subscription", "disconnect", plan.name ?? ""])
    }

    public static func status() async throws -> LinkStatus {
        try JSONDecoder().decode(LinkStatus.self, from: try await run(["link", "status", "--json"]))
    }

    /// The CLI's error, capitalized as a sentence.
    static func friendly(_ text: String) -> String {
        var message = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if message.hasPrefix("Error: ") { message.removeFirst(7) }
        guard let first = message.first else { return message }
        message = first.uppercased() + message.dropFirst()
        return message.hasSuffix(".") ? message : message + "."
    }
}

/// A `dari://pair?code=…&url=…&state=…` link from Dari Link: the popup's, or
/// the browser handing back after "Sign In" in the app, with the app's state.
public struct PairLink: Equatable {
    public let code: String
    public let url: String?
    public let state: String?

    public init(code: String, url: String?, state: String? = nil) {
        self.code = code
        self.url = url
        self.state = state
    }

    public init?(_ url: URL) {
        guard url.scheme == "dari", url.host == "pair",
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
              let code = items.first(where: { $0.name == "code" })?.value, !code.isEmpty
        else { return nil }
        self.code = code
        state = items.first(where: { $0.name == "state" })?.value
        let base = items.first(where: { $0.name == "url" })?.value
        // Only Dari's own services: any page can open a dari:// link, and a
        // pairing elsewhere would hand this Mac's plans to that host.
        if let base, Self.isDari(base) {
            self.url = base
        } else {
            self.url = nil
        }
    }

    /// Whether `base` is one of Dari's own services, over https.
    public static func isDari(_ base: String) -> Bool {
        guard let parsed = URL(string: base), parsed.scheme == "https", let host = parsed.host else { return false }
        return host == "dari.dev" || host.hasSuffix(".dari.dev")
    }
}

/// Where "Sign In" sends the browser: Dari Link on `base`, which signs the
/// user in and hands this Mac a pairing code with `state`.
public func signInURL(base: String, state: String) -> URL {
    var components = URLComponents(string: base.hasSuffix("/") ? String(base.dropLast()) : base)!
    components.path += "/v1/link/devices/connect"
    components.queryItems = [URLQueryItem(name: "state", value: state)]
    return components.url!
}
