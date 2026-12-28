import SwiftUI

/// One side chat, opened by its ask id.
struct LineScreen: View {
    let project: String
    let ask: String
    let eventStore: MantaEventStore
    @Binding var path: NavigationPath
    let actions: HomeActions

    var body: some View {
        ProgressView().accessibilityLabel("Loading")
    }
}
