import Foundation

/// The switch belongs to this Mac's Link setup, not the app version or
/// the lifetime of the CLI child. A cached download alone is never consent.
public final class LocalSharing {
    private let defaults: UserDefaults
    private let key = "LocalModelSharing"
    private var checked = false

    public init(defaults: UserDefaults = .standard) { self.defaults = defaults }

    public var enabled: Bool { defaults.dictionary(forKey: key) != nil }

    public func enable(_ model: String, for status: LinkStatus) {
        checked = true
        // Key-only CLI sign-ins have no account to bind a future start to.
        guard let email = status.userEmail, !email.isEmpty, !status.device.id.isEmpty else { return }
        defaults.set(["model": model, "device": status.device.id, "account": email], forKey: key)
    }

    public func disable() {
        checked = true
        defaults.removeObject(forKey: key)
    }

    /// Wait for the gateway. Never retry a failed start on every status poll.
    public func resume(for status: LinkStatus) -> String? {
        guard !checked else { return nil }
        if status.needsSignIn {
            disable()
            return nil
        }
        guard status.gateway == "running", !status.paused else { return nil }
        checked = true
        guard let saved = defaults.dictionary(forKey: key) as? [String: String] else { return nil }
        guard let email = status.userEmail, !email.isEmpty,
              saved["device"] == status.device.id, saved["account"] == email else {
            disable()
            return nil
        }
        return saved["model"]
    }
}
