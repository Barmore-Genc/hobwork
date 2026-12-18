import Foundation
import Testing
import UIKit
@testable import Hobwork

/// Rule 5.14: inside the iPhone apps page text follows the phone's text size, and the page
/// cannot be pinch-zoomed.
@MainActor
struct TextSizeTests {
    @Test func largeIsOneHundredPercentAndTheLargestIs310() {
        #expect(WebController.textSizePercent(for: .large) == 100)
        #expect(WebController.textSizePercent(for: .accessibilityExtraExtraExtraLarge) == 310)
    }

    @Test func everyTextSizeHasItsPercent() {
        let sizes: [(UIContentSizeCategory, Int)] = [
            (.extraSmall, 82),
            (.small, 88),
            (.medium, 94),
            (.large, 100),
            (.extraLarge, 112),
            (.extraExtraLarge, 124),
            (.extraExtraExtraLarge, 135),
            (.accessibilityMedium, 160),
            (.accessibilityLarge, 190),
            (.accessibilityExtraLarge, 235),
            (.accessibilityExtraExtraLarge, 275),
            (.accessibilityExtraExtraExtraLarge, 310),
        ]
        for (category, percent) in sizes {
            #expect(WebController.textSizePercent(for: category) == percent, "\(category)")
        }
    }

    @Test func theScriptSetsTheTextSizeAdjust() {
        #expect(
            WebController.textSizeScript(percent: 100)
                == "document.documentElement.style.webkitTextSizeAdjust = \"100%\""
        )
        #expect(
            WebController.textSizeScript(percent: 310)
                == "document.documentElement.style.webkitTextSizeAdjust = \"310%\""
        )
    }

    @Test func pinchZoomIsOffInsideTheApp() {
        let web = WebController()
        #expect(web.webView.scrollView.bouncesZoom == false)
        #expect(web.webView.scrollView.pinchGestureRecognizer?.isEnabled != true)
    }
}
