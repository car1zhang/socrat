import SwiftUI

// The course screen: one screen, four course states. `generating` renders the
// live run panel (elapsed clock, iteration counters, activity feed) fed by
// CourseDetail.activeJob; terminal failures render the reason + retry; `ready`
// renders the pan/zoom DAG. Mirrors apps/web/app/courses/[courseId]/page.tsx,
// with polling standing in for the web's SSE (the activeJob snapshot carries
// the same stats every job.progress event would).

@MainActor
struct CourseView: View {
    let courseId: String

    @AppStorage("serverURL") private var serverURL = SocratDefaults.serverURL
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dismiss) private var dismiss

    @State private var detail: CourseDetail?
    @State private var loadError: String?
    @State private var pickedRetryConfig: ArchitectConfig?
    @State private var showingCancelConfirm = false
    @State private var showingDeleteConfirm = false
    @State private var tappedNode: NodeRoute?
    @State private var alert: SAlert?

    /// 2s while anything is moving server-side (generation or a pending
    /// decompose), 6s to catch changes made elsewhere (web, another device).
    private var pollSeconds: Double {
        guard let detail else { return 2 }
        let busy = detail.course.status == .generating || detail.activeJob != nil
            || detail.nodes.contains { $0.decompositionState == .pending }
        return busy ? 2 : 6
    }

    private var conceptNodes: [PublicNode] {
        detail?.nodes.filter { $0.kind == .concept } ?? []
    }

    private var doneCount: Int {
        conceptNodes.filter { $0.status.isTerminal }.count
    }

    var body: some View {
        Group {
            if let detail {
                VStack(spacing: 0) {
                    staleBanner
                    content(detail)
                }
            } else if let loadError {
                VStack(spacing: 10) {
                    Text("Couldn't load course")
                        .font(.voice(14, weight: .semibold))
                        .foregroundStyle(STheme.danger)
                    Text(loadError)
                        .font(.voice(12))
                        .foregroundStyle(STheme.text2)
                        .multilineTextAlignment(.center)
                }
                .padding(24)
            } else {
                ProgressView()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(STheme.ground)
        .navigationTitle(detail?.course.topic ?? "course")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let detail {
                ToolbarItem(placement: .topBarTrailing) {
                    headerMenu(detail)
                }
            }
        }
        .navigationDestination(item: $tappedNode) { route in
            NodeView(courseId: route.courseId, nodeId: route.nodeId)
        }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            await refresh()
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(pollSeconds))
                if Task.isCancelled { break }
                await refresh()
            }
        }
        .confirmationDialog(
            "Cancel generation?", isPresented: $showingCancelConfirm, titleVisibility: .visible
        ) {
            Button("Cancel generation", role: .destructive) { Task { await cancel() } }
            Button("Keep going", role: .cancel) {}
        } message: {
            Text("Stops the Architect mid-run. Nodes already created are kept; you can retry later.")
        }
        .confirmationDialog(
            "Delete this course?", isPresented: $showingDeleteConfirm, titleVisibility: .visible
        ) {
            Button("Delete course", role: .destructive) { Task { await deleteCourse() } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("All nodes, chats, and history — permanent.")
        }
        .sAlert($alert)
    }

    // MARK: - per-state content

    @ViewBuilder
    private func content(_ detail: CourseDetail) -> some View {
        switch detail.course.status {
        case .generating:
            ScrollView {
                VStack(spacing: 12) {
                    headerLine(detail)
                    if let job = detail.activeJob {
                        GeneratingPanel(job: job) { showingCancelConfirm = true }
                    } else {
                        // Status says generating but the job snapshot hasn't
                        // landed yet (queued, or a poll raced the job start).
                        HStack(spacing: 8) {
                            ProgressView()
                            Text("Waiting for the Architect…")
                                .font(.voice(12))
                                .foregroundStyle(STheme.text2)
                        }
                        .padding(20)
                    }
                }
                .padding(16)
            }
        case .rejected, .failed, .cancelled:
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    failurePanel(detail)
                }
                .padding(16)
            }
        case .ready:
            VStack(spacing: 0) {
                headerLine(detail)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                if detail.nodes.isEmpty {
                    // Ready with nothing in it: the Architect finalized an
                    // empty graph. A blank canvas reads as a render bug.
                    Text("No nodes — the Architect produced an empty graph.")
                        .font(.voice(13))
                        .foregroundStyle(STheme.text2)
                        .multilineTextAlignment(.center)
                        .padding(24)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    DagCanvasView(
                        nodes: detail.nodes,
                        edges: detail.course.edges
                    ) { nodeId in
                        tappedNode = NodeRoute(courseId: courseId, nodeId: nodeId)
                    }
                }
                legend
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
            }
        case .unknown:
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    Text("Unknown course state — update the app?")
                        .font(.voice(14, weight: .semibold))
                        .foregroundStyle(STheme.courseColor(.unknown))
                    Text("The server reported a status this build doesn't know about.")
                        .font(.voice(13))
                        .foregroundStyle(STheme.text)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .cardBackground(stateColor: STheme.courseColor(.unknown))
                .padding(16)
            }
        }
    }

    /// Shown once content is on screen and a later refresh has failed — the
    /// screen is still readable, it's just no longer live.
    @ViewBuilder
    private var staleBanner: some View {
        if loadError != nil {
            Text("refresh failing — showing stale data")
                .font(.data(10))
                .foregroundStyle(STheme.revealed)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 16)
                .padding(.vertical, 5)
                .background(STheme.revealedSoft)
        }
    }

    private func headerLine(_ detail: CourseDetail) -> some View {
        HStack(spacing: 8) {
            Text("\(doneCount)/\(conceptNodes.count)")
                .font(.data(11, weight: .medium))
                .foregroundStyle(STheme.text)
            Text("concepts")
                .font(.data(10))
                .foregroundStyle(STheme.text2)
            if detail.costUsd > 0 {
                costChip(detail)
            }
            Spacer(minLength: 0)
            StatusPill(
                text: detail.course.status.rawValue,
                tint: STheme.courseColor(detail.course.status)
            )
        }
    }

    /// Cost with the gen/judge/decomp breakdown behind a tap (the web puts it
    /// in a hover tooltip).
    private func costChip(_ detail: CourseDetail) -> some View {
        let b = detail.costBreakdown
        return Menu {
            Text("generation \(formatUsd(b.generationUsd))")
            Text("judge \(formatUsd(b.judgeUsd))")
            Text("decomposition \(formatUsd(b.decompositionUsd))")
        } label: {
            Text(formatUsd(detail.costUsd))
                .font(.data(10))
                .foregroundStyle(STheme.text2)
        }
    }

    @ViewBuilder
    private func failurePanel(_ detail: CourseDetail) -> some View {
        let status = detail.course.status
        VStack(alignment: .leading, spacing: 10) {
            Text(status == .rejected ? "Declined by the Architect" : "Generation \(status.rawValue)")
                .font(.voice(14, weight: .semibold))
                .foregroundStyle(STheme.courseColor(status))
            if let reason = detail.course.rejectionReason, !reason.isEmpty {
                Text(reason)
                    .font(.voice(13))
                    .foregroundStyle(STheme.text)
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 10) {
                Button("Retry") { Task { await retry() } }
                    .buttonStyle(.borderedProminent)
                    .tint(STheme.accent)
                AgentConfigMenu(
                    label: "architect",
                    model: (pickedRetryConfig ?? detail.course.architectConfig ?? .default).model,
                    effort: (pickedRetryConfig ?? detail.course.architectConfig ?? .default).effort,
                    fallbackEffort: ArchitectConfig.default.effort ?? .max
                ) { model, effort in
                    pickedRetryConfig = ArchitectConfig(model: model, effort: effort)
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .cardBackground(stateColor: STheme.courseColor(status), flagged: status == .failed)
    }

    private var legend: some View {
        HStack(spacing: 12) {
            legendDot(STheme.solved, "solved")
            legendDot(STheme.accent, "in progress")
            legendDot(STheme.revealed, "revealed")
            legendDot(STheme.text2, "unvisited")
            Spacer(minLength: 0)
        }
    }

    private func legendDot(_ color: Color, _ label: String) -> some View {
        HStack(spacing: 4) {
            RoundedRectangle(cornerRadius: 2).fill(color).frame(width: 8, height: 8)
            Text(label).font(.data(9)).foregroundStyle(STheme.text2)
        }
    }

    private func headerMenu(_ detail: CourseDetail) -> some View {
        Menu {
            if detail.course.status == .generating {
                Button(role: .destructive) {
                    showingCancelConfirm = true
                } label: {
                    Label("Cancel generation", systemImage: "stop.circle")
                }
            }
            Button(role: .destructive) {
                showingDeleteConfirm = true
            } label: {
                Label("Delete course", systemImage: "trash")
            }
        } label: {
            Image(systemName: "ellipsis.circle")
        }
        .accessibilityLabel("Course actions")
    }

    // MARK: - actions

    private func refresh() async {
        do {
            detail = try await APIClient.shared.getCourse(baseURL: serverURL, courseId: courseId)
            loadError = nil
        } catch {
            // Recorded on every failure, not just the first: with content
            // already on screen it drives the stale-data banner instead of
            // the full-screen error.
            loadError = error.localizedDescription
        }
    }

    private func retry() async {
        do {
            _ = try await APIClient.shared.retryCourse(
                baseURL: serverURL, courseId: courseId, architectConfig: pickedRetryConfig
            )
            await refresh()
        } catch {
            alert = SAlert.failure("Retry failed", error)
        }
    }

    private func cancel() async {
        do {
            try await APIClient.shared.cancelCourse(baseURL: serverURL, courseId: courseId)
            await refresh()
        } catch {
            alert = SAlert.failure("Cancel failed", error)
        }
    }

    private func deleteCourse() async {
        do {
            try await APIClient.shared.deleteCourse(baseURL: serverURL, courseId: courseId)
            dismiss()
        } catch {
            alert = SAlert.failure("Delete failed", error)
        }
    }
}

// MARK: - generating panel

/// The live run view: elapsed clock (ticking client-side between polls),
/// iteration/node/cost counters, and the tail of the activity feed.
private struct GeneratingPanel: View {
    let job: JobProgress
    let onCancel: () -> Void

    private var startedAt: Date? { Date(iso: job.startedAt) }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                ProgressView()
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    Text(elapsedLabel(at: context.date))
                        .font(.data(12, weight: .medium))
                        .foregroundStyle(STheme.text)
                        .monospacedDigit()
                }
                Spacer(minLength: 0)
                Button("Cancel", role: .destructive, action: onCancel)
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .tint(STheme.danger)
            }

            HStack(spacing: 14) {
                stat("iter", "\(job.iteration)/\(job.maxIterations)")
                stat("nodes", "\(job.nodesCreated)")
                stat("cost", formatUsd(job.usageSoFar.costUsd))
            }

            if !job.activity.isEmpty {
                VStack(alignment: .leading, spacing: 3) {
                    // Oldest-first server-side; show the last few, newest at
                    // the bottom like a log tail.
                    ForEach(job.activity.suffix(8)) { event in
                        Text(event.label)
                            .font(.data(10))
                            .foregroundStyle(STheme.text2)
                            .lineLimit(1)
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(STheme.raised, in: RoundedRectangle(cornerRadius: STheme.rSm))
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .cardBackground(stateColor: STheme.accent)
    }

    private func stat(_ label: String, _ value: String) -> some View {
        HStack(spacing: 4) {
            Text(label).font(.data(10)).foregroundStyle(STheme.text2)
            Text(value).font(.data(11, weight: .medium)).foregroundStyle(STheme.text)
        }
    }

    private func elapsedLabel(at now: Date) -> String {
        guard let startedAt else { return "—" }
        let s = max(0, Int(now.timeIntervalSince(startedAt)))
        return String(format: "%d:%02d", s / 60, s % 60)
    }
}

// MARK: - DAG canvas

/// The graph itself: layoutDag geometry drawn into a SwiftUI Canvas, with
/// pinch-zoom, drag-pan, and tap-to-open. Pure rendering — all layout math
/// lives in DagLayout.swift (parity-tested against the web implementation).
struct DagCanvasView: View {
    let onTap: (String) -> Void

    // Computed once in init, not as computed properties: SwiftUI re-evaluates
    // the body on every gesture frame, and layoutDag is a full graph layout.
    private let layout: DagLayout
    private let nodesById: [String: PublicNode]

    @State private var scale: CGFloat = 1
    @State private var baseScale: CGFloat = 1
    @State private var offset: CGSize = .zero
    @State private var baseOffset: CGSize = .zero
    @State private var fitted = false
    /// The one-shot fit scale, which a wide graph pushes below the gesture
    /// floor — pinching can then return to it but no further.
    @State private var fitScale: CGFloat = DagCanvasView.minScale

    private static let minScale: CGFloat = 0.4
    private static let maxScale: CGFloat = 2.5

    init(nodes: [PublicNode], edges: [Edge], onTap: @escaping (String) -> Void) {
        self.onTap = onTap
        self.layout = layoutDag(nodes: nodes, edges: edges)
        // Server data: a duplicate id must not trap. Last one wins, matching
        // the web client's object-literal build.
        self.nodesById = Dictionary(nodes.map { ($0.id, $0) }, uniquingKeysWith: { _, new in new })
    }

    /// Gesture floor — normally 0.4, but never above the fit scale, or a
    /// graph too wide to fit couldn't be zoomed back out to whole-graph view.
    private var gestureMinScale: CGFloat { min(Self.minScale, fitScale) }

    var body: some View {
        GeometryReader { geo in
            let layout = layout
            let byId = nodesById
            ZStack(alignment: .bottomTrailing) {
                Canvas { context, _ in
                    context.translateBy(x: offset.width, y: offset.height)
                    context.scaleBy(x: scale, y: scale)
                    draw(layout: layout, byId: byId, into: &context)
                }
                .contentShape(Rectangle())
                .gesture(tapGesture(layout: layout))
                .simultaneousGesture(dragGesture(viewSize: geo.size, layout: layout))
                .simultaneousGesture(zoomGesture(viewSize: geo.size, layout: layout))

                zoomButtons(viewSize: geo.size, layout: layout)
                    .padding(12)
            }
            .onAppear { fitIfNeeded(viewSize: geo.size, layout: layout) }
            .onChange(of: geo.size) { _, size in
                // Fitting stays one-shot (a rotation shouldn't throw away the
                // user's zoom), but the pan clamp is size-dependent, so an
                // offset that was legal at the old size gets re-clamped.
                fitIfNeeded(viewSize: size, layout: layout)
                offset = clampedOffset(offset, viewSize: size, layout: layout)
                baseOffset = offset
            }
        }
        .clipped()
    }

    // MARK: drawing

    private func draw(layout: DagLayout, byId: [String: PublicNode], into context: inout GraphicsContext) {
        // Edges under nodes, matching the web z-order.
        for edge in layout.edges {
            var path = Path()
            path.move(to: edge.start)
            path.addCurve(to: edge.end, control1: edge.control1, control2: edge.control2)
            context.stroke(path, with: .color(STheme.hairline2), lineWidth: 1.2)
            context.fill(arrowhead(at: edge), with: .color(STheme.hairline2))
        }

        for laid in layout.nodes {
            guard let node = byId[laid.id] else { continue }
            let rect = CGRect(x: laid.x, y: laid.y, width: laid.w, height: laid.h)
            let isCapsule = node.kind == .consolidation
            let radius = isCapsule ? rect.height / 2 : STheme.rMd
            let shape = Path(roundedRect: rect, cornerRadius: radius)
            let color = isCapsule ? STheme.counter : STheme.nodeColor(node.status)

            context.fill(shape, with: .color(fillColor(node)))
            context.stroke(
                shape, with: .color(color),
                lineWidth: node.status == .inProgress ? 1.8 : 1.2
            )

            var label = AttributedString(node.name)
            label.font = .system(size: 10, weight: .medium)
            label.foregroundColor = isCapsule ? STheme.counter : labelColor(node)
            // multilineTextAlignment returns `some View`, which Canvas can't
            // draw — GraphicsContext takes the Text itself.
            context.draw(Text(label), in: rect.insetBy(dx: 7, dy: 4))
        }
    }

    private func fillColor(_ node: PublicNode) -> Color {
        if node.kind == .consolidation { return STheme.counterSoft }
        switch node.status {
        case .solved: return STheme.solvedSoft
        case .revealed: return STheme.revealedSoft
        case .inProgress: return STheme.accentSoft
        case .unvisited, .unknown: return STheme.surface
        }
    }

    private func labelColor(_ node: PublicNode) -> Color {
        node.status == .unvisited ? STheme.text2 : STheme.text
    }

    /// Small solid triangle at the edge end, oriented along the final bezier
    /// tangent (control2 → end).
    private func arrowhead(at edge: LaidEdge) -> Path {
        let angle = atan2(edge.end.y - edge.control2.y, edge.end.x - edge.control2.x)
        let size: CGFloat = 5
        var path = Path()
        path.move(to: edge.end)
        path.addLine(
            to: CGPoint(
                x: edge.end.x - size * cos(angle - 0.5),
                y: edge.end.y - size * sin(angle - 0.5)
            ))
        path.addLine(
            to: CGPoint(
                x: edge.end.x - size * cos(angle + 0.5),
                y: edge.end.y - size * sin(angle + 0.5)
            ))
        path.closeSubpath()
        return path
    }

    // MARK: gestures

    private func tapGesture(layout: DagLayout) -> some Gesture {
        SpatialTapGesture().onEnded { value in
            let point = CGPoint(
                x: (value.location.x - offset.width) / scale,
                y: (value.location.y - offset.height) / scale
            )
            // Generous hit slop — graph nodes are small at fit-to-width zoom.
            if let hit = layout.nodes.first(where: {
                CGRect(x: $0.x, y: $0.y, width: $0.w, height: $0.h)
                    .insetBy(dx: -6, dy: -6).contains(point)
            }) {
                onTap(hit.id)
            }
        }
    }

    private func dragGesture(viewSize: CGSize, layout: DagLayout) -> some Gesture {
        DragGesture(minimumDistance: 6)
            .onChanged { value in
                offset = clampedOffset(
                    CGSize(
                        width: baseOffset.width + value.translation.width,
                        height: baseOffset.height + value.translation.height
                    ),
                    viewSize: viewSize, layout: layout
                )
            }
            .onEnded { _ in baseOffset = offset }
    }

    private func zoomGesture(viewSize: CGSize, layout: DagLayout) -> some Gesture {
        MagnifyGesture()
            .onChanged { value in
                let proposed = baseScale * value.magnification
                let clamped = min(Self.maxScale, max(gestureMinScale, proposed))
                // Zoom about the pinch start point so content doesn't jump.
                let anchor = value.startLocation
                let factor = clamped / scale
                offset = clampedOffset(
                    CGSize(
                        width: anchor.x - (anchor.x - offset.width) * factor,
                        height: anchor.y - (anchor.y - offset.height) * factor
                    ),
                    viewSize: viewSize, layout: layout, scale: clamped
                )
                scale = clamped
            }
            .onEnded { _ in
                baseScale = scale
                baseOffset = offset
            }
    }

    private func zoomButtons(viewSize: CGSize, layout: DagLayout) -> some View {
        VStack(spacing: 6) {
            Button { step(1.25, viewSize: viewSize, layout: layout) } label: {
                Image(systemName: "plus")
            }
            Button { step(0.8, viewSize: viewSize, layout: layout) } label: {
                Image(systemName: "minus")
            }
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
        .tint(STheme.accent)
        .background(STheme.surface.opacity(0.85), in: RoundedRectangle(cornerRadius: STheme.rMd))
    }

    private func step(_ factor: CGFloat, viewSize: CGSize, layout: DagLayout) {
        let clamped = min(Self.maxScale, max(gestureMinScale, scale * factor))
        let center = CGPoint(x: viewSize.width / 2, y: viewSize.height / 2)
        let zoom = clamped / scale
        offset = clampedOffset(
            CGSize(
                width: center.x - (center.x - offset.width) * zoom,
                height: center.y - (center.y - offset.height) * zoom
            ),
            viewSize: viewSize, layout: layout, scale: clamped
        )
        scale = clamped
        baseScale = scale
        baseOffset = offset
    }

    /// Keeps at least 80pt of content on screen in each axis so a runaway pan
    /// can't fling the graph away entirely.
    private func clampedOffset(
        _ proposed: CGSize, viewSize: CGSize, layout: DagLayout, scale: CGFloat? = nil
    ) -> CGSize {
        let s = scale ?? self.scale
        let contentW = layout.width * s
        let contentH = layout.height * s
        let margin: CGFloat = 80
        return CGSize(
            width: min(viewSize.width - margin, max(margin - contentW, proposed.width)),
            height: min(viewSize.height - margin, max(margin - contentH, proposed.height))
        )
    }

    private func fitIfNeeded(viewSize: CGSize, layout: DagLayout) {
        guard !fitted, viewSize.width > 0, layout.width > 0 else { return }
        fitted = true
        // Fit-to-width, but never blow tiny graphs up past 1:1. Deliberately
        // NOT floored at minScale: a graph wide enough to need less than 0.4
        // must still open showing all of it.
        scale = min(1, viewSize.width / layout.width)
        fitScale = scale
        baseScale = scale
        // Center horizontally, start at the top — through the same clamp the
        // gestures use, so the opening view can't already be out of bounds.
        offset = clampedOffset(
            CGSize(width: (viewSize.width - layout.width * scale) / 2, height: 12),
            viewSize: viewSize, layout: layout
        )
        baseOffset = offset
    }
}

#Preview {
    NavigationStack {
        CourseView(courseId: "seed0001")
    }
}
