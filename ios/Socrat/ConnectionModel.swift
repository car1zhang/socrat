import Foundation
import Observation

/// Is the Mac reachable, and how fast? Every screen in this app polls a
/// tailnet address that is frequently *not* up (laptop asleep, server not
/// started, phone off the tailnet), so "can't reach the server" needs to
/// read as a connection state rather than as a failure of whatever the user
/// just tapped.
///
/// Views own an instance (`@State private var connection = ConnectionModel()`)
/// and call `check(baseURL:)` on appear, on foreground, and alongside their
/// polling refresh. Main-actor isolated because every property here is read
/// straight from a view body.
@MainActor
@Observable
final class ConnectionModel {
    enum Status: Hashable {
        /// No answer yet — the very first check, or one in flight after the
        /// server URL changed.
        case checking
        case connected
        case unreachable
    }

    private(set) var status: Status = .checking
    /// Round-trip time of the last successful /health call.
    private(set) var latencyMs: Int?
    /// Why the last check failed; nil once connected.
    private(set) var lastError: String?

    /// Guards against overlapping checks: the poll timer and an .onAppear
    /// can easily fire together, and a second /health adds nothing.
    private var isChecking = false

    init() {}

    /// Hits GET /health with the client's standard 5s timeout. Never throws:
    /// the outcome IS the state. Concurrent calls collapse into the first.
    func check(baseURL: String) async {
        guard !isChecking else { return }
        isChecking = true
        defer { isChecking = false }

        // Deliberately does NOT reset `status` to .checking first: a
        // background re-check shouldn't blank out a good connection banner
        // for the duration of the request. Use `reset()` for that.
        let started = DispatchTime.now().uptimeNanoseconds
        do {
            try await APIClient.shared.checkHealth(baseURL: baseURL)
            let elapsed = DispatchTime.now().uptimeNanoseconds &- started
            latencyMs = Int(elapsed / 1_000_000)
            lastError = nil
            status = .connected
        } catch {
            latencyMs = nil
            lastError = error.localizedDescription
            status = .unreachable
        }
    }

    /// Drops back to `.checking` — call when the server URL changes, so the
    /// stale verdict for the old address doesn't linger.
    func reset() {
        status = .checking
        latencyMs = nil
        lastError = nil
    }
}
