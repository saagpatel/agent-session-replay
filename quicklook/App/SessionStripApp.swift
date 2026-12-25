import SwiftUI

/// The host app only exists so macOS can find the Quick Look extension and the
/// .jsonl type declaration. It reads nothing and has no network access.
@main
struct SessionStripApp: App {
    var body: some Scene {
        WindowGroup {
            VStack(alignment: .leading, spacing: 12) {
                Text("Session Strip").font(.title.bold())
                Text("Select a saved Claude Code session (.jsonl) in Finder and press Space. You see one strip with a tick for every tool call, red where a call failed.")
                Text("Other .jsonl files show their first lines as plain text. This app does not read or send anything. You can quit it now.")
                    .foregroundStyle(.secondary)
            }
            .padding(24)
            .frame(width: 460)
        }
        .windowResizability(.contentSize)
    }
}
