import UserNotifications
import Testing
@testable import Hobwork

struct SettingsTextTests {
    @Test func notificationsReadAsOnOffNotSetUpOrBlank() {
        #expect(SettingsView.notificationsText(.denied) == "Off")
        #expect(SettingsView.notificationsText(.authorized) == "On")
        #expect(SettingsView.notificationsText(.notDetermined) == "Not set up")
        #expect(SettingsView.notificationsText(nil) == "")
    }
}
