// Makes the tinted Home Screen icon from an app icon: the same art in gray on black, which
// iOS colors itself. Usage: xcrun swift scripts/tinted-icon.swift icon.png AppIcon-tinted.png
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

let paths = CommandLine.arguments.dropFirst()
guard paths.count == 2,
      let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: paths.first!) as CFURL, nil),
      let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
else { fatalError("usage: tinted-icon.swift <icon.png> <out.png>") }

let width = image.width, height = image.height
var pixels = [UInt8](repeating: 0, count: width * height * 4)
var gray = [UInt8](repeating: 0, count: width * height)
pixels.withUnsafeMutableBytes { buffer in
    let context = CGContext(
        data: buffer.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
        space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    )!
    context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
}
// The strongest channel keeps blue and purple lines as bright as yellow ones. The corner
// pixel is the background, which becomes black.
func strength(_ i: Int) -> Int { Int(max(pixels[i * 4], pixels[i * 4 + 1], pixels[i * 4 + 2])) }
let floor = strength(0) + 8
let peak = (0 ..< width * height).reduce(floor + 1) { max($0, strength($1)) }
for i in 0 ..< width * height {
    gray[i] = UInt8(max(0, strength(i) - floor) * 255 / (peak - floor))
}
let output = gray.withUnsafeMutableBytes { buffer in
    CGContext(
        data: buffer.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width,
        space: CGColorSpaceCreateDeviceGray(),
        bitmapInfo: CGImageAlphaInfo.none.rawValue
    )!.makeImage()!
}
let destination = CGImageDestinationCreateWithURL(
    URL(fileURLWithPath: paths.last!) as CFURL, UTType.png.identifier as CFString, 1, nil
)!
CGImageDestinationAddImage(destination, output, nil)
guard CGImageDestinationFinalize(destination) else { fatalError("could not write the icon") }
