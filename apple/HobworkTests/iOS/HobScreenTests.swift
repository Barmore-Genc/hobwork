import Testing
@testable import Hobwork

struct HobScreenTests {
    @Test func aFullScreenHobHidesTheBarAndOthersKeepIt() {
        #expect(HobScreen.showsBar(fullScreen: false))
        #expect(!HobScreen.showsBar(fullScreen: true))
    }

    @Test func theBackButtonIs44Points() {
        #expect(HobScreen.backButtonSize >= 44)
    }
}
