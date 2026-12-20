#if os(iOS)
    import SwiftUI

    /// A hob or Hobwork page in the shared web view, inside the app's own bar.
    struct HobScreen: View {
        let model: AppModel

        private var web: WebController { model.web }

        private var hob: String? {
            guard let url = web.currentURL else { return nil }
            return web.linkPolicy?.hobOrigin(of: url)?.hob ?? HobGrid.hob(inPath: url.path())
        }

        /// A hob opened by a notification, a Live Activity or a link fills the screen. Its bar
        /// goes, and a round back button stays at the top left.
        static func showsBar(fullScreen: Bool) -> Bool { !fullScreen }

        /// Big enough to hit, whatever the hob draws behind it.
        static let backButtonSize: CGFloat = 44

        var body: some View {
            WebScreen(web: web)
                .navigationTitle(hob ?? web.title ?? "Hobwork")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar(.hidden, for: .tabBar)
                .toolbar(Self.showsBar(fullScreen: web.fullScreen) ? .automatic : .hidden, for: .navigationBar)
                .overlay(alignment: .topLeading) {
                    if !Self.showsBar(fullScreen: web.fullScreen) {
                        Button {
                            web.leaveFullScreen()
                            model.hobPath = []
                        } label: {
                            Image(systemName: "chevron.backward")
                                .font(.body.weight(.semibold))
                                .frame(width: Self.backButtonSize, height: Self.backButtonSize)
                                .background(.regularMaterial, in: Circle())
                        }
                        .accessibilityLabel("Back")
                        .padding(.leading, 12)
                        .padding(.top, 8)
                    }
                }
                .toolbar {
                    ToolbarItem(placement: .primaryAction) {
                        Menu {
                            Button("Reload", systemImage: "arrow.clockwise") { web.refresh() }
                            if let hob {
                                let starred = model.hobs.isStarred(hob)
                                Button(HobGrid.favoriteTitle(starred: starred), systemImage: starred ? "star.slash" : "star") {
                                    Task { await model.hobs.toggleStar(hob, api: model.api) }
                                }
                            }
                            if let url = web.currentURL {
                                ShareLink("Share Link", item: url)
                            }
                            if let hob {
                                Button("Manage Hob", systemImage: "gearshape") { web.open(link: "/projects/\(hob)") }
                            }
                        } label: {
                            Label("Hob Menu", systemImage: "ellipsis.circle")
                        }
                    }
                }
        }
    }

    /// A web view with the load error screen over it.
    struct WebScreen: View {
        let web: WebController

        var body: some View {
            ZStack {
                WebView(webView: web.webView)
                if let error = web.loadError {
                    ContentUnavailableView {
                        Label("Can't load Hobwork", systemImage: "wifi.exclamationmark")
                    } description: {
                        Text(error)
                    } actions: {
                        Button("Try Again") { web.refresh() }
                            .buttonStyle(FamilyPrimaryButton())
                    }
                    .background(.background)
                }
            }
        }
    }

    /// The Activity tab: the web Activity page under a native title.
    struct ActivityTab: View {
        let model: AppModel

        var body: some View {
            NavigationStack {
                WebScreen(web: model.activityWeb)
                    .navigationTitle("Activity")
                    .navigationBarTitleDisplayMode(.inline)
            }
        }
    }
#endif
