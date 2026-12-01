import CoreGraphics
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers
import UserNotifications
@testable import Hobwork

struct HobSenderTests {
    @Test func usesTheHobThatSentIt() {
        #expect(HobSender.hob(icon: nil, project: "sower") == "sower")
    }

    /// The notify hob sends for other apps and names their icon.
    @Test func usesTheHobTheIconPathNames() {
        #expect(HobSender.hob(icon: "/api/projects/seedlink/icon?size=64", project: "notify") == "seedlink")
        #expect(HobSender.hob(icon: "/api/projects/home-sync/icon", project: "notify") == "home-sync")
    }

    @Test func fallsBackToTheSenderForOtherIcons() {
        #expect(HobSender.hob(icon: "https://example.com/a.png", project: "notify") == "notify")
        #expect(HobSender.hob(icon: "/api/projects/../icon", project: "notify") == "notify")
        #expect(HobSender.hob(icon: "/api/projects/Bad Name/icon", project: "mam") == "mam")
    }

    @Test func noHobWithoutAName() {
        #expect(HobSender.hob(icon: nil, project: nil) == nil)
        #expect(HobSender.hob(icon: nil, project: "../etc") == nil)
    }

    @Test func readsThePushPayload() {
        let payload = NotificationPayload(id: "n_1", project: "notify", actions: nil, icon: "/api/projects/sower/icon?size=64")
        #expect(HobSender.hob(userInfo: [NotificationPayload.userInfoKey: payload.userInfoValue]) == "sower")
    }

    /// Without the entitlement, as in tests, the notification keeps its text.
    @Test func keepsTheText() {
        let content = UNMutableNotificationContent()
        content.title = "Download stalled"
        content.body = "Dune is stuck at 40%"
        let shown = HobSender.content(content, hob: "sower", icon: Data([0x89, 0x50, 0x4E, 0x47]))
        #expect(shown.body == "Dune is stuck at 40%")
    }

    /// A green square on a blue corner: the green moves in from the edges, blue fills the margin.
    @Test func leavesAMarginForTheCircleCrop() throws {
        let space = CGColorSpaceCreateDeviceRGB()
        let info = CGImageAlphaInfo.premultipliedLast.rawValue
        let drawing = try #require(CGContext(data: nil, width: 100, height: 100, bitsPerComponent: 8, bytesPerRow: 400, space: space, bitmapInfo: info))
        drawing.setFillColor(red: 0, green: 1, blue: 0, alpha: 1)
        drawing.fill(CGRect(x: 0, y: 0, width: 100, height: 100))
        drawing.setFillColor(red: 0, green: 0, blue: 1, alpha: 1)
        drawing.fill(CGRect(x: 0, y: 99, width: 1, height: 1))
        let png = NSMutableData()
        let destination = try #require(CGImageDestinationCreateWithData(png, UTType.png.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(destination, try #require(drawing.makeImage()), nil)
        #expect(CGImageDestinationFinalize(destination))

        let source = try #require(CGImageSourceCreateWithData(HobSender.circleSafe(png as Data) as CFData, nil))
        let result = try #require(CGImageSourceCreateImageAtIndex(source, 0, nil))
        #expect(result.width == 100 && result.height == 100)
        let reading = try #require(CGContext(data: nil, width: 100, height: 100, bitsPerComponent: 8, bytesPerRow: 400, space: space, bitmapInfo: info))
        reading.draw(result, in: CGRect(x: 0, y: 0, width: 100, height: 100))
        let pixels = try #require(reading.data).bindMemory(to: UInt8.self, capacity: 40_000)
        func isGreen(_ x: Int, _ y: Int) -> Bool { pixels[y * 400 + x * 4 + 1] > 200 }
        #expect(isGreen(50, 50))
        #expect(isGreen(15, 50))
        #expect(!isGreen(5, 50))
        #expect(!isGreen(50, 95))
    }

    @Test func keepsDataThatIsNotAnImage() {
        #expect(HobSender.circleSafe(Data([1, 2, 3])) == Data([1, 2, 3]))
    }
}
