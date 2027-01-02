import SwiftUI

/// What changed in the app, newest first, in plain words.
enum ReleaseNotes {
    struct Entry: Identifiable {
        var title: String
        var notes: [String]

        var id: String { title }
    }

    static let entries = [
        Entry(title: "January 2027", notes: [
            "Add another host in Settings and switch between hosts without signing in again.",
        ]),
        Entry(title: "December 2026", notes: [
            "Widgets keep the last content, with its time, while your host can't be reached.",
            "A link opened before you connect is opened once you do.",
            "The app lock now covers sheets and alerts too.",
            "Settings has What's New, Licenses and Export My Data.",
            "Errors are written in plain words.",
        ]),
    ]
}

struct WhatsNewView: View {
    var body: some View {
        List {
            ForEach(ReleaseNotes.entries) { entry in
                Section(entry.title) {
                    ForEach(entry.notes, id: \.self) { Text($0) }
                }
            }
        }
        .navigationTitle("What's New")
    }
}

struct LicensesView: View {
    static let license = """
        MIT License

        Copyright (c) 2026 Kaan Barmore-Genc

        Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

        The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

        THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
        """

    var body: some View {
        List {
            Section("Hobwork") { Text(Self.license).font(.footnote) }
            Section {
                Text("No other third-party code or icons are built into this app. Symbols are Apple's SF Symbols.")
            }
        }
        .navigationTitle("Licenses")
    }
}

/// What this device keeps about you. Never the device token or a key: what the hobs keep
/// stays on the host.
struct DeviceDataExport: Codable, Equatable {
    var appVersion: String
    var host: String?
    var deviceName: String?
    var appearance: String
    var textSize: String
    var requireFaceID: Bool

    func write(to directory: URL = FileManager.default.temporaryDirectory) throws -> URL {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        let file = directory.appending(path: "Hobwork data.json")
        try encoder.encode(self).write(to: file, options: .atomic)
        return file
    }
}

/// Writes the file, then offers it in the share sheet.
struct ExportDataRow: View {
    let model: AppModel

    @State private var file: URL?

    var body: some View {
        Group {
            if let file {
                ShareLink(item: file) { Label("Export My Data", systemImage: "square.and.arrow.up") }
            } else {
                Label("Export My Data", systemImage: "square.and.arrow.up").foregroundStyle(.secondary)
            }
        }
        .task { file = try? export.write() }
    }

    private var export: DeviceDataExport {
        DeviceDataExport(
            appVersion: AppModel.appVersion,
            host: model.pairing?.host.absoluteString,
            deviceName: model.pairing?.credentials.name,
            appearance: HobAppearanceSetting.shared.mode.rawValue,
            textSize: TextSizeSetting.stored().title,
            requireFaceID: UserDefaults.standard.bool(forKey: "requireFaceID")
        )
    }
}
