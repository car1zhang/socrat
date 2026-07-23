import SwiftUI

@main
struct SocratApp: App {
    @AppStorage("appearance") private var appearance = "system"

    private var preferredScheme: ColorScheme? {
        switch appearance {
        case "light": return .light
        case "dark": return .dark
        default: return nil
        }
    }

    init() {
        // Nav/tab bar, page control, switch and segmented-control chrome, set
        // once via UIKit appearance proxies — see Theme.swift for why.
        STheme.applyGlobalAppearance()
    }

    var body: some Scene {
        WindowGroup {
            // HomeView owns its own NavigationStack (every screen in this app
            // pushes from the course list), so it is NOT wrapped here —
            // nesting a second stack would swallow its titles and toolbars.
            HomeView()
                .preferredColorScheme(preferredScheme)
                .tint(STheme.accent)
        }
    }
}
