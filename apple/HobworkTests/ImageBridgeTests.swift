import CoreGraphics
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers
@testable import Hobwork

@MainActor
struct ImageBridgeTests {
    struct Fake: BackgroundRemoving {
        var answer: Data?
        func removeBackground(_ image: Data) async throws -> Data? { answer }
    }

    let policy = LinkPolicy(host: URL(string: "https://hobwork.example.com")!)

    func call(_ answer: Data?, _ args: JSONValue) async throws -> JSONValue {
        let bridge = ImageBridge(remover: Fake(answer: answer))
        let origin = policy.hobOrigin(scheme: "https", host: "wickula.apps.hobwork.example.com", port: nil)!
        return try await bridge.call("removeBackground", args: args, context: BridgeContext(origin: origin, presenter: FakePresenter(), emit: { _, _ in }))
    }

    static let picture = JSONValue.string(Data("picture".utf8).base64EncodedString())

    @Test func theCutOutComesBackAsAPng() async throws {
        let answer = try await call(Data("cut".utf8), .object(["data": Self.picture]))
        #expect(answer["data"]?.stringValue == Data("cut".utf8).base64EncodedString())
        #expect(answer["type"]?.stringValue == "image/png")
    }

    @Test func noPictureOrNothingToCutOutIsRefused() async throws {
        await #expect(throws: BridgeError.self) { _ = try await call(Data("cut".utf8), .object([:])) }
        await #expect(throws: BridgeError.self) { _ = try await call(nil, .object(["data": Self.picture])) }
    }

    @Test func aBigPictureIsMadeSmallerAndSomethingElseIsRefused() throws {
        let drawing = CGContext(data: nil, width: 4000, height: 2000, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        let png = NSMutableData()
        let out = CGImageDestinationCreateWithData(png, UTType.png.identifier as CFString, 1, nil)!
        CGImageDestinationAddImage(out, drawing.makeImage()!, nil)
        #expect(CGImageDestinationFinalize(out))
        let small = try VisionBackgroundRemover.upright(png as Data)
        #expect(small.width == 1600)
        #expect(small.height == 800)
        #expect(throws: BridgeError.self) { _ = try VisionBackgroundRemover.upright(Data("words".utf8)) }
    }

    @Test func bothAppsRegisterIt() throws {
        let hobApp = try String(contentsOfFile: #filePath.replacingOccurrences(of: "HobworkTests/ImageBridgeTests.swift", with: "HobApp/HobAppModel.swift"), encoding: .utf8)
        let app = try String(contentsOfFile: #filePath.replacingOccurrences(of: "HobworkTests/ImageBridgeTests.swift", with: "Hobwork/App/AppModel.swift"), encoding: .utf8)
        #expect(hobApp.contains("router.register(ImageBridge())"))
        #expect(app.contains("router.register(ImageBridge())"))
    }
}
