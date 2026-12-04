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

        enum CodingKeys: String, CodingKey {
            case id, provider, name, label
            case accountEmail = "account_email"
        }

        /// What the menu calls it, as `dari accounts` does: the plan, then the
        /// user's label, else the account's email ("ChatGPT · ada@example.com").
        /// `name` is the gateway's credential name, such as
        /// `OPENAI_CODEX_OAUTH_TOKEN`, which is never shown.
        /// The plan's kind as people call it: "ChatGPT".
        public var providerName: String {
            Plan.providerNames[provider]
                ?? provider.split(separator: "_").map { $0.prefix(1).uppercased() + $0.dropFirst() }.joined(separator: " ")
        }

        public var title: String {
            let plan = providerName
            let detail = [label, accountEmail].compactMap { $0 }.first { !$0.isEmpty }
            return detail.map { "\(plan) · \($0)" } ?? plan
        }

        static let providerNames = [
            "anthropic_claude_code": "Claude",
            "openai_codex": "ChatGPT",
            "xai_grok": "Grok",
            "meta_muse": "Muse",
            "opencode_go": "OpenCode Go",
            "vercel_token_pass": "Token Pass",
        ]
    }

    public let paired: Bool
    public let signedIn: Bool
    public let paused: Bool
    public let gateway: String
    public let relay: String
    public let userEmail: String?
    public let device: Device
    public let addPlanUrl: String
    public let plans: [Plan]

    enum CodingKeys: String, CodingKey {
        case paired, paused, gateway, relay, device, plans
        case signedIn = "signed_in"
        case userEmail = "user_email"
        case addPlanUrl = "add_plan_url"
    }

    /// Whether this Mac can serve Link at all: paired, or signed in with the CLI.
    public var isSetUp: Bool { paired || signedIn }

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

/// Runs the `dari` CLI bundled in the app.
public enum DariCLI {
    public struct Failure: LocalizedError {
        let message: String
        public var errorDescription: String? { message }
    }

    /// The bundled binary, else one installed on this Mac (for `swift run`).
    static var executable: URL? {
        if let bundled = Bundle.main.url(forResource: "dari", withExtension: nil) {
            return bundled
        }
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        for path in ["/usr/local/bin/dari", "/opt/homebrew/bin/dari", home + "/.local/bin/dari"]
        where FileManager.default.isExecutableFile(atPath: path) {
            return URL(fileURLWithPath: path)
        }
        return nil
    }

    /// Runs `dari args…` off the main thread and returns its standard output.
    public static func run(_ args: [String]) async throws -> Data {
        guard let executable else { throw Failure(message: "Dari is missing from this app. Reinstall Dari.") }
        return try await withCheckedThrowingContinuation { continuation in
            let process = Process()
            process.executableURL = executable
            process.arguments = args
            var environment = ProcessInfo.processInfo.environment
            // Apps start with a bare PATH; the gateway it starts gets the usual one.
            environment["PATH"] = "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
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
