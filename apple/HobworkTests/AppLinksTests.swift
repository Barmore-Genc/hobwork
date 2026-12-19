import Foundation
import Testing
@testable import Hobwork

struct AppLinksTests {
    @Test func theLegalPagesArePublicHttpsLinks() {
        for url in [AppLinks.privacyPolicy, AppLinks.support] {
            #expect(url.scheme == "https")
            #expect(url.host == "seriousbug.github.io")
            #expect(url.path.hasPrefix("/rhizome/"))
        }
        #expect(AppLinks.privacyPolicy.lastPathComponent == "privacy.html")
        #expect(AppLinks.support.lastPathComponent == "support.html")
    }
}
