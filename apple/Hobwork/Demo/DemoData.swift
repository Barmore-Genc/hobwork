#if os(iOS)
    import Foundation

    /// What Demo mode shows: fixed, made-up hobs and activity. Nothing here reads the network.
    enum DemoData {
        /// The Settings rows the Demo previews, read only.
        static let settingsPreview = [
            "Connection", "Shortcuts", "Alarms and timers", "Focus", "NFC", "Health",
            "Notifications", "Require Face ID", "Keys", "Hob Permissions", "About",
        ]

        struct Activity: Equatable, Identifiable {
            var id: Int
            var hob: String
            var text: String
            var when: String
        }

        struct Page: Equatable {
            var summary: String
            var lines: [String]
        }

        static let hobs: [HostHob] = [
            ("plant-log", true, ["home"]),
            ("workbench", true, ["tools"]),
            ("pantry", false, ["home"]),
            ("movie-nights", false, ["fun"]),
            ("trip-planner", false, ["fun"]),
            ("seed-shelf", false, ["home"]),
        ].map { HostHob(hob: $0.0, widget: false, intents: [], share: nil, appLinks: nil, starred: $0.1, tags: $0.2) }

        static let activity: [Activity] = [
            Activity(id: 1, hob: "plant-log", text: "Fern watered", when: "10 minutes ago"),
            Activity(id: 2, hob: "pantry", text: "Rice is running low", when: "2 hours ago"),
            Activity(id: 3, hob: "workbench", text: "Saw blade added to the shopping list", when: "Yesterday"),
            Activity(id: 4, hob: "movie-nights", text: "Friday pick: The Red Balloon", when: "Yesterday"),
            Activity(id: 5, hob: "trip-planner", text: "Train times saved for the lake weekend", when: "3 days ago"),
        ]

        static func page(for hob: String) -> Page {
            switch hob {
            case "plant-log": Page(summary: "Water and light for each plant.", lines: ["Fern: watered today", "Basil: water tomorrow", "Cactus: fine for a week"])
            case "workbench": Page(summary: "Tools and small projects.", lines: ["Shelf bracket: sanding", "Birdhouse: planned"])
            case "pantry": Page(summary: "What is in the kitchen.", lines: ["Rice: low", "Lentils: 2 bags", "Olive oil: 1 bottle"])
            default: Page(summary: "A made-up hob for the demo.", lines: ["Nothing here is real"])
            }
        }
    }
#endif
