import Foundation
import Testing
import UserNotifications
@testable import Hobwork

struct HobSenderTests {
    @Test func usesTheHobThatSentIt() {
        #expect(HobSender.hob(icon: nil, project: "sower") == "sower")
    }

    /// The notify hob sends for other apps and names their icon.
    @Test func usesTheHobTheIconPathNames() {
        #expect(HobSender.hob(icon: "/api/projects/seedlink/icon?size=64", project: "notify") == "seedlink")
        #expect(HobSender.hob(icon: "/api/projects/home-sync/icon", project: "notify") == "home-sync")
    }

    @Test func fallsBackToTheSenderForOtherIcons() {
        #expect(HobSender.hob(icon: "https://example.com/a.png", project: "notify") == "notify")
        #expect(HobSender.hob(icon: "/api/projects/../icon", project: "notify") == "notify")
        #expect(HobSender.hob(icon: "/api/projects/Bad Name/icon", project: "mam") == "mam")
    }

    @Test func noHobWithoutAName() {
        #expect(HobSender.hob(icon: nil, project: nil) == nil)
        #expect(HobSender.hob(icon: nil, project: "../etc") == nil)
    }

    @Test func readsThePushPayload() {
        let payload = NotificationPayload(id: "n_1", project: "notify", actions: nil, icon: "/api/projects/sower/icon?size=64")
        #expect(HobSender.hob(userInfo: [NotificationPayload.userInfoKey: payload.userInfoValue]) == "sower")
    }

    /// Without the entitlement, as in tests, the notification keeps its text.
    @Test func keepsTheText() {
        let content = UNMutableNotificationContent()
        content.title = "Download stalled"
        content.body = "Dune is stuck at 40%"
        let shown = HobSender.content(content, hob: "sower", icon: Data([0x89, 0x50, 0x4E, 0x47]))
        #expect(shown.body == "Dune is stuck at 40%")
    }
}
