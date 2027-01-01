import Foundation
import Testing
import UserNotifications
@testable import Hobwork

struct AlertSoundTests {
    @Test func `each sound a hob can pick is a file in the app`() throws {
        for name in AlertSound.names {
            let file = try #require(AlertSound.fileName(name))
            #expect(Bundle.main.url(forResource: file, withExtension: nil) != nil, "\(file)")
            #expect(AlertSound.sound(name) == UNNotificationSound(named: UNNotificationSoundName(file)))
        }
    }

    @Test func `none is silent and an unknown name plays the system sound`() {
        #expect(AlertSound.sound("none") == nil)
        #expect(AlertSound.sound("default") == .default)
        #expect(AlertSound.sound("later-sound") == .default)
        #expect(AlertSound.sound(nil) == .default)
    }
}
