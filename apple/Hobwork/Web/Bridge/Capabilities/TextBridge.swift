import Foundation
import Vision

/// One recognised line; `bounds` are fractions of the picture with y measured from the top.
struct TextLine: Equatable {
    var text: String
    var confidence: Double
    var x: Double
    var y: Double
    var width: Double
    var height: Double
}

struct TextCode: Equatable {
    var payload: String
    var symbology: String
}

struct TextReading: Equatable {
    var lines: [TextLine]
    var codes: [TextCode]
}

protocol TextRecognizing: Sendable {
    func recognize(_ image: Data, customWords: [String]) async throws -> TextReading
}

/// Apple Vision on the phone. Nothing leaves the device.
struct VisionTextRecognizer: TextRecognizing {
    func recognize(_ image: Data, customWords: [String]) async throws -> TextReading {
        try await Task.detached(priority: .userInitiated) {
            let text = VNRecognizeTextRequest()
            text.recognitionLevel = .accurate
            text.usesLanguageCorrection = true
            text.customWords = customWords
            if #available(iOS 16.0, macOS 13.0, *) { text.automaticallyDetectsLanguage = true }
            let barcodes = VNDetectBarcodesRequest()
            let handler = VNImageRequestHandler(data: image)
            try handler.perform([text, barcodes])
            let lines = (text.results ?? []).compactMap { observation -> TextLine? in
                guard let top = observation.topCandidates(1).first else { return nil }
                let box = observation.boundingBox
                return TextLine(text: top.string, confidence: Double(top.confidence), x: box.minX, y: 1 - box.maxY, width: box.width, height: box.height)
            }
            let codes = (barcodes.results ?? []).compactMap { code -> TextCode? in
                guard let payload = code.payloadStringValue else { return nil }
                return TextCode(payload: payload, symbology: code.symbology.rawValue.replacingOccurrences(of: "VNBarcodeSymbology", with: "").lowercased())
            }
            return TextReading(lines: lines, codes: codes)
        }.value
    }
}

/// `text`: reads the words and barcodes in a picture on the phone, for pages that cannot
/// read a label or a screenshot themselves. Not sensitive: the page already has the picture.
@MainActor
final class TextBridge: BridgeCapability {
    let name = "text"
    let methods = ["read"]
    static let imageLimit = 20_000_000
    static let wordLimit = 200
    private let recognizer: any TextRecognizing

    init(recognizer: any TextRecognizing = VisionTextRecognizer()) {
        self.recognizer = recognizer
    }

    func call(_ method: String, args: JSONValue, context: BridgeContext) async throws -> JSONValue {
        guard let image = try args.data("data", limit: Self.imageLimit), !image.isEmpty else { throw BridgeError.failed("data is required") }
        let words = (args["customWords"]?.arrayValue ?? []).compactMap(\.stringValue)
        guard words.count <= Self.wordLimit else { throw BridgeError.failed("customWords has at most \(Self.wordLimit) words") }
        let reading = try await recognizer.recognize(image, customWords: words)
        return Self.answer(reading)
    }

    /// Top to bottom, then left to right (lines that sit within half a line height of each other count as one row).
    static func answer(_ reading: TextReading) -> JSONValue {
        let lines = reading.lines.sorted { a, b in
            abs(a.y - b.y) < min(a.height, b.height) / 2 ? a.x < b.x : a.y < b.y
        }
        return .object([
            "text": .string(lines.map(\.text).joined(separator: "\n")),
            "lines": .array(lines.map { line in
                .object([
                    "text": .string(line.text),
                    "confidence": .number(line.confidence),
                    "bounds": .object(["x": .number(line.x), "y": .number(line.y), "width": .number(line.width), "height": .number(line.height)]),
                ])
            }),
            "codes": .array(reading.codes.map { .object(["payload": .string($0.payload), "symbology": .string($0.symbology)]) }),
        ])
    }
}
