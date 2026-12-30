import HealthKit
import SwiftUI

struct HealthSection: View {
    let model: AppModel

    @Environment(\.openURL) private var openURL

    @State private var connected = false
    @State private var needsRequest = false
    @State private var error: String?
    @State private var confirmingDisconnect = false

    var body: some View {
        Section {
            if HKHealthStore.isHealthDataAvailable() {
                if connected {
                    LabeledContent("Health", value: "Connected")
                }
                if !connected || needsRequest {
                    Button("Connect Health") { Task { await connect() } }
                }
                if connected {
                    Button("Change Access") {
                        if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                    }
                    Button("Disconnect", role: .destructive) { confirmingDisconnect = true }
                        .confirmationDialog("Disconnect Health?", isPresented: $confirmingDisconnect, titleVisibility: .visible) {
                            Button("Disconnect", role: .destructive) { Task { await disconnect() } }
                            Button("Cancel", role: .cancel) {}
                        } message: {
                            Text("Hobs stop reading your Health data and get no new samples. You can connect again here.")
                        }
                }
                if let error {
                    Text(error).foregroundStyle(.red)
                }
            } else {
                LabeledContent("Health", value: "Not available")
            }
        } header: {
            Text("Health")
        } footer: {
            if !HKHealthStore.isHealthDataAvailable() {
                Text("This device can't read Health data.")
            }
            Text("Hobs can read the Health data you allow and get new samples as they arrive. Health data can't be read while this \(DeviceModel.name) is locked.")
        }
        .task { await refresh() }
    }

    private func refresh() async {
        connected = !HealthSharing.file.read().types.isEmpty
        needsRequest = await model.health.needsRequest()
    }

    private func connect() async {
        do {
            error = nil
            try await model.connectHealth()
        } catch {
            self.error = error.localizedDescription
        }
        await refresh()
    }

    private func disconnect() async {
        error = nil
        await model.disconnectHealth()
        await refresh()
    }
}
