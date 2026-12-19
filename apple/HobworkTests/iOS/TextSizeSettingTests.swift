import Foundation
import SwiftUI
import Testing
import UIKit
@testable import Hobwork

/// The person's own text size (A-, A+, Reset) on top of the phone's.
@MainActor
struct TextSizeSettingTests {
    private func defaults() -> UserDefaults {
        let name = "TextSizeSettingTests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defaults.removePersistentDomain(forName: name)
        return defaults
    }

    @Test func percentsMatchThePagesTextScaleForEveryStep() {
        for (index, category) in TextSizeSetting.categories.enumerated() {
            #expect(TextSizeSetting(index: index).percent == WebController.textSizePercent(for: category), "\(index)")
        }
        #expect(TextSizeSetting.steps.count == TextSizeSetting.percents.count)
        #expect(TextSizeSetting.steps.count == TextSizeSetting.categories.count)
    }

    @Test func startsOnThePhonesSizeAndStepsFromLarge() {
        let setting = TextSizeSetting(index: nil)
        #expect(setting.isDefault)
        #expect(setting.title == "Text size: phone's setting")
        #expect(setting.bigger().percent == 112)
        #expect(setting.smaller().percent == 94)
        #expect(setting.bigger().title == "Text size 112%")
        #expect(setting.bigger().reset().isDefault)
    }

    @Test func stopsAtTheSmallestAndLargestSteps() {
        var setting = TextSizeSetting(index: 0)
        #expect(!setting.canShrink)
        #expect(setting.smaller().index == 0)
        setting = TextSizeSetting(index: 11)
        #expect(!setting.canGrow)
        #expect(setting.bigger().index == 11)
        #expect(TextSizeSetting(index: 99).index == 11)
        #expect(TextSizeSetting(index: -4).index == 0)
    }

    @Test func savesAndClears() {
        let store = defaults()
        #expect(TextSizeSetting.stored(in: store).isDefault)
        TextSizeSetting(index: 7).save(in: store)
        #expect(TextSizeSetting.stored(in: store).index == 7)
        TextSizeSetting(index: nil).save(in: store)
        #expect(TextSizeSetting.stored(in: store).isDefault)
    }

    @Test func thePageFollowsThePersonsStepElseThePhone() {
        #expect(TextSizeSetting.category(phone: .accessibilityLarge, setting: .init(index: nil)) == .accessibilityLarge)
        #expect(TextSizeSetting.category(phone: .accessibilityLarge, setting: .init(index: 4)) == .extraLarge)
        #expect(TextSizeSetting(index: 11).dynamicTypeSize == .accessibility5)
        #expect(TextSizeSetting(index: nil).dynamicTypeSize == nil)
    }

    @Test func theControlKeepsItsSizeWhateverTheTextSize() {
        func height(_ size: DynamicTypeSize) -> CGFloat {
            let host = UIHostingController(rootView: TextSizeControl().dynamicTypeSize(size))
            return host.sizeThatFits(in: CGSize(width: 320, height: 2000)).height
        }
        #expect(height(.xSmall) == height(.accessibility5))
    }

    @Test func everyButtonIsAtLeast44PointsHighAtTheLargestSize() {
        let host = UIHostingController(rootView: TextSizeControl().dynamicTypeSize(.accessibility5))
        let size = host.sizeThatFits(in: CGSize(width: 320, height: 2000))
        // Title row plus button row, each at least 44 points, with the gap between.
        #expect(size.height >= 44 + 12 + 44)
        #expect(size.width <= 320)
    }
}
