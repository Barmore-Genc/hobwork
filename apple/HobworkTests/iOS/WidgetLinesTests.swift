import SwiftUI
import Testing
import UIKit
@testable import Hobwork

/// Which layout a widget picks for the room it has.
@MainActor
struct WidgetLinesTests {
    static let long = "A forty character long spool name here"

    /// The layout on screen for a list in a box of this size.
    func shown(rows: Int, width: CGFloat, height: CGFloat, text: String = long, size: DynamicTypeSize = .large, subtitle: String? = nil, wrapRows: Bool = false) async throws -> WrapPlan? {
        final class Box { var plan: WrapPlan? }
        let box = Box()
        let list = WidgetList(title: "Spools", subtitle: subtitle, rows: (0 ..< rows).map { _ in WidgetRow(text: text, detail: "120 g") }, wrapRows: wrapRows)
            .frame(width: width, height: height)
            .environment(\.dynamicTypeSize, size)
            .onPreferenceChange(ShownWrapPlan.self) { plan in MainActor.assumeIsolated { box.plan = plan } }
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: list)
        window.isHidden = false
        defer { window.isHidden = true }
        _ = try await eventually { box.plan != nil }
        return box.plan
    }

    @Test func everyLineWrapsWhenThereIsRoom() async throws {
        #expect(try await shown(rows: 3, width: 150, height: 400) == WrapPlan(lines: 3, wrapped: 3, header: 2))
    }

    @Test func fewerWrapBeforeAnyIsLeftOut() async throws {
        let plan = try #require(try await shown(rows: 3, width: 150, height: 90))
        #expect(plan.lines == 3)
        #expect(plan.wrapped < 3)
    }

    @Test func linesAreLeftOutOnlyWithNoRoomAtAll() async throws {
        let plan = try #require(try await shown(rows: 9, width: 150, height: 80))
        #expect(plan.lines < 9)
        #expect(plan.wrapped == 0)
    }

    /// A small widget with a two-line subtitle, as Notify's has, leaves a row out before it
    /// cuts a long one off.
    @Test func aSmallWidgetWrapsLongRowsAndShowsFewer() async throws {
        let subtitle = "Last delivered 2 hours ago"
        let plan = try #require(try await shown(rows: 3, width: 138, height: 138, subtitle: subtitle, wrapRows: true))
        #expect(plan.lines >= 1)
        #expect(plan.lines < 3)
        #expect(plan.wrapped == plan.lines)
        // Without `wrapRows` every row stays and some are cut to one line.
        let before = try #require(try await shown(rows: 3, width: 138, height: 138, subtitle: subtitle))
        #expect(before.lines == 3)
        #expect(before.wrapped < 3)
    }

    @Test func aSmallWidgetKeepsEveryShortRow() async throws {
        let plan = try #require(try await shown(rows: 3, width: 138, height: 138, text: "Dryer", subtitle: "Last delivered 2 hours ago", wrapRows: true))
        #expect(plan.lines == 3)
    }

    @Test func wrappingRowsLeavesLinesOutFirst() {
        let plans = WrapPlan.all(lines: 3, wrapRows: true)
        #expect(plans.prefix(3) == [
            WrapPlan(lines: 3, wrapped: 3, header: 2),
            WrapPlan(lines: 2, wrapped: 2, header: 2),
            WrapPlan(lines: 1, wrapped: 1, header: 2),
        ])
        // The one-line layouts are still there for text too large to wrap.
        #expect(Set(plans).isSuperset(of: WrapPlan.all(lines: 3)))
        #expect(plans.count == Set(plans).count)
    }

    /// A small widget at the largest text size still lists something under its title.
    @Test func theLargestTextStillShowsALine() async throws {
        let plan = try #require(try await shown(rows: 3, width: 138, height: 138, size: .accessibility5))
        #expect(plan.lines >= 1)
    }

    @Test func thePlansGiveUpWrappingFirstThenLines() {
        let plans = WrapPlan.all(lines: 1)
        #expect(plans == [
            WrapPlan(lines: 1, wrapped: 1, header: 2),
            WrapPlan(lines: 1, wrapped: 0, header: 2),
            WrapPlan(lines: 1, wrapped: 1, header: 1),
            WrapPlan(lines: 1, wrapped: 0, header: 1),
            WrapPlan(lines: 1, wrapped: 1, header: 0),
            WrapPlan(lines: 1, wrapped: 0, header: 0),
            WrapPlan(lines: 0, wrapped: 0, header: 0),
        ])
        let oneWraps = WrapPlan(lines: 2, wrapped: 1, header: 1)
        #expect(oneWraps.lineLimit(at: 0) == 2)
        #expect(oneWraps.lineLimit(at: 1) == 1)
        #expect(oneWraps.titleLimit == 2)
        #expect(oneWraps.subtitleLimit == 1)
    }

    @Test func textShrinksOnlyAfterEveryLayoutWithContentAtTheLargestSize() {
        let fits = WidgetFit.all(lines: 3)
        let first = fits.prefix(while: { $0.largest == .accessibility5 })
        #expect(first.count > 1)
        #expect(first.allSatisfy { $0.plan.lines >= 1 })
        #expect(fits.last?.plan.lines == 0)
    }

    /// A Lock Screen activity has 160 points, 128 inside its padding, at any text size.
    @Test(arguments: [DynamicTypeSize.large, .accessibility5])
    func anActivityFitsTheLockScreen(size: DynamicTypeSize) {
        let activity = FittingActivity { fit in
            VStack(alignment: .leading, spacing: 10) {
                Text(Self.long + " " + Self.long).font(.headline).lineLimit(fit.titleLines)
                Text(Self.long + " " + Self.long).font(.subheadline).lineLimit(fit.subtitleLines)
                Button {} label: { Text("Pause").frame(maxWidth: .infinity) }.buttonStyle(.borderedProminent)
            }
        }
        let host = UIHostingController(rootView: activity.environment(\.dynamicTypeSize, size))
        host.safeAreaRegions = []
        #expect(host.sizeThatFits(in: CGSize(width: 338, height: 128)).height <= 128)
    }
}
