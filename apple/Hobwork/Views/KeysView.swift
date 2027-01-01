#if os(iOS)
    import Observation
    import SwiftUI

    /// The keys the host holds, as the device sees them: names and use, never a value.
    @MainActor
    @Observable
    final class KeysModel {
        private(set) var keys: [HostKey]
        private(set) var offline = false
        private(set) var loaded = false
        @ObservationIgnored private let defaults: UserDefaults
        @ObservationIgnored private let cacheKey = "keyList.v1"

        init(defaults: UserDefaults = .standard) {
            self.defaults = defaults
            keys = defaults.data(forKey: cacheKey).flatMap { try? JSONDecoder().decode([HostKey].self, from: $0) } ?? []
        }

        var sorted: [HostKey] { keys.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending } }

        func load(api: HostAPI?) async {
            guard let api else { return }
            do {
                let fresh = try await api.keys()
                keys = fresh
                defaults.set(try? JSONEncoder().encode(fresh), forKey: cacheKey)
                offline = false
            } catch is CancellationError {
                return
            } catch let error as URLError where error.code == .cancelled {
                return
            } catch {
                offline = true
            }
            loaded = true
        }

        func clear() {
            defaults.removeObject(forKey: cacheKey)
            keys = []
            offline = false
            loaded = false
        }
    }

    struct KeysView: View {
        let model: AppModel

        var body: some View {
            let keys = model.keys.sorted
            List {
                if model.keys.offline {
                    Section {
                        HStack {
                            Text("Can't reach your host. Showing the last list.").font(.subheadline)
                            Spacer(minLength: 8)
                            Button("Try Again") { Task { await model.keys.load(api: model.api) } }
                        }
                    }
                }
                ForEach(keys) { key in
                    NavigationLink {
                        KeyDetailView(model: model, id: key.id)
                    } label: {
                        KeyRows(key: key)
                            .frame(minHeight: 44, alignment: .leading)
                    }
                }
            }
            .overlay {
                if keys.isEmpty, model.keys.loaded {
                    ContentUnavailableView("No Keys", systemImage: "key", description: Text("When an app needs a key, an agent asks for it and it shows up here."))
                }
            }
            .navigationTitle("Keys")
            .navigationBarTitleDisplayMode(.inline)
            .refreshable { await model.keys.load(api: model.api) }
            .task { await model.keys.load(api: model.api) }
        }
    }

    /// Name, who uses it, and when it was last tested.
    struct KeyRows: View {
        let key: HostKey

        var body: some View {
            VStack(alignment: .leading, spacing: 2) {
                Text(key.name).font(.headline)
                Text(KeyText.usedBy(key.apps.map(HobGrid.displayName), allApps: key.usedByEveryApp))
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                Text(KeyText.tested(key.testedAt, ok: key.testOK, now: .now))
                    .font(.footnote)
                    .foregroundStyle(key.testOK == false ? Color.red : Color.secondary)
            }
            .accessibilityElement(children: .combine)
        }
    }

    struct KeyDetailView: View {
        let model: AppModel
        let id: Int

        @Environment(\.dismiss) private var dismiss
        @State private var testing = false
        @State private var confirmingRemove = false
        @State private var problem: String?

        private var key: HostKey? { model.keys.keys.first { $0.id == id } }

        var body: some View {
            List {
                if let key {
                    Section { KeyRows(key: key) }
                    Section {
                        if key.testUrl != nil {
                            Button {
                                Task { await test() }
                            } label: {
                                if testing {
                                    HStack { ProgressView(); Text("Testing") }
                                } else {
                                    Text("Test")
                                }
                            }
                            .disabled(testing)
                        }
                        Button("Replace") { model.openLink("/secrets?key=\(key.id)") }
                        Button("Remove", role: .destructive) { confirmingRemove = true }
                            .lightTap(onAsking: confirmingRemove)
                            .confirmationDialog("Remove \(key.name)?", isPresented: $confirmingRemove, titleVisibility: .visible) {
                                Button("Remove", role: .destructive) { Task { await remove() } }
                                Button("Cancel", role: .cancel) {}
                            } message: {
                                Text(KeyText.removeMessage(apps: key.apps.map(HobGrid.displayName), everyApp: key.usedByEveryApp))
                            }
                    } footer: {
                        if let problem {
                            Text(problem).foregroundStyle(.red)
                        } else if key.testUrl == nil {
                            Text("This key has no check to test it.")
                        }
                    }
                }
            }
            .navigationTitle(key?.name ?? "Key")
            .navigationBarTitleDisplayMode(.inline)
        }

        private func test() async {
            testing = true
            problem = nil
            defer { testing = false }
            do {
                _ = try await model.api?.testKey(id)
                await model.keys.load(api: model.api)
            } catch {
                problem = PlainError.text(error)
            }
        }

        private func remove() async {
            do {
                // Forced only when the question named who stops working. Otherwise the host
                // refuses a key that an app has started to use, and says which.
                let named = key.map { !$0.apps.isEmpty || $0.usedByEveryApp } ?? false
                try await model.api?.removeKey(id, force: named)
                await model.keys.load(api: model.api)
                dismiss()
            } catch {
                problem = PlainError.text(error)
                await model.keys.load(api: model.api)
            }
        }
    }
#endif
