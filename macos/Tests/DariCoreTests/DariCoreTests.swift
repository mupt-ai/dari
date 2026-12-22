import DariCore
import Foundation
import Testing

@Test func setupLinksOnlySelectTheTwoLocalChoices() {
    #expect(LinkSetup(rawValue: "dari://setup/chatgpt") == .chatgpt)
    #expect(LinkSetup(rawValue: "dari://setup/local") == .local)
    for suffix in ["codex", "local?model=auto", "chatgpt?url=https://other.example", "chatgpt#token"] {
        #expect(LinkSetup(rawValue: "dari://setup/" + suffix) == nil)
    }
}

// Any web page can open a dari:// link, so a pairing link may name only
// Dari's own services; anything else pairs with the default one.
@Test func pairLinksPairOnlyWithDari() throws {
    let link = try #require(PairLink(URL(string: "dari://pair?code=K7Q-4XP&url=https://routing.dari.dev")!))
    #expect(link == PairLink(code: "K7Q-4XP", url: "https://routing.dari.dev"))
    for other in ["https://evil.example", "http://routing.dari.dev", "https://dari.dev.evil.example"] {
        #expect(PairLink(URL(string: "dari://pair?code=K7Q-4XP&url=\(other)")!)?.url == nil)
    }
    #expect(PairLink(URL(string: "dari://pair?code=K7Q-4XP&state=abc")!)?.state == "abc")
    #expect(PairLink(URL(string: "dari://pair")!) == nil)
    #expect(PairLink(URL(string: "https://dari.dev/pair?code=K7Q-4XP")!) == nil)
}

// The menu reads `dari link status --json` as the CLI writes it.
@Test func statusFromTheCLI() throws {
    let json = """
    {"paired":true,"signed_in":false,"paused":false,"gateway":"running","relay":"connected",
     "user_email":"ada@example.com","device":{"id":"gw_1","name":"Ada's MacBook"},
     "add_plan_url":"https://routing.dari.dev/v1/link/connections/add",
     "local_limits":{"p1":[{"label":"Weekly","percent_left":75,"even_left":50},{"label":"Claude Fable Weekly","percent_left":0},{"detail":"Plan held for 1h"}]},
     "plans":[{"id":"p1","provider":"openai_codex","name":"","label":null}],"serving":{"active":0}}
    """
    let status = try JSONDecoder().decode(LinkStatus.self, from: Data(json.utf8))
    #expect(status.state == .online && status.isSetUp && !status.needsSignIn)
    let limits = try #require(status.localLimits?["p1"])
    #expect(limits.map(\.percentLeft) == [75, 0, nil])
    #expect(limits.map(\.evenLeft) == [50, nil, nil])
    #expect(status.plans.map(\.title) == ["ChatGPT"])
    #expect(status.hasRefreshablePlans) // Legacy gateway: sign_in is absent, not an explicit ChatGPT sign-in.
}

// A Mac signed out of Dari stays signed out while the dari CLI is signed in:
// the relay turns its gateway away, and the app offers Sign In again.
@Test func aMacDariTurnedAwayNeedsSignIn() throws {
    func status(_ fields: String) throws -> LinkStatus {
        let json = "{\(fields),\"device\":{\"id\":\"gw_1\",\"name\":\"Mac\"},\"plans\":[]}"
        return try JSONDecoder().decode(LinkStatus.self, from: Data(json.utf8))
    }
    let signedIn = #""paired":false,"signed_in":true,"paused":false,"gateway":"running""#
    #expect(try status(signedIn + #","relay":"refused""#).needsSignIn)
    #expect(try !status(signedIn + #","relay":"connecting""#).needsSignIn)
    // "off" is also a status that could not be read, or a paused Mac.
    #expect(try !status(signedIn + #","relay":"off""#).needsSignIn)
    #expect(try status(#""paired":true,"signed_in":false,"paused":false,"gateway":"running","relay":"refused""#).needsSignIn)
    #expect(try status(#""paired":false,"signed_in":false,"paused":false,"gateway":"stopped","relay":"off""#).needsSignIn)
}

// "Sign In" opens Dari Link's device sign-in with the app's state.
@Test func signInOpensDariLink() {
    #expect(signInURL(base: "https://routing.dari.dev/", state: "s123").absoluteString
        == "https://routing.dari.dev/v1/link/devices/connect?state=s123")
}

