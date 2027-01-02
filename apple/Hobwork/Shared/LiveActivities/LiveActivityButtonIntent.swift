import AppIntents
import Foundation

/// The button of a hob's Live Activity. Part of the app and the widget extension, as Apple
/// requires for Live Activity buttons; iOS runs it in the app. The host runs the hob's route
/// for the button when it gets the `action` event.
struct LiveActivityButtonIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "Live Activity Button"
    static let isDiscoverable = false

    @Parameter(title: "Activity")
    var id: String

    /// The button beside the first one.
    @Parameter(title: "Second button", default: false)
    var second: Bool

    @Parameter(title: "Button")
    var button: String?

    init() {}

    init(id: String, second: Bool = false, button: String? = nil) {
        self.id = id
        self.second = second
        self.button = button
    }

    func perform() async throws -> some IntentResult {
        await LiveActivityEvents.action(id: id, second: second, button: button)
        return .result()
    }
}

/// A button whose hob asked for the app to open, at the activity's page.
struct LiveActivityOpenButtonIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "Live Activity Button"
    static let isDiscoverable = false
    static let supportedModes: IntentModes = .foreground(.immediate)

    @Parameter(title: "Activity")
    var id: String

    @Parameter(title: "Hob")
    var hob: String

    @Parameter(title: "Page")
    var path: String?

    /// The button beside the first one.
    @Parameter(title: "Second button", default: false)
    var second: Bool

    @Parameter(title: "Button")
    var button: String?

    init() {}

    init(id: String, hob: String, path: String?, second: Bool = false, button: String? = nil) {
        self.button = button
        self.id = id
        self.hob = hob
        self.path = path
        self.second = second
    }

    @MainActor
    func perform() async throws -> some IntentResult {
        if let link = HobLink(hob: hob, path: path) { HobPageOpener.open(link) }
        await LiveActivityEvents.action(id: id, second: second, button: button)
        return .result()
    }
}

@MainActor
enum LiveActivityEvents {
    nonisolated static let capability = "liveActivities"

    /// Set by the app, which sends over the socket when it is connected. The widget extension
    /// builds the intents too, and posts to the host directly.
    static var send: ((DeviceEvent) async -> Void)?

    /// The press carries its own ID and time: it can wait offline and be sent more than
    /// once, and the host runs it once and only while the button still does the same.
    static func action(id: String, second: Bool = false, button: String? = nil) async {
        var data: [String: JSONValue] = [
            "id": .string(id),
            "press": .string(UUID().uuidString.lowercased()),
            "at": .number(Date().timeIntervalSince1970.rounded()),
        ]
        if second { data["which"] = .string("second") }
        if let button { data["button"] = .string(button) }
        let event = DeviceEvent(capability: capability, name: "action", data: .object(data))
        if let send {
            await send(event)
        } else {
            try? await HostAPI.stored?.send(event)
        }
    }
}
