import Testing
@testable import Hobwork

struct OnboardingFormTests {
    @Test func connectNeedsAHostAndANameAndIsOffWhilePairing() {
        #expect(!OnboardingView.canConnect(host: "  ", name: "a", pairing: false))
        #expect(!OnboardingView.canConnect(host: "h", name: "  ", pairing: false))
        #expect(!OnboardingView.canConnect(host: "h", name: "a", pairing: true))
        #expect(OnboardingView.canConnect(host: "h", name: "a", pairing: false))
    }
}
