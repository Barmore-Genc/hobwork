import Foundation
import SwiftUI
import Testing
@testable import Hobwork

@MainActor
struct AppStoriesTests {
    private func userInfo(id: String = "a1") -> [AnyHashable: Any] {
        [NotificationPayload.userInfoKey: ["id": id, "project": "notify"]]
    }

    @Test(arguments: ["alert", "other"]) func bAHobAlertAsksTheWidgetsAgain(kind: String) {
        var reloads = 0
        AlertRefresh.afterPush(kind == "alert" ? userInfo() : ["aps": ["alert": "Hello"]]) { reloads += 1 }
        #expect(reloads == (kind == "alert" ? 1 : 0))
    }

    /// The extension cannot be run in a test, so its source is read.
    @Test func theNotificationExtensionRefreshesAndCounts() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let source = try String(contentsOf: root.appending(path: "NotificationService/NotificationService.swift"), encoding: .utf8)
        #expect(source.contains("AlertRefresh.afterPush(content.userInfo)"))
        #expect(source.contains("content.badge = NSNumber(value: UnreadAlerts().arrived(payload.id))"))
    }

    @Test func bAnAlertSentTwiceCountsOnceAndAWithdrawnOneStops() {
        let file = SharedFile<[String]>(url: URL.temporaryDirectory.appending(path: "\(UUID()).json"), empty: [])
        let unread = UnreadAlerts(file: file)
        #expect(unread.arrived("a") == 1)
        #expect(unread.arrived("a") == 1)
        #expect(unread.arrived("b") == 2)
        #expect(unread.removed(["a", "nope"]) == 1)
        unread.clear()
        #expect(unread.arrived("c") == 1)
    }

    @Test func aControlShowsTheMostTellingLine() {
        var content = WidgetContent(title: "Frame Shift")
        #expect(content.statusLine == "Frame Shift")
        content.lines = [.init(text: "Converting", detail: "45%")]
        #expect(content.statusLine == "Converting 45%")
        content.subtitle = "3 waiting"
        #expect(content.statusLine == "3 waiting")
    }

    @Test func searchingForWhatAHobDoesFindsIt() {
        #expect(HobGrid.summary("sower")?.localizedCaseInsensitiveContains("movies") == true)
        #expect(HobGrid.summary("my-new-hob") == nil)
    }

    /// 3700: a first page that never answers is not left on screen with no way on.
    @Test func tryAgainAsksForAStuckFirstPageAgain() async throws {
        let pages = try await LocalPages(["/": .init(body: "", hangs: true)])
        let web = WebController()
        web.configure(host: pages.host, requestWebSession: { pages.host.appending(path: $0) }, onUnauthorized: {})
        try #require(try await eventually { pages.requests(for: "/").count == 1 })
        #expect(!web.hasLoaded)
        web.loadAgain()
        #expect(try await eventually { pages.requests(for: "/").count == 2 })
    }
}
