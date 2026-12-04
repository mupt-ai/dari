import DariCore
import Foundation
import Testing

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
     "plans":[{"id":"p1","provider":"openai_codex","name":"","label":null}],"serving":{"active":0}}
    """
    let status = try JSONDecoder().decode(LinkStatus.self, from: Data(json.utf8))
    #expect(status.state == .online && status.isSetUp)
    #expect(status.plans.map(\.title) == ["ChatGPT"])
}

// "Sign In" opens Dari Link's device sign-in with the app's state.
@Test func signInOpensDariLink() {
    #expect(signInURL(base: "https://routing.dari.dev/", state: "s123").absoluteString
        == "https://routing.dari.dev/v1/link/devices/connect?state=s123")
}
