import Foundation
import Testing
@testable import Hobwork

struct FamilyTileTests {
    @Test func pressedTileShrinksAndDims() {
        #expect(FamilyTileButton.scale(pressed: true, reduceMotion: false) == 0.98)
        #expect(FamilyTileButton.scale(pressed: false, reduceMotion: false) == 1)
        #expect(FamilyTileButton.opacity(pressed: true) < 1)
        #expect(FamilyTileButton.opacity(pressed: false) == 1)
    }

    @Test func reduceMotionKeepsTheDimButNotTheShrink() {
        #expect(FamilyTileButton.scale(pressed: true, reduceMotion: true) == 1)
        #expect(FamilyTileButton.opacity(pressed: true) < 1)
    }

    @Test func hobTilesUseTheTileStyleNotPlain() throws {
        let file = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Hobwork/Views/HobsView.swift")
        let source = try String(contentsOf: file, encoding: .utf8)
        #expect(source.contains("buttonStyle(FamilyTileButton())"))
        #expect(!source.contains("buttonStyle(.plain)"))
    }
}

struct LargeTextLayoutTests {
    private func source(_ path: String) throws -> String {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        return try String(contentsOf: root.appendingPathComponent(path), encoding: .utf8)
    }

    @Test func exitDemoSitsInTheTopBar() throws {
        let views = try source("Hobwork/Demo/DemoViews.swift")
        #expect(views.contains("ToolbarItem(placement: .topBarTrailing)"))
        #expect(views.contains("Button(\"Exit Demo\") { model.exitDemo() }"))
        #expect(!views.contains("safeAreaInset"))
    }

    @Test func hobTilesGrowWithAccessibilityTextSizes() throws {
        #expect(try source("Hobwork/Views/HobsView.swift").contains("maxHeight: textSize.isAccessibilitySize ? nil : 116"))
    }
}
