import Foundation
import ImageIO
import Intents
import UniformTypeIdentifiers
import UserNotifications

/// Shows the hob that sent a notification in place of Hobwork's icon, the way Pushover shows
/// each application's icon: the notification becomes a communication notification from that
/// hob, so iOS and macOS draw the hob's icon as the sender's picture with a small Hobwork icon
/// in its corner. Needs the Communication Notifications entitlement; without it, or without an
/// icon, the notification shows as before.
enum HobSender {
    static func isHobName(_ name: String) -> Bool {
        name.range(of: "^[a-z0-9][a-z0-9._-]{0,63}$", options: .regularExpression) != nil
    }

    /// Whose icon to show: the hob an `icon` path names (`/api/projects/<hob>/icon`, which the
    /// notify hob sets for the app it sends for), else the hob that sent the notification.
    static func hob(userInfo: [AnyHashable: Any]) -> String? {
        guard let payload = NotificationPayload(userInfo: userInfo) else { return nil }
        return hob(icon: payload.icon, project: payload.project)
    }

    static func hob(icon: String?, project: String?) -> String? {
        if let icon, let path = URLComponents(string: icon)?.path {
            let parts = path.split(separator: "/").map(String.init)
            if parts.count == 4, parts[0] == "api", parts[1] == "projects", parts[3] == "icon",
               isHobName(parts[2]) {
                return parts[2]
            }
        }
        guard let project, isHobName(project) else { return nil }
        return project
    }

    /// The hob's icon from the cache in the app group, fetched again once a day. A stale copy
    /// is better than Hobwork's icon when the host does not answer.
    static func icon(_ hob: String, host: URL? = nil, now: Date = .now) async -> Data? {
        guard isHobName(hob) else { return nil }
        let file = cacheDirectory.appending(path: "\(hob)@512.png")
        let cached = try? Data(contentsOf: file)
        if cached != nil, let modified = (try? file.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate,
           now.timeIntervalSince(modified) < maxAge {
            return cached
        }
        guard let pairing = StoredPairing.load(), host == nil || host == pairing.host,
              let fresh = await HostAPI(host: pairing.host, token: pairing.credentials.token).hobIcon(hob)
        else { return cached }
        try? FileManager.default.createDirectory(at: cacheDirectory, withIntermediateDirectories: true)
        try? fresh.write(to: file, options: .atomic)
        return fresh
    }

    /// The same notification, sent by the hob. The title stays the title: it is the sender's
    /// name, which iOS shows in bold where the title was.
    static func content(_ content: UNMutableNotificationContent, hob: String, icon: Data) -> UNNotificationContent {
        let id = "hobwork.hob.\(hob)"
        let image = INImage(imageData: circleSafe(icon))
        let sender = INPerson(
            personHandle: INPersonHandle(value: id, type: .unknown),
            nameComponents: nil,
            displayName: content.title.isEmpty ? hob.split(separator: "-").map(\.localizedCapitalized).joined(separator: " ") : content.title,
            image: image,
            contactIdentifier: nil,
            customIdentifier: id
        )
        let intent = INSendMessageIntent(
            recipients: nil,
            outgoingMessageType: .outgoingMessageText,
            content: content.body,
            speakableGroupName: nil,
            conversationIdentifier: content.threadIdentifier.isEmpty ? id : content.threadIdentifier,
            serviceName: nil,
            sender: sender,
            attachments: nil
        )
        // Not available on macOS, which takes the sender's own image.
        #if !os(macOS)
            intent.setImage(image, forParameterNamed: \.sender)
        #endif
        let interaction = INInteraction(intent: intent, response: nil)
        interaction.direction = .incoming
        interaction.donate(completion: nil)
        return (try? content.updating(from: intent)) ?? content
    }

    /// How much of the sender's picture the icon takes. The system crops that picture to a
    /// circle, and at this size a square icon with rounded corners, as app icons are drawn,
    /// stays inside it.
    static let iconScale = 0.8

    /// The icon made smaller on a larger square, so the circle does not cut its edges. The
    /// margin takes the color of the icon's corner. Data that is not an image comes back as is.
    static func circleSafe(_ icon: Data) -> Data {
        guard let source = CGImageSourceCreateWithData(icon as CFData, nil),
              let image = CGImageSourceCreateImageAtIndex(source, 0, nil),
              let corner = image.cropping(to: CGRect(x: 0, y: 0, width: 1, height: 1))
        else { return icon }
        let side = max(image.width, image.height)
        guard let context = CGContext(
            data: nil, width: side, height: side, bitsPerComponent: 8, bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return icon }
        let canvas = CGRect(x: 0, y: 0, width: side, height: side)
        context.interpolationQuality = .high
        context.draw(corner, in: canvas)
        let width = Double(image.width) * iconScale
        let height = Double(image.height) * iconScale
        context.draw(image, in: CGRect(
            x: (Double(side) - width) / 2, y: (Double(side) - height) / 2, width: width, height: height
        ))
        let output = NSMutableData()
        guard let result = context.makeImage(),
              let destination = CGImageDestinationCreateWithData(output, UTType.png.identifier as CFString, 1, nil)
        else { return icon }
        CGImageDestinationAddImage(destination, result, nil)
        return CGImageDestinationFinalize(destination) ? output as Data : icon
    }

    /// Icons are kept by hob name, and another host's hob of the same name has its own.
    static func clearIcons() {
        try? FileManager.default.removeItem(at: cacheDirectory)
    }

    private static let maxAge: TimeInterval = 24 * 60 * 60

    private static var cacheDirectory: URL {
        AppGroup.containerURL.appending(path: "Library/Caches/HobIcons", directoryHint: .isDirectory)
    }
}
