import Foundation
import Testing
@testable import Hobwork

struct KeyTextTests {
    @Test func usedByNamesTheAppsOrSaysNone() {
        #expect(KeyText.usedBy([], allApps: false) == "Not used by any app")
        #expect(KeyText.usedBy(["Spools", "Taproot"], allApps: false) == "Used by Spools, Taproot")
        #expect(KeyText.usedBy([], allApps: true) == "Used by every app")
    }

    @Test func testedSaysWhenAndHowItWent() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let threeDaysAgo = now.addingTimeInterval(-3 * 86400)
        #expect(KeyText.tested(nil, ok: nil, now: now) == "Never tested")
        #expect(KeyText.tested(threeDaysAgo, ok: true, now: now) == "Tested 3 days ago, works")
        #expect(KeyText.tested(threeDaysAgo, ok: false, now: now) == "Tested 3 days ago, failed")
    }

    @Test func anOldHostAnswerWithoutTestFieldsShowsNeverTested() throws {
        let json = #"{"id":4,"name":"Spoolman key"}"#
        let key = try JSONDecoder().decode(HostKey.self, from: Data(json.utf8))
        #expect(KeyText.tested(key.testedAt, ok: key.testOK, now: .now) == "Never tested")
        #expect(key.apps.isEmpty)
    }

    @Test func theRemoveQuestionNamesTheApps() {
        #expect(KeyText.removeMessage(apps: []) == "No app uses it.")
        #expect(KeyText.removeMessage(apps: ["Spools"]) == "Spools uses it and will stop working.")
        #expect(KeyText.removeMessage(apps: ["Spools", "Taproot"]) == "Spools and Taproot use it and will stop working.")
        #expect(KeyText.removeMessage(apps: [], everyApp: true) == "Every app uses it and will stop working.")
    }
}
