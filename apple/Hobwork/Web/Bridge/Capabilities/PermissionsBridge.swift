import Foundation

/// `permissions` for hob pages: what the system lets Hobwork do (`status`), the system
/// question where there is one (`request`) and the app's page in the Settings app
/// (`openSettings`). The system asks the person itself, so there is no per-hob question.
@MainActor
final class PermissionsBridge: BridgeCapability {
    let name = "permissions"
    let methods = ["status", "request", "openSettings"]
    private let source: any PermissionSource

    init(source: any PermissionSource) {
        self.source = source
    }

    func call(_ method: String, args: JSONValue, context: BridgeContext) async throws -> JSONValue {
        switch method {
        case "status":
            var result: [String: JSONValue] = [:]
            for (name, state) in await source.all() { result[name.rawValue] = .string(state.rawValue) }
            return .object(result)
        case "request":
            let raw = try args.requiredString("name")
            guard let name = PermissionName(rawValue: raw) else { throw BridgeError.failed("Unknown permission \(raw)") }
            return .string(await source.request(name).rawValue)
        default:
            source.openSettings()
            return .null
        }
    }
}
