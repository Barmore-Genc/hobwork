import SwiftUI
import Testing
@testable import Hobwork

struct LightTapTests {
    @Test func aQuestionBuzzesOnlyWhenItComesUp() {
        #expect(LightTap.whenAsked(false, true) == .impact(weight: .light))
        #expect(LightTap.whenAsked(true, false) == nil)
        #expect(LightTap.whenAsked(true, true) == nil)
    }
}
