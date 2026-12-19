import Foundation

/// `app.info`, and in hob apps `app.appearance` and `app.setAppearance`: which app, device
/// and person a hob page runs for, and the hob app's appearance.
@MainActor
final class AppInfoBridge: BridgeCapability {
    struct Person: Equatable, Sendable {
        var id: Int
        var name: String
    }

    let name = "app"
    let methods: [String]
    private let deviceName: () -> String?
    private let person: () async -> Person?
    /// The hob app's appearance. Nil in the Hobwork app, which has none, so `has` leaves the
    /// methods out there.
    private let appearance: HobAppearanceSetting?
    /// Opens the Keys screen. Nil where there is none (the hob apps), so `has` leaves
    /// `openKeys` out there.
    private let openKeys: (() -> Void)?

    /// `deviceName` is the name hobs use for this device, `person` its owner on the host.
    init(
        deviceName: @escaping () -> String?,
        person: @escaping () async -> Person?,
        appearance: HobAppearanceSetting? = nil,
        openKeys: (() -> Void)? = nil
    ) {
        self.deviceName = deviceName
        self.person = person
        self.appearance = appearance
        self.openKeys = openKeys
        methods = (appearance == nil ? ["info"] : ["info", "appearance", "setAppearance"]) + (openKeys == nil ? [] : ["openKeys"])
    }

    /// `0.1.0 (202612170000)`, from the running app's Info.plist (the Hobwork app or a hob app).
    nonisolated static var appVersion: String {
        let info = Bundle.main.infoDictionary
        let version = info?["CFBundleShortVersionString"] as? String ?? "0"
        let build = info?["CFBundleVersion"] as? String ?? "0"
        return "\(version) (\(build))"
    }

    func call(_ method: String, args: JSONValue, context: BridgeContext) async throws -> JSONValue {
        switch method {
        case "openKeys":
            guard let openKeys else { throw BridgeError.unavailable("This app has no app.openKeys") }
            openKeys()
            return .null
        case "appearance":
            guard let appearance else { throw BridgeError.unavailable("This app has no app.appearance") }
            return .object(["mode": .string(appearance.mode.rawValue)])
        case "setAppearance":
            guard let appearance else { throw BridgeError.unavailable("This app has no app.setAppearance") }
            let raw = try args.requiredString("mode")
            guard let mode = HobAppearance(rawValue: raw) else {
                throw BridgeError.failed("mode must be system, light or dark")
            }
            appearance.mode = mode
            return .null
        default:
            break
        }
        let person = await person()
        return .object([
            "platform": .string(Hello.platform),
            "appVersion": .string(Self.appVersion),
            "bridgeVersion": .number(Double(BridgeRouter.version)),
            "hob": .string(context.origin.hob),
            "branch": context.origin.branch.map(JSONValue.string) ?? .null,
            "device": deviceName().map { .object(["name": .string($0)]) } ?? .null,
            "person": person.map { .object(["id": .number(Double($0.id)), "name": .string($0.name)]) } ?? .null,
        ])
    }
}
