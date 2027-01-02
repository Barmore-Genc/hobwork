#if os(iOS)
    import Foundation
    import Testing
    @testable import Hobwork

    /// A hob's own app: its cards, widgets and notifications stay in it.
    @MainActor
    @Suite(.serialized)
    struct HobAppLinkTests {
        @MainActor
        final class Opened {
            var pages: [String] = []
            var elsewhere: [String] = []
        }

        let opened = Opened()

        @Test func `the light a candle control opens Wickula's light page`() throws {
            var pages: [String] = []
            let wickula = HobAppLinks(hob: "wickula", openPage: { pages.append($0) }, openElsewhere: { _ in })
            wickula.take(try #require(HobLink.lightCandle))
            #expect(pages == ["/?open=light"])
        }

        func links() -> HobAppLinks {
            HobAppLinks(
                hob: "spools",
                openPage: { [opened] in opened.pages.append($0) },
                openElsewhere: { [opened] in opened.elsewhere.append($0.absoluteString) }
            )
        }

        @Test(arguments: [
            ("/spool/25", "/spool/25"),
            ("/buy/3", "/buy/3"),
            ("/tray/outside", "/tray/outside"),
            ("/spool/25?tab=history&from=card", "/spool/25?tab=history&from=card"),
            (nil, "/"),
        ] as [(String?, String)])
        func aTapOnItsCardStaysInTheApp(path: String?, page: String) throws {
            let url = try #require(HobLink(hob: "spools", path: path)?.url)
            #expect(links().take(url))
            #expect(opened.pages == [page])
            #expect(opened.elsewhere == [])
        }

        @Test func aLinkToAnotherHobIsHandedOn() throws {
            let url = try #require(HobLink(hob: "sower", path: "/beds")?.url)
            #expect(links().take(url))
            #expect(opened.pages == [])
            #expect(opened.elsewhere == [url.absoluteString])
        }

        @Test func otherURLsAreNotHobLinks() throws {
            let url = try #require(URL(string: "https://spools.apps.hobwork.example.com/spool/25"))
            #expect(!links().take(url))
            #expect(opened.elsewhere == [])
        }

        /// A card's button that opens the app runs in the hob app and hands its page to `HobPageOpener`.
        @Test func aCardsOpenButtonStaysInTheApp() async throws {
            links().install()
            _ = try await LiveActivityOpenButtonIntent(id: "a", hob: "spools", path: "/spool/25").perform()
            #expect(opened.pages == ["/spool/25"])
        }

        @Test func aNotificationWithoutAPageOpensTheHobNotHobworksProjectPage() {
            #expect(HobAppLinks.notificationPath("/projects/spools", hob: "spools") == "/p/spools/")
            #expect(HobAppLinks.notificationPath("/p/spools/spool/25?x=1", hob: "spools") == "/p/spools/spool/25?x=1")
            #expect(HobAppLinks.notificationPath("/projects/sower", hob: "spools") == "/projects/sower")
        }

        @Test func aHobAppKeepsItsOwnStartTokenRecord() {
            #expect(LiveActivityTokens.memoryFile(hob: nil).url.lastPathComponent == "live-activity-start-token.json")
            #expect(LiveActivityTokens.memoryFile(hob: "spools").url.lastPathComponent == "hob-spools-live-activity-start-token.json")
        }

        @Test func aHobAppNamesItselfInEventsAndCardStarts() throws {
            var api = HostAPI(host: URL(string: "https://hobwork.example.com")!, token: "device-token")
            let event = DeviceEvent(capability: "liveActivities", name: "startToken", data: .object(["token": .string("t")]))
            func body(_ request: URLRequest) throws -> JSONValue {
                try JSONDecoder().decode(JSONValue.self, from: #require(request.httpBody))
            }
            #expect(try body(api.eventRequest(event))["app"] == nil)
            #expect(try body(api.liveActivityRequest(hob: "spools", op: "start", id: nil, args: .object([:])))["app"] == nil)
            api.client = "spools"
            #expect(try body(api.eventRequest(event))["app"] == .string("spools"))
            #expect(try body(api.eventRequest(event))["capability"] == .string("liveActivities"))
            #expect(try body(api.liveActivityRequest(hob: "spools", op: "start", id: nil, args: .object([:])))["app"] == .string("spools"))
        }
    }
#endif
