import SwiftUI
import UIKit

// STheme ports socrat web's "minimal" skin (apps/web/app/globals.css, the
// `:root[data-skin="minimal"]` token blocks) to SwiftUI: near-white ground,
// one calm surface, hairline borders, soft corner radii, system sans for
// prose and SF Mono for data. The structure is kraken's KTheme wholesale —
// same member names, same dyn()/appearance-proxy/Font.data/Font.voice
// machinery — so anything ported from that app compiles here unchanged.
//
// The palette is adaptive: every entry below is a dynamic light/dark UIColor
// (built via dyn()) plus the SwiftUI Color derived from it, so the whole app
// re-resolves on a light/dark scheme flip with no call-site changes. Both
// halves are the minimal skin's own values — light from the
// `:root[data-skin="minimal"]` block, dark from its `[data-theme="dark"]`
// sibling — so the phone matches the web app rather than approximating it.
//
// The one thing socrat's minimal skin does that kraken's cyber-dark did NOT
// is round its corners (--r-lg/-md/-sm = 12/8/6px). Card/field/section
// chrome below therefore uses RoundedRectangle with STheme.rLg/rMd/rSm
// instead of kraken's sharp Rectangle.

extension Color {
    init(hex: UInt32) {
        self.init(
            red: Double((hex >> 16) & 0xFF) / 255,
            green: Double((hex >> 8) & 0xFF) / 255,
            blue: Double(hex & 0xFF) / 255
        )
    }
}

extension UIColor {
    convenience init(hex: UInt32) {
        self.init(
            red: CGFloat((hex >> 16) & 0xFF) / 255,
            green: CGFloat((hex >> 8) & 0xFF) / 255,
            blue: CGFloat(hex & 0xFF) / 255,
            alpha: 1
        )
    }
}

enum STheme {
    /// Builds a dynamic UIColor that resolves to `light` or `dark` hex per
    /// the current trait collection's userInterfaceStyle.
    private static func dyn(light: UInt32, dark: UInt32) -> UIColor {
        UIColor { $0.userInterfaceStyle == .light ? UIColor(hex: light) : UIColor(hex: dark) }
    }

    // --- palette (both halves are globals.css's minimal skin verbatim —
    // light from :root[data-skin="minimal"], dark from its data-theme="dark"
    // block) ---
    static let groundUI = dyn(light: 0xFCFCFD, dark: 0x0F1011)
    static let ground = Color(uiColor: groundUI)
    static let surfaceUI = dyn(light: 0xFFFFFF, dark: 0x17181A)
    static let surface = Color(uiColor: surfaceUI)
    static let raisedUI = dyn(light: 0xF7F8FA, dark: 0x1E1F23)
    static let raised = Color(uiColor: raisedUI)
    static let hairlineUI = dyn(light: 0xECEDEF, dark: 0x232427)
    static let hairline = Color(uiColor: hairlineUI)
    static let hairline2UI = dyn(light: 0xE0E1E5, dark: 0x303136)
    static let hairline2 = Color(uiColor: hairline2UI)
    static let textUI = dyn(light: 0x1B1C1F, dark: 0xE8E9EB)
    static let text = Color(uiColor: textUI)
    static let text2UI = dyn(light: 0x6F7178, dark: 0x93959C)
    static let text2 = Color(uiColor: text2UI)
    static let accentUI = dyn(light: 0x5E6AD2, dark: 0x7B85E8)
    static let accent = Color(uiColor: accentUI)
    static let accentInkUI = dyn(light: 0xFFFFFF, dark: 0x0F1011) // on-accent text
    static let accentInk = Color(uiColor: accentInkUI)
    static let accentSoftUI = dyn(light: 0xEFF0FB, dark: 0x232741)
    static let accentSoft = Color(uiColor: accentSoftUI)
    // minimal's --counter is deliberately monochrome (it reads as "emphasis",
    // not "alarm") — see .danger below for destructive affordances.
    static let counterUI = dyn(light: 0x1B1C1F, dark: 0xE8E9EB)
    static let counter = Color(uiColor: counterUI)
    static let counterSoftUI = dyn(light: 0xF0F0F2, dark: 0x26272B)
    static let counterSoft = Color(uiColor: counterSoftUI)
    static let solvedUI = dyn(light: 0x24845B, dark: 0x4CB782)
    static let solved = Color(uiColor: solvedUI)
    static let solvedSoftUI = dyn(light: 0xE9F4EF, dark: 0x17271E)
    static let solvedSoft = Color(uiColor: solvedSoftUI)
    static let revealedUI = dyn(light: 0x9C7A2D, dark: 0xC9A75B)
    static let revealed = Color(uiColor: revealedUI)
    static let revealedSoftUI = dyn(light: 0xF7F1E1, dark: 0x292216)
    static let revealedSoft = Color(uiColor: revealedSoftUI)
    // Not a globals.css token: the web UI leans on --counter for destructive
    // actions, but minimal's counter is the text color, which on a phone
    // makes "Delete course" indistinguishable from a normal row. A real red
    // in the same muted register fills that slot (used by delete/cancel/
    // failed only — never as a status color the server sends).
    static let dangerUI = dyn(light: 0xC4383E, dark: 0xE5484D)
    static let danger = Color(uiColor: dangerUI)
    static let dangerSoftUI = dyn(light: 0xFCEEEE, dark: 0x2B1A1B)
    static let dangerSoft = Color(uiColor: dangerSoftUI)