// A plan shows as what it is, never as the gateway's credential name.
@Test func plansAreNamedForTheirProvider() throws {
    func plan(_ provider: String, name: String?, label: String?, email: String? = nil) -> LinkStatus.Plan {
        let json = #"{"id":"p","provider":"\#(provider)","name":\#(name.map { "\"\($0)\"" } ?? "null"),"label":\#(label.map { "\"\($0)\"" } ?? "null"),"account_email":\#(email.map { "\"\($0)\"" } ?? "null")}"#
        return try! JSONDecoder().decode(LinkStatus.Plan.self, from: Data(json.utf8))
    }
    #expect(plan("openai_codex", name: "OPENAI_CODEX_OAUTH_TOKEN", label: nil).title == "ChatGPT")
    #expect(plan("openai_codex", name: "OPENAI_CODEX_OAUTH_TOKEN", label: nil, email: "ada@example.com").title == "ChatGPT · ada@example.com")
    #expect(plan("openai_codex", name: "X", label: "Work", email: "ada@example.com").title == "ChatGPT · Work")
    #expect(plan("anthropic_claude_code", name: "ANTHROPIC_CLAUDE_CODE_OAUTH_TOKEN", label: "Work").title == "Claude · Work")
    #expect(plan("some_new_kind", name: "SOME_NEW_KIND_OAUTH_TOKEN", label: nil).title == "Some New Kind")
}

// The Dari window reads a started sign-in as `dari accounts subscription
// connect --start` prints it, and names each plan by label, else email.
@Test func signInsAndPlanNamesFromTheCLI() throws {
    let started = try JSONDecoder().decode(SignIn.self, from: Data("""
    {"session_token":"sess_1","authorization_url":"https://meta.example/device","user_code":"BLXG-CHNZ","input":"","note":""}
    """.utf8))
    #expect(started.userCode == "BLXG-CHNZ" && started.sessionToken == "sess_1" && !started.connected)
    #expect(try JSONDecoder().decode(SignIn.self, from: Data(#"{"status":"connected"}"#.utf8)).connected)
    let plan = try JSONDecoder().decode(LinkStatus.Plan.self, from: Data("""
    {"id":"p1","provider":"openai_codex","name":"OPENAI_CODEX_OAUTH_TOKEN","label":null,"account_email":"ada@example.com"}
    """.utf8))
    #expect(plan.providerName == "ChatGPT" && plan.detail == "ada@example.com" && plan.title == "ChatGPT · ada@example.com")
}

// The Dari window draws each kind of plan by its mark, which build.sh copies
// into the app from Resources/Plans.
@Test func everyPlanKindHasItsMark() {
    let marks = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        .appendingPathComponent("../../Resources/Plans").standardizedFileURL
    for kind in PlanKind.all {
        #expect(FileManager.default.fileExists(atPath: marks.appendingPathComponent(kind.provider + ".svg").path))
    }
}

@Test func planHoldsExpireIndependentlyOfUsage() throws {
    let json = #"{"id":"p1","provider":"anthropic_claude_code","unavailable_until":"2026-12-07T12:00:00.000Z","last_used_at":"2026-12-07T08:12:00.000Z"}"#
    let plan = try JSONDecoder().decode(LinkStatus.Plan.self, from: Data(json.utf8))
    let now = try #require(ISO8601DateFormatter().date(from: "2026-12-07T08:30:00Z"))
    #expect(plan.heldUntil(now: now) != nil)
    #expect(plan.heldUntil(now: now.addingTimeInterval(86400)) == nil)
    #expect(plan.lastUsed == ISO8601DateFormatter().date(from: "2026-12-07T08:12:00Z"))
}

// A `dari` installed outside the app follows the app's version up, never
// down, and a package manager's link is its own to update.
@Test func installedCLIFollowsTheAppUp() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("clisync-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    func dari(_ name: String, _ version: String) throws -> String {
        let path = dir.appendingPathComponent(name).path
        try "#!/bin/sh\necho dari \(version)\n".write(toFile: path, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: path)
        return path
    }
    let bundled = try dari("bundled", "1.0.420")
    let older = try dari("older", "1.0.415")
    let newer = try dari("newer", "1.0.421")
    let linked = dir.appendingPathComponent("linked").path
    try FileManager.default.createSymbolicLink(atPath: linked, withDestinationPath: try dari("cellar", "1.0.400"))

    let paths = [older, newer, linked, dir.appendingPathComponent("missing").path]
    let result = CLISync.update(bundled: URL(fileURLWithPath: bundled), version: "1.0.420", paths: paths)
    #expect(result.updated == [older])
    #expect(result.appBehind)
    #expect(!CLISync.update(bundled: URL(fileURLWithPath: bundled), version: "1.0.420", paths: [older, linked]).appBehind)
    #expect(try String(contentsOfFile: older, encoding: .utf8).contains("dari 1.0.420"))
    #expect(try String(contentsOfFile: newer, encoding: .utf8).contains("dari 1.0.421"))
    #expect(try String(contentsOfFile: linked, encoding: .utf8).contains("dari 1.0.400"))
    #expect(CLISync.update(bundled: URL(fileURLWithPath: bundled), version: "0.0.0-dev", paths: [newer]).updated.isEmpty)
}

