#if os(iOS)
    import SwiftUI

    /// The strip under the status bar while Demo mode is on.
    struct DemoBanner: View {
        let model: AppModel

        var body: some View {
            ViewThatFits(in: .horizontal) {
                HStack {
                    label
                    Spacer(minLength: 8)
                    exit
                }
                VStack(alignment: .leading, spacing: 0) {
                    label
                    exit
                }
            }
            .padding(.horizontal, 16)
            .background(.bar)
            .accessibilityElement(children: .contain)
        }

        private var label: some View {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { demo; madeUp }
                VStack(alignment: .leading, spacing: 0) { demo; madeUp }
            }
        }

        private var demo: some View {
            Text("Demo").font(.subheadline.weight(.semibold))
        }

        private var madeUp: some View {
            Text("Made-up data").font(.subheadline).foregroundStyle(.secondary)
        }

        private var exit: some View {
            Button { model.exitDemo() } label: {
                // Inside the button, so all of it takes the tap, not just the words.
                Text("Exit Demo")
                    .font(.subheadline.weight(.semibold))
                    .frame(minWidth: Family.minTap, minHeight: Family.minTap)
                    .contentShape(.rect)
            }
        }
    }

    extension View {
        /// The Demo strip above the tab bar (or the bottom edge) while Demo mode is on.
        @ViewBuilder func demoBanner(_ model: AppModel) -> some View {
            if model.demo {
                safeAreaInset(edge: .bottom, spacing: 0) { DemoBanner(model: model) }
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
            .navigationTitle(hob)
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
                        Text("\(item.hob), \(item.when)")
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
                        Text("You are looking at made-up hobs. Nothing here connects to a host or controls anything in your home. Use Exit Demo below to connect your own host.")
                    }
                    Section {
                        ForEach(DemoData.settingsPreview, id: \.self) { title in
                            Text(title)
                                .foregroundStyle(.secondary)
                                .frame(minHeight: 44, alignment: .leading)
                        }
                    } header: {
                        Text("Settings in Demo")
                    } footer: {
                        Text("Connect a host to change these.")
                    }
                }
                .navigationTitle("Demo")
                .navigationBarTitleDisplayMode(.inline)
                .demoBanner(model)
            }
        }
    }
#endif