    // --- geometry (--r-lg / --r-md / --r-sm) ---
    static let rLg: CGFloat = 12
    static let rMd: CGFloat = 8
    static let rSm: CGFloat = 6

    // --- global chrome (nav bar / tab bar / page dots) ---
    // Configured once via UIKit appearance proxies rather than threading
    // .toolbarBackground through every NavigationStack (there are many —
    // one per sheet) and there's no SwiftUI API for UIPageControl at all.
    static func applyGlobalAppearance() {
        let nav = UINavigationBarAppearance()
        nav.configureWithOpaqueBackground()
        nav.backgroundColor = surfaceUI
        nav.shadowColor = hairlineUI
        nav.titleTextAttributes = [.foregroundColor: textUI]
        nav.largeTitleTextAttributes = [.foregroundColor: textUI]
        // The at-rest (scroll-edge) bar must be TRANSPARENT: with an opaque
        // scroll-edge appearance, recent iOS paints the bar background over
        // the large-title text whenever the stack root is scrollable (List /
        // ScrollView) — the title exists in the a11y tree but is invisible.
        // The opaque variant still applies once content scrolls under the
        // bar (standardAppearance), which is the only time it's visible.
        let navEdge = UINavigationBarAppearance()
        navEdge.configureWithTransparentBackground()
        navEdge.titleTextAttributes = [.foregroundColor: textUI]
        navEdge.largeTitleTextAttributes = [.foregroundColor: textUI]
        UINavigationBar.appearance().standardAppearance = nav
        UINavigationBar.appearance().scrollEdgeAppearance = navEdge
        UINavigationBar.appearance().compactAppearance = nav
        UINavigationBar.appearance().tintColor = accentUI

        let tab = UITabBarAppearance()
        tab.configureWithOpaqueBackground()
        tab.backgroundColor = surfaceUI
        tab.shadowColor = hairlineUI
        UITabBar.appearance().standardAppearance = tab
        UITabBar.appearance().scrollEdgeAppearance = tab
        UITabBar.appearance().tintColor = accentUI
        UITabBar.appearance().unselectedItemTintColor = text2UI

        UIPageControl.appearance().currentPageIndicatorTintColor = accentUI
        UIPageControl.appearance().pageIndicatorTintColor = hairline2UI

        UISwitch.appearance().onTintColor = accentUI

        let segmented = UISegmentedControl.appearance()
        segmented.backgroundColor = raisedUI
        segmented.selectedSegmentTintColor = accentUI
        segmented.setTitleTextAttributes([.foregroundColor: text2UI], for: .normal)
        segmented.setTitleTextAttributes([.foregroundColor: accentInkUI], for: .selected)

        UITextField.appearance().tintColor = accentUI
    }
}

// MARK: - typography

extension Font {
    // Same central bump kraken uses (carl: "make font size slightly larger"),
    // applied once here so every call site — already routed through
    // .data/.voice — gets it rather than hand-editing dozens of literals.
    // +1.5pt below 13pt, +2pt at/above.
    fileprivate static func bumped(_ size: CGFloat) -> CGFloat {
        size < 13 ? size + 1.5 : size + 2
    }

    /// The data accent: SF Mono / Menlo equivalent (system monospaced design),
    /// i.e. globals.css's --font-data. Ids, counts, costs, meta lines,
    /// section labels, verdict chips.
    static func data(_ size: CGFloat, weight: Font.Weight = .regular) -> Font {
        .system(size: bumped(size), weight: weight, design: .monospaced)
    }

    /// The voice: system sans (--font-prose / --font-ui, which the minimal
    /// skin collapses into one face). Prose — problem statements, judge
    /// messages, solution scripts, overviews.
    static func voice(_ size: CGFloat, weight: Font.Weight = .regular) -> Font {
        .system(size: bumped(size), weight: weight, design: .default)
    }
}

// MARK: - state → color

extension STheme {
    /// Node status → color, mirroring the web graph legend: solved green,
    /// revealed amber, in_progress accent, unvisited muted.
    static func nodeColor(_ status: NodeStatus) -> Color {
        switch status {
        case .solved: return solved
        case .revealed: return revealed
        case .inProgress: return accent
        case .unvisited, .unknown: return text2
        }
    }

    /// Course status → color, mirroring the `.pill.*` rules: ready green,
    /// generating accent, rejected amber, failed red, cancelled muted.
    static func courseColor(_ status: CourseStatus) -> Color {
        switch status {
        case .ready: return solved
        case .generating: return accent
        case .rejected: return revealed
        case .failed: return danger
        case .cancelled, .unknown: return text2
        }
    }