@Test func cliVersionsCompareAsReleases() {
    #expect(CLISync.isOlder("1.0.415", than: "1.0.420"))
    #expect(CLISync.isOlder("1.0.99", than: "1.1.0"))
    #expect(!CLISync.isOlder("1.0.420", than: "1.0.420"))
    #expect(!CLISync.isOlder("dev", than: "1.0.420"))
    #expect(CLISync.version(fromOutput: "dari 1.0.420\n") == "1.0.420")
    #expect(CLISync.version(fromOutput: "something else") == nil)
}

@Test func sharingRequiresAnAvailableBoundChatGPTSignIn() throws {
    func groups(_ relay: String) throws -> [LinkStatus.PlanGroup: [String]] {
        let json = """
        {"paired":true,"signed_in":false,"paused":false,"gateway":"running","relay":"\(relay)",
         "device":{"id":"test","name":"Mac"},"plans":[
          {"id":"a","provider":"openai_codex","sign_in":"chatgpt","link_eligible":true,"needs_reconnect":false},
          {"id":"b","provider":"openai_codex","sign_in":"codex","link_eligible":true,"needs_reconnect":false},
          {"id":"c","provider":"openai_codex","sign_in":"chatgpt","link_eligible":false,"needs_reconnect":false},
          {"id":"d","provider":"openai_codex","sign_in":"chatgpt","link_eligible":true,"needs_reconnect":true},
          {"id":"e","provider":"openai_codex"},
          {"id":"f","provider":"openai_codex","sign_in":"chatgpt","link_eligible":true,"needs_reconnect":false,
           "unavailable_until":"2099-01-01T00:00:00Z"},
          {"id":"g","provider":"anthropic_claude_code"},
          {"id":"h","provider":"local"}]}
        """
        let status = try JSONDecoder().decode(LinkStatus.self, from: Data(json.utf8))
        #expect(status.plans.prefix(2).map(\.title) == ["Sign in with ChatGPT", "Codex"])
        return Dictionary(uniqueKeysWithValues: status.planGroups.map { ($0.group, $0.plans.map(\.id)) })
    }
    let online = try groups("connected")
    #expect(online[.shareable] == ["a"])
    #expect(online[.unavailable] == ["c", "d", "e", "f"])
    #expect(online[.localOnly] == ["b", "g"])
    #expect(try groups("off")[.shareable] == nil)
}

@Test func openAISignInsUseExplicitDistinctFlows() throws {
    let start = ["accounts", "subscription", "connect", "codex", "--start", "--sign-in"]
    #expect(PlanKind.chatGPT.startArguments == start + ["chatgpt"])
    let codex = try #require(PlanKind.localOnly.first { $0.provider == "openai_codex" })
    #expect(codex.startArguments == start + ["codex"])
    #expect(!PlanKind.localOnly.contains(.chatGPT))
}

@Test func providerRefreshOnlyWhileVisibleAndNeverOverlaps() throws {
    let json = """
    {"paired":false,"signed_in":false,"paused":false,"gateway":"running","relay":"off",
     "device":{"id":"test","name":"Mac"},"plans":[{"id":"a","provider":"openai_codex","sign_in":"codex"}]}
    """
    let status = try JSONDecoder().decode(LinkStatus.self, from: Data(json.utf8))
    let chatGPT = json.replacingOccurrences(of: "\"codex\"", with: "\"chatgpt\"")
    let unsupported = try JSONDecoder().decode(LinkStatus.self, from: Data(chatGPT.utf8))
    let now = Date()
    var refresh = LimitRefresh()
    let started = refresh.begin(visible: true, status: unsupported, now: now)
    #expect(!started)
    func begin(_ seconds: TimeInterval, visible: Bool = true) -> Bool {
        refresh.begin(visible: visible, status: status, now: now.addingTimeInterval(seconds))
    }
    #expect(!begin(0, visible: false))
    #expect(begin(0))
    #expect(!begin(55))
    #expect(!begin(65))
    refresh.finish()
    #expect(begin(66))
    refresh.finish()
    #expect(!begin(71))
    #expect(begin(126))
}
