import Foundation
import Testing
import UserNotifications

@testable import Hobwork

struct HigTests {
    @Test func theNarrowIslandShowsAShortValueARingOrNothingMore() {
        let start = Date(timeIntervalSince1970: 0)
        let end = start.addingTimeInterval(60)
        #expect(HobIslandShape(value: "42%", progress: 0.42, start: nil, end: nil) == .short("42%"))
        #expect(HobIslandShape(value: "1 h 20 min", progress: 0.42, start: nil, end: nil) == .ring)
        #expect(HobIslandShape(value: nil, progress: nil, start: start, end: end) == .ring)
        #expect(HobIslandShape(value: "Printing", progress: nil, start: nil, end: nil) == .icon)
    }

    @Test func aHiddenAlertSaysItsKind() {
        let payload = NotificationPayload(id: "n", project: "spools", actions: nil)
        let category = NotificationCategories.category(for: payload)
        #expect(category.actions.isEmpty)
        #if os(iOS)
        #expect(category.hiddenPreviewsBodyPlaceholder == "Print update")
        #endif
    }

    @Test func theAccentColorHasIncreaseContrastVersions() throws {
        let root = URL(filePath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        for folder in ["Hobwork/Resources", "ShareExtension"] {
            let file = root.appending(path: "\(folder)/Assets.xcassets/AccentColor.colorset/Contents.json")
            let json = try String(contentsOf: file, encoding: .utf8)
            #expect(json.components(separatedBy: "\"high\"").count == 3)
        }
    }
}
