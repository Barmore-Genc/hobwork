import ActivityKit
import AlarmKit
import AppIntents
import SwiftUI
import WidgetKit

@main
struct HobworkWidgets: WidgetBundle {
    var body: some Widget {
        AlarmLiveActivity()
        HobLiveActivity()
        HobWidget()
        FavoriteHobsWidget()
        HobActionControl()
        HobPageControl()
        HobStatusControl()
    }
}
