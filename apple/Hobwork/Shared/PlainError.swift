import Foundation
import os

/// What to tell a person when something failed. The system's technical text goes to the log.
enum PlainError {
    static let generic = "Something went wrong. Try again."

    static func text(_ error: any Error) -> String {
        Logger(subsystem: "dev.bgenc.hobwork", category: "error").error("\(String(describing: error), privacy: .private)")
        if let error = error as? URLError { return HostProbeError(error).errorDescription ?? generic }
        // Our own errors are already written for people.
        if let error = error as? any LocalizedError, let text = error.errorDescription { return text }
        // Apple words its file errors ("not enough space") plainly.
        let system = error as NSError
        return system.domain == NSCocoaErrorDomain ? system.localizedDescription : generic
    }
}
