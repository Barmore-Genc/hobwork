/// `shortcuts` for a hob app: the page lists its quick actions and the app offers each to Siri
/// and the Shortcuts app ("Open <title> in <app name>"). A page can only set its own hob's list.
@MainActor
final class ShortcutsBridge: BridgeCapability {
    let name = "shortcuts"
    let methods = ["set"]
    private let hob: String
    private let file: SharedFile<[HobShortcut]>
    private let changed: () -> Void

    init(hob: String, file: SharedFile<[HobShortcut]>? = nil, changed: @escaping () -> Void) {
        self.hob = hob
        self.file = file ?? HobShortcutList.file(hob: hob)
        self.changed = changed
    }

    func call(_ method: String, args: JSONValue, context: BridgeContext) async throws -> JSONValue {
        guard context.origin.hob == hob else { throw BridgeError.failed("Another hob's shortcuts cannot be changed") }
        let list = try HobShortcutList.parse(args["shortcuts"])
        if file.read() != list {
            file.update { $0 = list }
            changed()
        }
        return .null
    }
}
