import Foundation

/// What a hob page last put in its widget with `native.widgets.set`, kept in the app group for the hob app's widget extension.
struct HobAppWidgetData: Codable, Equatable, Sendable {
    struct Line: Codable, Equatable, Sendable {
        var label: String
        var value: String
    }

    static let maxLines = 4
    static let maxText = 60

    var title: String
    var lines: [Line]
    /// A path on the hob's own origin, such as `/#tonight`.
    var url: String?
    var updatedAt: Date

    static func file(hob: String) -> SharedFile<HobAppWidgetData?> {
        SharedFile(name: "app-widget-\(hob).json", empty: nil)
    }
}
