import Foundation
import Testing
@testable import Hobwork

@MainActor
struct TextBridgeTests {
    struct Fake: TextRecognizing {
        var reading: TextReading
        func recognize(_ image: Data, customWords: [String]) async throws -> TextReading { reading }
    }

    let policy = LinkPolicy(host: URL(string: "https://hobwork.example.com")!)

    func call(_ reading: TextReading, _ args: JSONValue) async throws -> JSONValue {
        let bridge = TextBridge(recognizer: Fake(reading: reading))
        let origin = policy.hobOrigin(scheme: "https", host: "wickula.apps.hobwork.example.com", port: nil)!
        return try await bridge.call("read", args: args, context: BridgeContext(origin: origin, presenter: FakePresenter(), emit: { _, _ in }))
    }

    static let picture = JSONValue.string(Data("picture".utf8).base64EncodedString())

    @Test func linesAreSortedTopToBottomThenLeftToRightAndTheBarcodeIsReturned() async throws {
        let reading = TextReading(
            lines: [
                TextLine(text: "second row right", confidence: 0.9, x: 0.6, y: 0.31, width: 0.3, height: 0.05),
                TextLine(text: "first row", confidence: 0.99, x: 0.1, y: 0.1, width: 0.4, height: 0.05),
                TextLine(text: "second row left", confidence: 0.8, x: 0.1, y: 0.30, width: 0.3, height: 0.05),
            ],
            codes: [TextCode(payload: "0123456789012", symbology: "ean13")]
        )
        let answer = try await call(reading, .object(["data": Self.picture]))
        #expect(answer["text"]?.stringValue == "first row\nsecond row left\nsecond row right")
        #expect(answer["lines"]?.arrayValue?.first?["bounds"]?["y"]?.numberValue == 0.1)
        #expect(answer["codes"]?.arrayValue?.first?["payload"]?.stringValue == "0123456789012")
    }

    @Test func noPictureOrTooManyWordsIsRefused() async throws {
        await #expect(throws: BridgeError.self) { _ = try await call(TextReading(lines: [], codes: []), .object([:])) }
        let words = JSONValue.array((0 ... 200).map { .string("w\($0)") })
        await #expect(throws: BridgeError.self) { _ = try await call(TextReading(lines: [], codes: []), .object(["data": Self.picture, "customWords": words])) }
    }

    @Test func bothAppsRegisterIt() throws {
        let hobApp = try String(contentsOfFile: #filePath.replacingOccurrences(of: "HobworkTests/TextBridgeTests.swift", with: "HobApp/HobAppModel.swift"), encoding: .utf8)
        let app = try String(contentsOfFile: #filePath.replacingOccurrences(of: "HobworkTests/TextBridgeTests.swift", with: "Hobwork/App/AppModel.swift"), encoding: .utf8)
        #expect(hobApp.contains("router.register(TextBridge())"))
        #expect(app.contains("router.register(TextBridge())"))
    }
}
