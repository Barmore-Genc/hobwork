import AuthenticationServices
import SwiftUI

struct OnboardingView: View {
    let model: AppModel

    @Environment(\.webAuthenticationSession) private var webAuthenticationSession
    @AppStorage("lastHostInput") private var hostInput = ""
    @State private var deviceName = Self.defaultDeviceName
    @State private var error: String?
    @State private var pairing = false
    @FocusState private var focused: Bool
    @Environment(\.dynamicTypeSize) private var typeSize

    /// Connect needs a host and a device name, and is off while pairing.
    static func canConnect(host: String, name: String, pairing: Bool) -> Bool {
        !pairing && !host.trimmingCharacters(in: .whitespaces).isEmpty && !name.trimmingCharacters(in: .whitespaces).isEmpty
    }

    private var canConnect: Bool { Self.canConnect(host: hostInput, name: deviceName, pairing: pairing) }

    var body: some View {
        #if os(iOS)
            phoneBody
        #else
            macBody
        #endif
    }

    #if os(iOS)
        private var introSection: some View {
            Section {
                VStack(spacing: 12) {
                    if !typeSize.isAccessibilitySize {
                        RoundedRectangle(cornerRadius: 18, style: .continuous)
                            .fill(.tint)
                            .frame(width: 80, height: 80)
                            .overlay {
                                Image(systemName: "house.fill")
                                    .font(.largeTitle)
                                    .foregroundStyle(Color("OnAccent"))
                            }
                            .accessibilityHidden(true)
                    }
                    Text("Connect to Hobwork")
                        .font(.title2.bold())
                        .multilineTextAlignment(.center)
                    Text("Connect to your Hobwork host to see your hobs and get their notifications on this device.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 4)
            }
            .listRowBackground(Color.clear)
        }

        private var phoneBody: some View {
            NavigationStack {
                Form {
                    // At the largest text sizes the fields come first, so the address is on the first screen.
                    if !typeSize.isAccessibilitySize { introSection }

                    if let notice = model.notice {
                        Section {
                            Label(notice, systemImage: "exclamationmark.triangle")
                        }
                    }

                    Section {
                        TextField("hobwork.example.com", text: $hostInput, prompt: Text("hobwork.example.com"))
                            .addressInput()
                            .focused($focused)
                            .submitLabel(.go)
                            .onSubmit(pair)
                        PasteControl { text in
                            hostInput = text.trimmingCharacters(in: .whitespacesAndNewlines)
                        }
                        .frame(minHeight: 44)
                    } header: {
                        Text("Host address")
                    } footer: {
                        if let error {
                            Text(error).foregroundStyle(.red)
                        } else {
                            Text("The address you open Hobwork at in a browser.")
                        }
                    }

                    Section {
                        TextField("Device name", text: $deviceName, prompt: Text("Device name"))
                            .plainTextInput()
                    } header: {
                        Text("Device name")
                    } footer: {
                        Text("Hobs reach this device by this name.")
                    }

                    Section {
                        Button("Try the Demo") { model.enterDemo() }
                            .frame(maxWidth: .infinity, minHeight: 44)
                    } footer: {
                        Text("Made-up hobs, no host needed.")
                    }
                }
                .formStyle(.grouped)
                .onChange(of: hostInput) { error = nil }
                .safeAreaInset(edge: .bottom) {
                    Button(action: pair) {
                        HStack(spacing: 8) {
                            Text("Connect")
                            if pairing { ProgressView() }
                        }
                    }
                    .buttonStyle(FamilyPrimaryButton())
                    .disabled(!canConnect)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                    .background(.bar)
                }
            }
        }
    #endif

    private var macBody: some View {
        NavigationStack {
            Form {
                Section {
                    VStack(alignment: .leading, spacing: 8) {
                        Image(systemName: "house.fill")
                            .font(.largeTitle)
                            .foregroundStyle(.tint)
                        Text("Connect to your Hobwork host to see your hobs and get their notifications on this device.")
                            .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 4)
                }

                if let notice = model.notice {
                    Section {
                        Label(notice, systemImage: "exclamationmark.triangle")
                    }
                }

                Section {
                    TextField("hobwork.example.com", text: $hostInput, prompt: Text("hobwork.example.com"))
                        .addressInput()
                        .focused($focused)
                        .submitLabel(.go)
                        .onSubmit(pair)
                } header: {
                    Text("Host address")
                }

                Section {
                    TextField("Device name", text: $deviceName, prompt: Text("Device name"))
                        .plainTextInput()
                } header: {
                    Text("Device name")
                } footer: {
                    Text("Hobs reach this device by name. You can adjust it when you approve the connection.")
                }

                if let error {
                    Section {
                        Text(error).foregroundStyle(.red)
                    }
                }

                Section {
                    Button(action: pair) {
                        HStack {
                            Text("Connect")
                            if pairing {
                                Spacer()
                                ProgressView()
                            }
                        }
                    }
                    .disabled(!canConnect)
                }
            }
            .formStyle(.grouped)
            .navigationTitle("Hobwork")
        }
    }

    private static var defaultDeviceName: String {
        #if os(macOS)
            Host.current().localizedName ?? "Mac"
        #else
            UIDevice.current.name
        #endif
    }

    private func pair() {
        guard !pairing else { return }
        focused = false
        error = nil
        let host: URL
        do {
            host = try HostURL.normalize(hostInput)
        } catch {
            self.error = PlainError.text(error)
            return
        }
        let name = deviceName.trimmingCharacters(in: .whitespaces)
        pairing = true
        Task {
            defer { pairing = false }
            do {
                _ = try await HostAPI(host: host).probe()
                let request = Pairing(host: host, deviceName: name)
                let callback = try await webAuthenticationSession.authenticate(
                    using: request.url,
                    callback: request.webAuthenticationCallback,
                    preferredBrowserSession: .shared,
                    additionalHeaderFields: [:]
                )
                let code = try request.code(from: callback)
                let exchange = try await HostAPI(host: host).exchange(code: code, verifier: request.pkce.verifier)
                try model.completePairing(host: host, exchange: exchange)
            } catch let error as ASWebAuthenticationSessionError where error.code == .canceledLogin {
                return
            } catch {
                self.error = PlainError.text(error)
            }
        }
    }
}

extension View {
    /// A field for a web address. macOS forms show a field's title as a label next to it;
    /// the section header already names these fields, so they show only their prompt.
    func addressInput() -> some View {
        #if os(iOS)
            keyboardType(.URL)
                .textContentType(.URL)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
        #else
            textContentType(.URL)
                .autocorrectionDisabled()
                .labelsHidden()
        #endif
    }

    func plainTextInput() -> some View {
        #if os(iOS)
            textInputAutocapitalization(.never)
                .autocorrectionDisabled()
        #else
            autocorrectionDisabled()
                .labelsHidden()
        #endif
    }
}

extension Pairing {
    var webAuthenticationCallback: ASWebAuthenticationSession.Callback {
        switch callback {
        case let .customScheme(scheme): .customScheme(scheme)
        case let .https(host, path): .https(host: host, path: path)
        }
    }
}
