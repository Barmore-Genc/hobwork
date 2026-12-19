import Foundation
import Testing
@testable import Hobwork

struct SiriPhrasesTests {
    func intent(_ id: String, _ title: String, open: String? = nil, runs: Bool) -> HostHobIntent {
        HostHobIntent(id: id, title: title, parameters: [], opensApp: open != nil, open: open, runs: runs)
    }

    @Test func saysActionsAndHobs() {
        let phrases = SiriPhrases(hobs: [
            HostHob(hob: "home-sync", widget: false, intents: [intent("sync", "Sync Google and Apple Home", runs: true)]),
            HostHob(hob: "spools", widget: false, intents: [
                intent("open", "Open Spools", open: "/", runs: false),
                intent("dry", "Open the dryer", open: "/dry", runs: false),
            ]),
        ])
        #expect(phrases.actions.map(\.say) == ["Sync Google and Apple Home with Hobwork", "Open the dryer with Hobwork"])
        #expect(phrases.actions.map(\.id) == ["home-sync/sync", "spools/dry"])
        #expect(phrases.hobs.map(\.say) == ["Open home sync in Hobwork", "Open spools in Hobwork"])
    }

    @Test func searchKeepsPhrasesWhoseTitleOrSpeechMatches() {
        let phrases = SiriPhrases(hobs: [
            HostHob(hob: "spools", widget: false, intents: []),
            HostHob(hob: "home-sync", widget: false, intents: []),
        ])
        #expect(phrases.matching("SYNC").hobs.map(\.id) == ["home-sync"])
        #expect(phrases.matching("  ") == phrases)
        #expect(phrases.matching("zzz").hobs.isEmpty)
    }

    @Test func keepsAnActionThatRunsAndOpensTheStartPage() {
        let phrases = SiriPhrases(hobs: [HostHob(hob: "lawn", widget: false, intents: [intent("mow", "Mow", open: "/", runs: true)])])
        #expect(phrases.actions.map(\.title) == ["Mow"])
    }

    @Test func siriKnowsHyphenatedHobsAsPeopleSayThem() {
        #expect(HobEntity(id: "home-sync").displayRepresentation.synonyms.map { String(localized: $0) } == ["home sync"])
        #expect(HobEntity(id: "spools").displayRepresentation.synonyms.isEmpty)
    }
}
