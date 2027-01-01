#if os(iOS)
import Foundation
import Testing
@testable import Hobwork

@MainActor
struct DemoDataTests {
    @Test func demoHobsAreFixedMadeUpAndHaveFavorites() {
        #expect(DemoData.hobs.count >= 4)
        #expect(HobGrid.sections(DemoData.hobs, query: "").favorites.count == 2)
        #expect(Set(DemoData.hobs.map(\.hob)).count == DemoData.hobs.count)
        #expect(!DemoData.activity.isEmpty)
        #expect(DemoData.activity.allSatisfy { a in DemoData.hobs.contains { $0.hob == a.hob } })
    }

    @Test func enteringTheDemoLoadsTheListWithoutTheCacheOrANetwork() async {
        let name = "demo-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let cache = HobListCache(defaults: defaults)
        let model = HobsModel(cache: cache)
        model.showDemo(DemoData.hobs)
        #expect(model.list == DemoData.hobs)
        #expect(cache.read().isEmpty)
        await model.load(api: nil)
        #expect(model.list == DemoData.hobs)
        await model.toggleStar("Pantry", api: nil)
        #expect(model.isStarred("Pantry"))
        model.clear()
        #expect(model.list.isEmpty)
    }
}
#endif
