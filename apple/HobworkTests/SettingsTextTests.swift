import UserNotifications
import Testing
@testable import Hobwork

struct SettingsTextTests {
    @Test func notificationsMapToTheFourStates() {
        #expect(PermissionMapping.notifications(.denied) == .denied)
        #expect(PermissionMapping.notifications(.authorized) == .allowed)
        #expect(PermissionMapping.notifications(.provisional) == .allowed)
        #expect(PermissionMapping.notifications(.notDetermined) == .notAsked)
    }
}
