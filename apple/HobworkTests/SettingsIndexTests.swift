import Testing
#if os(iOS)
    import UIKit
#endif
@testable import Hobwork

@MainActor
struct SettingsIndexTests {
    @Test func rowsFollowTheOneOrder() {
        let groups = SettingsItem.allCases.map(\.group.rawValue)
        #expect(groups == groups.sorted())
        #expect(Array(Set(SettingsItem.allCases.map(\.group))).sorted { $0.rawValue < $1.rawValue } == SettingsItem.Group.allCases)
        #expect(SettingsItem.allCases.first == .appearance)
        #expect(SettingsItem.allCases.firstIndex(of: .appearance)! < SettingsItem.allCases.firstIndex(of: .textSize)!)
        #expect(SettingsItem.allCases.last == .signOut)
        let order = SettingsItem.allCases.map(\.title)
        #expect(order.firstIndex(of: "Notifications")! < order.firstIndex(of: "Alarms and timers")!)
        #expect(order.firstIndex(of: "Hob Permissions")! < order.firstIndex(of: "Connection")!)
        #expect(order.firstIndex(of: "Siri Shortcuts")! < order.firstIndex(of: "Support")!)
        #expect(order.firstIndex(of: "Version")! < order.firstIndex(of: "Sign Out")!)
    }

    @Test func emptyQueryShowsEverythingThisBuildHas() {
        let all = SettingsItem.visible(query: "", paired: true)
        #expect(all.contains(.version) && all.contains(.signOut) && all.contains(.connection))
        let unpaired = SettingsItem.visible(query: "", paired: false)
        #expect(!unpaired.contains(.signOut) && !unpaired.contains(.connection))
    }

    @Test func searchMatchesLabelsAndCommonWords() {
        #expect(SettingsItem.visible(query: "sign out", paired: true) == [.signOut])
        #expect(SettingsItem.visible(query: "version", paired: true).contains(.version))
        // Keys, Face ID, alarms and Focus are rows only the iPhone app has.
        #if os(iOS)
        #expect(SettingsItem.visible(query: "key", paired: true).contains(.keys))
        #expect(SettingsItem.visible(query: "face", paired: true).contains(.faceID))
        #expect(SettingsItem.visible(query: "alarm", paired: true).contains(.alarms))
        #expect(SettingsItem.visible(query: "focus", paired: true).contains(.focus))
        #expect(SettingsItem.visible(query: "  FACE ", paired: true).contains(.faceID))
        #endif
    }

    @Test func noMatchGivesNothing() {
        #expect(SettingsItem.visible(query: "zzz", paired: true).isEmpty)
    }

    #if os(iOS)
        @Test func copyingTheVersionPutsItOnThePasteboard() {
            SettingsView.copy("9.9 (123)")
            #expect(UIPasteboard.general.string == "9.9 (123)")
        }

        @Test func versionIncludesTheBuild() {
            #expect(AppModel.appVersion.contains("("))
        }
    #endif

    #if os(iOS)
    @Test func demoSettingsPreviewListsTheSections() {
        #expect(DemoData.settingsPreview.count == 11)
        #expect(DemoData.settingsPreview.contains("Hob Permissions"))
        #expect(Set(DemoData.settingsPreview).count == DemoData.settingsPreview.count)
    }
    #endif
}
