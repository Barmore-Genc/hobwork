#if os(iOS)
    import SwiftUI

    extension View {
        /// Exit Demo in the top bar of every page while Demo mode is on.
        @ViewBuilder func demoBanner(_ model: AppModel) -> some View {
            if model.demo {
                toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button { model.exitDemo() } label: {
                            Text("Exit Demo").fixedSize().frame(minHeight: 30)
                        }
                        .buttonStyle(.glass)
                    }
                    .sharedBackgroundVisibility(.hidden)
                }
            } else {
                self
            }
        }
    }

    struct DemoHobScreen: View {
        let hob: String

        var body: some View {
            let page = DemoData.page(for: hob)
            List {
                Section {
                    Text(page.summary)
                    ForEach(page.lines, id: \.self) { Text($0) }
                } footer: {
                    Text("This is a demo hob. Connect to your Hobwork host to open real ones.")
                }
            }
            .navigationTitle(HobGrid.displayName(hob))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar(.hidden, for: .tabBar)
        }
    }

    struct DemoActivityView: View {
        let model: AppModel

        var body: some View {
            NavigationStack {
                List(DemoData.activity) { item in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(item.text)
                        Text("\(HobGrid.displayName(item.hob)), \(item.when)")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                    .frame(minHeight: 44, alignment: .leading)
                    .accessibilityElement(children: .combine)
                }
                .navigationTitle("Activity")
                .navigationBarTitleDisplayMode(.inline)
                .demoBanner(model)
            }
        }
    }

    struct DemoSettingsView: View {
        let model: AppModel

        var body: some View {
            NavigationStack {
                Form {
                    AppearanceSection()
                    Section {
                        Text("You are looking at made-up hobs. Nothing here connects to a host or controls anything in your home. Tap Exit Demo to connect your own host.")
                    }
                    Section {
                        ForEach(DemoData.settingsPreview, id: \.self) { title in
                            Text(title)
                                .frame(minHeight: 44, alignment: .leading)
                        }
                    } footer: {
                        Text("These work after you connect a host.")
                    }
                }
                .navigationTitle("Settings")
                .navigationBarTitleDisplayMode(.inline)
                .demoBanner(model)
            }
        }
    }
#endif
