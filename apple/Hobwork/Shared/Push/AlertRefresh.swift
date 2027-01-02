import Foundation
import WidgetKit

/// A hob's alert is news, so widgets and controls that show its state are asked again
/// rather than waiting for their next refresh, which can be half an hour away.
enum AlertRefresh {
    /// Reloads for a push that carries a hob's alert. Other pushes change nothing.
    static func afterPush(_ userInfo: [AnyHashable: Any], reload: () -> Void = reloadAll) {
        guard NotificationPayload(userInfo: userInfo) != nil else { return }
        reload()
    }

    static func reloadAll() {
        WidgetCenter.shared.reloadAllTimelines()
        #if os(iOS)
            ControlCenter.shared.reloadAllControls()
        #endif
    }
}
