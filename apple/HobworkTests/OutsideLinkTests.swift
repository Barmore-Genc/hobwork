import Foundation
import Testing
@testable import Hobwork

/// A link that leaves Hobwork opens in the installed app it belongs to, else as usual.
@MainActor
struct OutsideLinkTests {
    @MainActor
    final class Opener {
        var calls: [String] = []
        var appTakes = false

        var links: OutsideLinks {
            OutsideLinks { [self] url, appsOnly in
                calls.append("\(appsOnly ? "app" : "any") \(url.absoluteString)")
                return appsOnly ? appTakes : true
            }
        }
    }

    let opener = Opener()
    let handy = "https://www.bambulab.com/en/bambuhandy/applink/device?id=1"

    @Test func theInstalledAppTakesItsLink() async throws {
        opener.appTakes = true
        await opener.links.open(try #require(URL(string: handy)))
        #expect(opener.calls == ["app \(handy)"])
    }

    @Test func withoutTheAppTheWebPageOpens() async throws {
        await opener.links.open(try #require(URL(string: handy)))
        #expect(opener.calls == ["app \(handy)", "any \(handy)"])
    }

    @Test(arguments: ["mailto:someone@example.com", "bambulab://device", "hobwork://open?hob=sower"])
    func otherSchemesOpenAsTheyAre(link: String) async throws {
        await opener.links.open(try #require(URL(string: link)))
        #expect(opener.calls == ["any \(link)"])
    }
}
