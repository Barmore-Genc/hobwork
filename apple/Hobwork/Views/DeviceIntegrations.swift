#if os(iOS)
    import CoreSpotlight
    import LocalAuthentication
    import SwiftUI
    import UIKit
    import UniformTypeIdentifiers

    /// The app icon's quick actions and the hobs in iPhone search, both set after each hob list load.
    @MainActor
    enum HobShortcuts {
        static let quickActionType = "dev.bgenc.hobwork.hob"
        static var open: ((String) -> Void)?

        static func update(_ hobs: [HostHob]) {
            UIApplication.shared.shortcutItems = HobGrid.quickActionHobs(hobs).map {
                UIApplicationShortcutItem(
                    type: quickActionType,
                    localizedTitle: HobGrid.displayName($0),
                    localizedSubtitle: nil,
                    icon: UIApplicationShortcutIcon(systemImageName: "square.grid.2x2"),
                    userInfo: ["hob": $0 as NSString]
                )
            }
            let items = hobs.map { hob -> CSSearchableItem in
                let attributes = CSSearchableItemAttributeSet(contentType: .content)
                attributes.title = HobGrid.displayName(hob.hob)
                attributes.contentDescription = "Hob in Hobwork"
                return CSSearchableItem(uniqueIdentifier: HobGrid.spotlightIdentifier(hob.hob), domainIdentifier: "hobs", attributeSet: attributes)
            }
            let index = CSSearchableIndex.default()
            index.deleteSearchableItems(withDomainIdentifiers: ["hobs"]) { _ in
                index.indexSearchableItems(items)
            }
        }

        static func clear() {
            UIApplication.shared.shortcutItems = []
            CSSearchableIndex.default().deleteSearchableItems(withDomainIdentifiers: ["hobs"])
        }

        static func perform(_ item: UIApplicationShortcutItem) -> Bool {
            guard item.type == quickActionType, let hob = item.userInfo?["hob"] as? String else { return false }
            open?(hob)
            return true
        }
    }

    final class QuickActionSceneDelegate: NSObject, UIWindowSceneDelegate {
        func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
            if let item = options.shortcutItem { _ = MainActor.assumeIsolated { HobShortcuts.perform(item) } }
        }

        func windowScene(_ windowScene: UIWindowScene, performActionFor shortcutItem: UIApplicationShortcutItem, completionHandler: @escaping (Bool) -> Void) {
            completionHandler(MainActor.assumeIsolated { HobShortcuts.perform(shortcutItem) })
        }
    }

    /// Covers the app after a minute away when Settings says so, and in the app switcher.
    struct LockCover: ViewModifier {
        @AppStorage("requireFaceID") private var enabled = false
        @Environment(\.scenePhase) private var phase
        @State private var locked = UserDefaults.standard.bool(forKey: "requireFaceID")
        @State private var leftAt: Date?

        func body(content: Content) -> some View {
            content
                .overlay {
                    if enabled, locked || phase != .active {
                        VStack(spacing: 16) {
                            Image(systemName: "lock.fill").font(.largeTitle)
                            Text("Hobwork is locked").font(.title3.weight(.semibold))
                            if phase == .active {
                                Button("Unlock", action: unlock)
                                    .buttonStyle(FamilyPrimaryButton())
                                    .padding(.horizontal, 32)
                            }
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(Color(.systemBackground))
                    }
                }
                .onChange(of: phase) { _, new in
                    if new == .background { leftAt = Date() }
                    if new == .active {
                        if AppRules.needsLock(enabled: enabled, secondsAway: leftAt.map { Date().timeIntervalSince($0) } ?? 0) { locked = true }
                        if enabled, locked { unlock() }
                    }
                }
        }

        private func unlock() {
            let context = LAContext()
            context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "Unlock Hobwork") { ok, _ in
                if ok { DispatchQueue.main.async { locked = false } }
            }
        }
    }
#endif