    /// Verdict → color, mirroring `.verdict.ok/.nq/.dc`.
    static func verdictColor(_ verdict: Verdict) -> Color {
        switch verdict {
        case .correct: return solved
        case .notQuite: return revealed
        case .decompose: return accent
        case .unknown: return text2
        }
    }
}

// MARK: - reusable view pieces

/// One list/graph card's chrome: surface bg, 1px hairline border, rounded to
/// --r-md, plus a 2px leading bar in the state color. Flagged (something
/// needs attention — a failed course, a pending decomposition) swaps the bar
/// to danger.
struct CardBackground: ViewModifier {
    var stateColor: Color
    var flagged: Bool = false

    func body(content: Content) -> some View {
        content
            .background(STheme.surface)
            // strokeBorder, not stroke: a stroke straddles the path, so
            // clipShape below would shave off its outer half.
            .overlay(
                RoundedRectangle(cornerRadius: STheme.rMd)
                    .strokeBorder(STheme.hairline, lineWidth: 1)
            )
            .overlay(alignment: .leading) {
                Rectangle()
                    .fill(flagged ? STheme.danger : stateColor)
                    .frame(width: 2)
            }
            .clipShape(RoundedRectangle(cornerRadius: STheme.rMd))
    }
}

extension View {
    func cardBackground(stateColor: Color, flagged: Bool = false) -> some View {
        modifier(CardBackground(stateColor: stateColor, flagged: flagged))
    }
}

/// Uppercase, letterspaced, dim — section labels and list heads
/// (`.list-head` in the minimal skin: 11px, 600, 0.07em, uppercase).
struct SLabelStyle: ViewModifier {
    var size: CGFloat = 10

    func body(content: Content) -> some View {
        content
            .font(.data(size, weight: .semibold))
            .kerning(1.2)
            .foregroundStyle(STheme.text2)
            .textCase(.uppercase)
    }
}

extension View {
    func sLabelStyle(size: CGFloat = 10) -> some View {
        modifier(SLabelStyle(size: size))
    }
}

/// A Form/List section with a socrat-styled header and surface-colored rows,
/// instead of the system's grouped-gray uppercase header. Use in place of
/// `Section("Title") { ... }` throughout.
@ViewBuilder
func sSection<Content: View>(_ title: String? = nil, @ViewBuilder content: () -> Content) -> some View {
    if let title {
        Section {
            content()
        } header: {
            Text(title).sLabelStyle()
        }
        .listRowBackground(STheme.surface)
        .listRowSeparatorTint(STheme.hairline)
    } else {
        Section {
            content()
        }
        .listRowBackground(STheme.surface)
        .listRowSeparatorTint(STheme.hairline)
    }
}

/// Strips the system grouped-list chrome (rounded cards, gray background)
/// down to the flat ground/surface look. Apply to every Form/List root.
struct SListStyle: ViewModifier {
    func body(content: Content) -> some View {
        content
            .scrollContentBackground(.hidden)
            .background(STheme.ground)
    }
}

extension View {
    func sListStyle() -> some View {
        modifier(SListStyle())
    }
}

/// ground bg, 1px hairline2 border (accent when focused), --r-md corners —
/// TextField/TextEditor chrome, matching `.chat-input` / `.topic-box`.
struct SFieldStyle: ViewModifier {
    var focused: Bool = false
    var minHeight: CGFloat?

    func body(content: Content) -> some View {
        content
            .font(.voice(13))
            .foregroundStyle(STheme.text)
            .padding(10)
            .frame(minHeight: minHeight, alignment: .topLeading)
            .background(STheme.ground)
            .overlay(
                RoundedRectangle(cornerRadius: STheme.rMd)
                    .stroke(focused ? STheme.accent : STheme.hairline2, lineWidth: 1)
            )
    }
}

extension View {
    func sField(focused: Bool = false, minHeight: CGFloat? = nil) -> some View {
        modifier(SFieldStyle(focused: focused, minHeight: minHeight))
    }
}

/// A pill in the `.pill` / `.verdict` register: tiny mono caps on a soft
/// tint. `tint` supplies the foreground; the background is that color at low
/// opacity so one argument covers every state.
struct StatusPill: View {
    let text: String
    var tint: Color = STheme.text2

    var body: some View {
        Text(text)
            .font(.data(9, weight: .medium))
            .kerning(0.6)
            .textCase(.uppercase)
            .foregroundStyle(tint)
            .padding(.horizontal, 9)
            .padding(.vertical, 3)
            .background(tint.opacity(0.12), in: Capsule())
    }
}

// Buttons deliberately stay native (.bordered / .borderedProminent with SF
// Symbol icons) rather than a custom ButtonStyle — carl's call on kraken
// after device-testing, and the minimal skin's own buttons are already plain
// rounded rectangles. The palette above still supplies every button's tint
// via .tint(STheme.___).
