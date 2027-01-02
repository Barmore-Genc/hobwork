import Foundation
import UserNotifications

/// The number on the app icon: hob alerts that arrived since the app was last open. Kept by
/// ID in the app group, so an alert sent twice counts once and a withdrawn one stops counting.
struct UnreadAlerts: Sendable {
    var file = SharedFile<[String]>(name: PushSpace.name("unread-alerts.json"), empty: [])

    /// Counts an alert and returns the number to show.
    @discardableResult
    func arrived(_ id: String) -> Int {
        file.update { ids in
            if !ids.contains(id) { ids.append(id) }
            return ids.count
        }
    }

    /// Stops counting alerts that were withdrawn or already seen, and returns what is left.
    @discardableResult
    func removed(_ removed: [String]) -> Int {
        file.update { ids in
            ids.removeAll(where: removed.contains)
            return ids.count
        }
    }

    func clear() {
        file.update { $0 = [] }
    }

    static func show(_ count: Int, on center: UNUserNotificationCenter = .current()) {
        center.setBadgeCount(count) { _ in }
    }
}
