import SwiftUI

/// Sorting and filtering for the Hob Permissions screen; no UIKit so the Mac builds it too.
enum HobPermissionList {
    /// Hob keys sorted by the hob's name, kept when the name contains the query (ignoring case).
    static func hobs(_ all: [String: [String: Bool]], query: String) -> [String] {
        let needle = query.trimmingCharacters(in: .whitespaces).lowercased()
        return all.keys
            .filter { needle.isEmpty || hobName($0).lowercased().contains(needle) }
            .sorted { hobName($0).localizedCaseInsensitiveCompare(hobName($1)) == .orderedAscending }
    }

    /// Keys are `<apps host>/<hob>`.
    static func hobName(_ key: String) -> String {
        String(key.split(separator: "/").last ?? Substring(key))
    }

    static func symbol(for key: String) -> String {
        switch key {
        case "alarms": "alarm"
        case "camera": "camera"
        case "clipboard.read": "doc.on.clipboard"
        case "nfc.write": "wave.3.right"
        case "homekit.read", "homekit.write", "homekit.control": "homekit"
        default: "lock"
        }
    }
}

/// What each hob may do in the app, as answered when the hob first asked.
struct HobPermissionsView: View {
    let router: BridgeRouter

    @State private var answers: [String: [String: Bool]] = [:]
    @State private var query = ""

    var body: some View {
        let hobs = HobPermissionList.hobs(answers, query: query)
        List {
            ForEach(Array(hobs.enumerated()), id: \.element) { index, hob in
                Section {
                    ForEach(answers[hob, default: [:]].keys.sorted(), id: \.self) { key in
                        Toggle(isOn: binding(hob: hob, key: key)) {
                            Label(router.permissionLabels[key] ?? key, systemImage: HobPermissionList.symbol(for: key))
                        }
                        .lightTap(onChangeOf: answers[hob]?[key])
                    }
                    Button("Ask Again") {
                        router.permissions.forget(hob: hob)
                        load()
                    }
                } header: {
                    Text(HobGrid.displayName(HobPermissionList.hobName(hob)))
                } footer: {
                    if index == 0 {
                        Text("Hobs ask before they use the camera, read your clipboard, write NFC tags or set alarms and timers. Turn a switch off to stop a hob. Ask Again forgets your answers for that hob.")
                    }
                }
            }
        }
        .overlay {
            if answers.isEmpty {
                ContentUnavailableView("No Permissions Yet", systemImage: "hand.raised", description: Text("When a hob first asks to use the camera, clipboard, NFC, alarms or your Home, your answer is listed here."))
            } else if hobs.isEmpty {
                ContentUnavailableView.search(text: query)
            }
        }
        .navigationTitle("Hob Permissions")
        #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
        #endif
        .searchable(text: $query)
        .task { load() }
    }

    private func load() {
        answers = router.permissions.all
    }

    private func binding(hob: String, key: String) -> Binding<Bool> {
        Binding(
            get: { answers[hob]?[key] ?? false },
            set: { allowed in
                router.permissions.set(allowed, hob: hob, key: key)
                load()
            }
        )
    }
}
