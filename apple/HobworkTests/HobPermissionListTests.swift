import Testing
@testable import Hobwork

struct HobPermissionListTests {
    let all: [String: [String: Bool]] = ["b.example/zeta": [:], "a.example/alpha": [:]]

    @Test func hobsAreSortedByNameAndFilteredByNameIgnoringCase() {
        #expect(HobPermissionList.hobs(all, query: "") == ["a.example/alpha", "b.example/zeta"])
        #expect(HobPermissionList.hobs(all, query: "ZET") == ["b.example/zeta"])
        #expect(HobPermissionList.hobs(all, query: "example").isEmpty)
    }

    @Test func eachPermissionHasASymbolAndUnknownOnesALock() {
        #expect(HobPermissionList.symbol(for: "alarms") == "alarm")
        #expect(HobPermissionList.symbol(for: "homekit.control") == "homekit")
        #expect(HobPermissionList.symbol(for: "something.new") == "lock")
    }
}
