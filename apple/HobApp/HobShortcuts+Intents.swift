import AppIntents
import Foundation

/// A quick action the hob's page offered, for Siri and the Shortcuts app.
struct HobShortcutEntity: AppEntity {
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Page"
    static let defaultQuery = HobShortcutQuery()

    var id: String
    var title: String

    var displayRepresentation: DisplayRepresentation {
        DisplayRepresentation(title: "\(title)")
    }
}

struct HobShortcutQuery: EntityQuery {
    private var all: [HobShortcut] {
        HobShortcutList.file(hob: Bundle.main.object(forInfoDictionaryKey: "HobworkHob") as? String ?? "").read()
    }

    func entities(for identifiers: [String]) async throws -> [HobShortcutEntity] {
        all.filter { identifiers.contains($0.id) }.map { HobShortcutEntity(id: $0.id, title: $0.title) }
    }

    func suggestedEntities() async throws -> [HobShortcutEntity] {
        all.map { HobShortcutEntity(id: $0.id, title: $0.title) }
    }
}

struct OpenHobShortcutIntent: AppIntent {
    static let title: LocalizedStringResource = "Open a page"
    static let openAppWhenRun = true

    @Parameter(title: "Page")
    var shortcut: HobShortcutEntity

    init() {}

    init(shortcut: HobShortcutEntity) {
        self.shortcut = shortcut
    }

    @MainActor
    func perform() async throws -> some IntentResult {
        let hob = Bundle.main.object(forInfoDictionaryKey: "HobworkHob") as? String ?? ""
        // Opened now: the app may already be in front, and no scene change would follow.
        if let page = HobShortcutList.file(hob: hob).read().first(where: { $0.id == shortcut.id })?.url,
           let link = HobLink(hob: hob, path: page)
        {
            HobPageOpener.open(link)
        }
        return .result()
    }
}

struct HobAppShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: OpenHobShortcutIntent(),
            phrases: ["Open \(\.$shortcut) in \(.applicationName)"],
            shortTitle: "Open a page",
            systemImageName: "arrow.up.forward.app"
        )
    }
}
