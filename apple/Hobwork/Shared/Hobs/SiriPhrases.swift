import Foundation

/// What to say to Siri to run hobs' actions and open hobs, matching the phrases of
/// `HobworkShortcuts`.
struct SiriPhrases: Equatable {
    struct Phrase: Equatable, Identifiable {
        /// `<hob>/<intent>` or the hob's name.
        var id: String
        var title: String
        var say: String
    }

    var actions: [Phrase]
    var hobs: [Phrase]

    init(hobs: [HostHob]) {
        actions = hobs.flatMap { hob in
            hob.intents
                // Opening a hob's start page is already in the list of hobs.
                .filter { $0.runs || !["/", nil].contains($0.open) }
                .map { Phrase(id: "\(hob.hob)/\($0.id)", title: $0.title, say: "\($0.title) with Hobwork") }
        }
        self.hobs = hobs.map { hob in
            let name = Self.spoken(hob.hob)
            return Phrase(id: hob.hob, title: name, say: "Open \(name) in Hobwork")
        }
    }

    /// A hob's name as people say it: `home-sync` is "home sync".
    static func spoken(_ hob: String) -> String {
        hob.replacing("-", with: " ")
    }
}
