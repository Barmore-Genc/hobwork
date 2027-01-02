#if os(iOS)
    import SwiftUI
    import UIKit

    /// The Hobs tab: every hob as an equal tile, favorites first.
    /// The web pages the Hobs tab's More menu opens.
enum HobsMenuItem: CaseIterable {
    case manage, deleted

    var title: String {
        switch self {
        case .manage: "Manage on Web"
        case .deleted: "Deleted Hobs"
        }
    }

    var symbol: String {
        switch self {
        case .manage: "slider.horizontal.3"
        case .deleted: "trash"
        }
    }

    var path: String {
        switch self {
        case .manage: "/"
        case .deleted: "/deleted"
        }
    }
}

struct HobsView: View {
        let model: AppModel

        @State private var query = ""
        @State private var sizingText = false
        @State private var askingAlerts = false
        @AppStorage("declinedAlerts") private var declinedAlerts = false
        @Environment(\.dynamicTypeSize) private var textSize

        private var columns: [GridItem] {
            textSize.isAccessibilitySize ? [GridItem(.flexible())] : [GridItem(.adaptive(minimum: 150), spacing: 12)]
        }

        var body: some View {
            let sections = HobGrid.sections(model.hobs.list, query: query)
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    if model.hobs.offline {
                        HStack {
                            Text("Can't reach your host. Showing the last list.")
                                .font(.subheadline)
                            Spacer(minLength: 8)
                            Button("Try Again") { Task { await model.hobs.load(api: model.api) } }
                                .font(.subheadline.weight(.semibold))
                        }
                        .padding(12)
                        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }
                    group("Favorites", sections.favorites)
                    group("All Hobs", sections.all)
                }
                .padding(16)
            }
            .refreshable { await model.hobs.load(api: model.api) }
            .starProblemAlert(model.hobs)
            .overlay {
                if model.hobs.list.isEmpty, model.hobs.loaded {
                    ContentUnavailableView("No Hobs Yet", systemImage: "square.grid.2x2", description: Text("Ask an agent to make one, then pull to refresh."))
                } else if sections.isEmpty, !model.hobs.list.isEmpty {
                    ContentUnavailableView.search(text: query)
                }
            }
            .navigationTitle("Hobs")
            .searchable(text: $query, isPresented: Bindable(model).hobSearching)
            // Closing search for a hob must not leave the list filtered with no field to clear it.
            .onChange(of: model.hobSearching) { _, searching in
                if !searching { query = "" }
            }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { sizingText = true } label: {
                        Label("Text Size", systemImage: "textformat.size").labelStyle(.iconOnly).frame(minWidth: 30, minHeight: 30)
                    }
                    .buttonStyle(.glass)
                }
                .sharedBackgroundVisibility(.hidden)
                ToolbarItem(placement: .primaryAction) {
                    if !model.demo { Menu {
                        ForEach(HobsMenuItem.allCases, id: \.self) { item in
                            Button(item.title, systemImage: item.symbol) { model.openLink(item.path) }
                        }
                    } label: {
                        Label("More", systemImage: "ellipsis.circle").labelStyle(.iconOnly).frame(minWidth: 30, minHeight: 30)
                    }
                    .buttonStyle(.glass) }
                }
                .sharedBackgroundVisibility(.hidden)
            }
            .sheet(isPresented: $sizingText) {
                NavigationStack {
                    ScrollView { TextSizeControl().padding(16) }
                        .navigationTitle("Text Size")
                        .navigationBarTitleDisplayMode(.inline)
                        .toolbar {
                            ToolbarItem(placement: .confirmationAction) {
                                Button("Done") { sizingText = false }
                            }
                        }
                }
                .presentationDetents([.height(240), .large])
            }
            .task(id: model.pairing?.host) {
                await model.hobs.load(api: model.api)
                await offerAlerts()
            }
            .alert("Get Alerts From Your Hobs?", isPresented: $askingAlerts) {
                Button("Allow") { Task { await model.notifier.requestAuthorization() } }
                Button("Not Now", role: .cancel) { declinedAlerts = true }
            } message: {
                Text("Hobs send alerts, for example when a print finishes. You can change this later in Settings, under Permissions.")
            }
        }

        /// Asks once there is a hob that could send something, and says why first.
        private func offerAlerts() async {
            guard !model.demo, !declinedAlerts, !model.hobs.list.isEmpty else { return }
            askingAlerts = await model.notifier.authorizationStatus() == .notDetermined
        }

        @ViewBuilder private func group(_ title: String, _ hobs: [HostHob]) -> some View {
            if !hobs.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    Text(title)
                        .font(.title3.weight(.semibold))
                        .accessibilityAddTraits(.isHeader)
                    LazyVGrid(columns: columns, spacing: 12) {
                        ForEach(hobs, id: \.hob) { hob in
                            tile(hob)
                        }
                    }
                }
            }
        }

        private func tile(_ hob: HostHob) -> some View {
            let starred = hob.starred == true
            return Button {
                model.openHob(hob.hob)
            } label: {
                VStack(alignment: .leading, spacing: 8) {
                    HobIcon(hob: hob.hob, api: model.api)
                    Text(HobGrid.displayName(hob.hob))
                        .font(.headline)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                    Spacer(minLength: 0)
                }
                .foregroundStyle(.primary)
                .padding(12)
                .frame(maxWidth: .infinity, minHeight: 128, maxHeight: textSize.isAccessibilitySize ? nil : 128, alignment: .topLeading)
                .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .contentShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
            }
            .buttonStyle(FamilyTileButton())
            .accessibilityLabel(starred ? "\(HobGrid.displayName(hob.hob)), favorite" : HobGrid.displayName(hob.hob))
            .contextMenu {
                Button(HobGrid.favoriteTitle(starred: starred), systemImage: starred ? "star.slash" : "star") {
                    Task { await model.hobs.toggleStar(hob.hob, api: model.api) }
                }
                Button("Open", systemImage: "arrow.up.forward.app") { model.openHob(hob.hob) }
                if let url = model.web.linkPolicy?.url(forPath: "/p/\(hob.hob)/") {
                    ShareLink("Share Link", item: url)
                }
            }
        }
    }

    /// The hob's rendered icon, or a grid symbol while there is none.
    struct HobIcon: View {
        let hob: String
        let api: HostAPI?

        @State private var image: UIImage?
        @MainActor private static var cache: [String: UIImage] = [:]

        var body: some View {
            Group {
                if let image {
                    Image(uiImage: image).resizable().scaledToFill()
                } else {
                    Image(systemName: (api == nil ? DemoData.symbols[hob] : nil) ?? "square.grid.2x2")
                        .font(.title2)
                        // The box is a fixed size, so the symbol stops growing before it spills out.
                        .dynamicTypeSize(...DynamicTypeSize.xLarge)
                        .foregroundStyle(.tint)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(Color.accentColor.opacity(0.12))
                }
            }
            .frame(width: 44, height: 44)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .accessibilityHidden(true)
            .task(id: hob) {
                if let cached = Self.cache[hob] {
                    image = cached
                } else if let data = await api?.hobIcon(hob), let loaded = UIImage(data: data) {
                    Self.cache[hob] = loaded
                    image = loaded
                }
            }
        }
    }
#endif
