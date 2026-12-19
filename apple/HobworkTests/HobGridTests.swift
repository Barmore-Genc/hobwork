import Foundation
import Testing
@testable import Hobwork

struct HobGridTests {
    func hob(_ name: String, starred: Bool? = nil, tags: [String]? = nil) -> HostHob {
        HostHob(hob: name, widget: false, intents: [], share: nil, appLinks: nil, starred: starred, tags: tags)
    }

    @Test func starredHobsGoToFavoritesInHostOrderAndTheRestToAll() {
        let list = [hob("b", starred: true), hob("a", starred: true), hob("c", starred: false), hob("d")]
        let sections = HobGrid.sections(list, query: "")
        #expect(sections.favorites.map(\.hob) == ["b", "a"])
        #expect(sections.all.map(\.hob) == ["c", "d"])
    }

    @Test func aNameOrATagMatchesAndBlankShowsAll() {
        let list = [hob("spools", tags: ["printing"]), hob("taproot", tags: ["garden"])]
        #expect(HobGrid.sections(list, query: "GARD").all.map(\.hob) == ["taproot"])
        #expect(HobGrid.sections(list, query: "spool").all.map(\.hob) == ["spools"])
        #expect(HobGrid.sections(list, query: "  ").all.count == 2)
        #expect(HobGrid.sections(list, query: "zzz").isEmpty)
    }

    @Test func anOldHostAnswerWithoutStarredPutsEverythingInAllHobs() throws {
        let json = #"{"hob":"spools","widget":false,"intents":[]}"#
        let decoded = try JSONDecoder().decode(HostHob.self, from: Data(json.utf8))
        #expect(decoded.starred == nil)
        #expect(HobGrid.sections([decoded], query: "").favorites.isEmpty)
        #expect(HobGrid.sections([decoded], query: "").all.count == 1)
    }

    @Test func theMenuWordFollowsTheStar() {
        #expect(HobGrid.favoriteTitle(starred: true) == "Remove from Favorites")
        #expect(HobGrid.favoriteTitle(starred: false) == "Add to Favorites")
    }

    @Test func linksMapToATabAndAHob() {
        #expect(HobGrid.destination(forPath: "/activity") == .activity)
        #expect(HobGrid.destination(forPath: "/p/spools/") == .hobs(path: "/p/spools/"))
        #expect(HobGrid.destination(forPath: "/settings") == .hobs(path: "/settings"))
        #expect(HobGrid.hob(inPath: "/p/spools/dry") == "spools")
        #expect(HobGrid.hob(inPath: "/projects/spools") == nil)
    }

    @Test func theListIsKeptOnThePhone() throws {
        let defaults = try #require(UserDefaults(suiteName: "hobgrid-\(UUID().uuidString)"))
        let cache = HobListCache(defaults: defaults)
        #expect(cache.read().isEmpty)
        cache.write([hob("spools", starred: true, tags: ["x"])])
        #expect(cache.read().first?.tags == ["x"])
        cache.clear()
        #expect(cache.read().isEmpty)
    }

    @Test func quickActionsAreTheFirstFourFavoritesInOrder() {
        let list = (1 ... 6).map { hob("h\($0)", starred: $0 != 2) }
        #expect(HobGrid.quickActionHobs(list) == ["h1", "h3", "h4", "h5"])
        #expect(HobGrid.quickActionHobs([hob("a")]).isEmpty)
    }

    @Test func spotlightIdentifiersRoundTrip() {
        #expect(HobGrid.hob(fromSpotlightIdentifier: HobGrid.spotlightIdentifier("home-sync")) == "home-sync")
        #expect(HobGrid.hob(fromSpotlightIdentifier: "other:x") == nil)
        #expect(HobGrid.hob(fromSpotlightIdentifier: "hob:") == nil)
    }

    @Test func theNetworkComingBackRetriesOnlyAnError() {
        #expect(AppRules.shouldRetry(wasOffline: true, isOnline: true, hasError: true))
        #expect(!AppRules.shouldRetry(wasOffline: true, isOnline: true, hasError: false))
        #expect(!AppRules.shouldRetry(wasOffline: false, isOnline: true, hasError: true))
        #expect(!AppRules.shouldRetry(wasOffline: true, isOnline: false, hasError: true))
    }

    @Test func theLockNeedsTheSwitchAndAMinuteAway() {
        #expect(!AppRules.needsLock(enabled: false, secondsAway: 600))
        #expect(!AppRules.needsLock(enabled: true, secondsAway: 59))
        #expect(AppRules.needsLock(enabled: true, secondsAway: 60))
    }

    @Test func favoriteWidgetTilesAreFavoritesOnlyAndCutToTheSize() {
        let list = (1 ... 12).map { n in
            hob("h\(n)", starred: n != 2)
        }
        #expect(HobGrid.favoriteTiles(list, limit: 4) == ["h1", "h3", "h4", "h5"])
        #expect(HobGrid.favoriteTiles(list, limit: 8).count == 8)
        #expect(!HobGrid.favoriteTiles(list, limit: 8).contains("h2"))
        #expect(HobGrid.favoriteTiles([], limit: 4).isEmpty)
    }
}
