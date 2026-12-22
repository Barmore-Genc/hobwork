import CoreImage
import Foundation
import ImageIO
import UniformTypeIdentifiers
import Vision

protocol BackgroundRemoving: Sendable {
    /// A PNG of what stands out in the picture, everything else see-through, or nil when nothing stands out.
    func removeBackground(_ image: Data) async throws -> Data?
}

/// Apple Vision on the phone. Nothing leaves the device.
struct VisionBackgroundRemover: BackgroundRemoving {
    static let maxDimension = 1600

    func removeBackground(_ image: Data) async throws -> Data? {
        try await Task.detached(priority: .userInitiated) {
            let picture = try Self.upright(image)
            let request = VNGenerateForegroundInstanceMaskRequest()
            let handler = VNImageRequestHandler(cgImage: picture)
            try handler.perform([request])
            guard let found = request.results?.first, !found.allInstances.isEmpty else { return nil }
            let cut = try found.generateMaskedImage(ofInstances: found.allInstances, from: handler, croppedToInstancesExtent: true)
            let colors = CGColorSpace(name: CGColorSpace.sRGB)!
            return CIContext().pngRepresentation(of: CIImage(cvPixelBuffer: cut), format: .RGBA8, colorSpace: colors)
        }.value
    }

    /// The picture turned the way it was taken and no larger than `maxDimension`.
    static func upright(_ image: Data) throws -> CGImage {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxDimension,
        ]
        guard let source = CGImageSourceCreateWithData(image as CFData, nil),
              let picture = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
        else { throw BridgeError.failed("That is not a picture") }
        return picture
    }
}

/// `image`: cuts the subject out of a picture on the phone. Not sensitive: the page already has the picture.
@MainActor
final class ImageBridge: BridgeCapability {
    let name = "image"
    let methods = ["removeBackground"]
    static let imageLimit = 20_000_000
    private let remover: any BackgroundRemoving

    init(remover: any BackgroundRemoving = VisionBackgroundRemover()) {
        self.remover = remover
    }

    func call(_ method: String, args: JSONValue, context: BridgeContext) async throws -> JSONValue {
        guard let image = try args.data("data", limit: Self.imageLimit), !image.isEmpty else { throw BridgeError.failed("data is required") }
        guard let cut = try await remover.removeBackground(image) else { throw BridgeError.failed("Nothing in the picture stands out from its background") }
        return .object(["data": .string(cut.base64EncodedString()), "type": .string("image/png")])
    }
}
