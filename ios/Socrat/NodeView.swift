import SwiftUI

/// The two inputs that decide whether the refresh loop should be running at
/// all — `.task(id:)` needs one Hashable value, and both must re-key it.
private struct PollKey: Hashable {
    let scenePhase: ScenePhase
    let pending: Bool
}

// The node screen: problem card + judge chat — the core interactive surface.
// Mirrors apps/web/app/courses/[courseId]/nodes/[nodeId]/page.tsx: optimistic
// send, live delta bubble, commit-on-done merge, skip/decompose/revert, and
// the consolidation "finale" layout. Chat is request-driven — the only poll
// here runs while a decomposition is pending.

@MainActor
struct NodeView: View {
    let courseId: String
    let nodeId: String

    @AppStorage("serverURL") private var serverURL = SocratDefaults.serverURL
    @AppStorage("defaultJudgeModel") private var defaultJudgeModel =
        JudgeConfig.default.model.rawValue
    @AppStorage("defaultJudgeEffort") private var defaultJudgeEffort =
        JudgeConfig.default.effort?.rawValue ?? ""
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dismiss) private var dismiss

    @State private var node: PublicNode?
    @State private var chat: ChatTree?
    @State private var decompositionPending = false
    @State private var loadError: String?

    // --- composer / streaming ---
    @State private var draft = ""
    @State private var sending = false
    /// The in-flight send, cancelled on disappear so a multi-minute turn
    /// doesn't hold the socket open behind a screen nobody is looking at.
    /// The server still finishes and commits the turn.
    @State private var sendTask: Task<Void, Never>?
    /// The user's optimistic bubble while a turn is in flight (committed
    /// turns land via the done frame, which replaces this).
    @State private var optimisticUser: String?
    /// Live judge text — nil means no pending judge bubble. Delta frames
    /// carry incremental fragments (the server's scanner emits only newly
    /// completed characters; the web client accumulates the same way), so
    /// each one is APPENDED here.
    @State private var streamingText: String?
    @State private var solutionJustRevealed = false

    // --- dialogs ---
    @State private var showingSkipConfirm = false
    @State private var showingDecomposePrompt = false
    @State private var decomposeReason = ""
    @State private var pendingRevert: ChatTurn?
    @State private var problemCollapsed = false
    @State private var solutionCollapsed = true
    @State private var alert: SAlert?
    @FocusState private var composerFocused: Bool

    private var settingsJudge: JudgeConfig {
        let model = AgentModel(rawValue: defaultJudgeModel) ?? JudgeConfig.default.model
        let effort = Effort(rawValue: defaultJudgeEffort)
        return JudgeConfig(model: model, effort: model.acceptsEffort ? effort : nil)
    }

    private var judgeConfig: JudgeConfig { node?.judgeConfig ?? settingsJudge }
    private var activePath: [ChatTurn] { chat?.activePath ?? [] }

    /// Turns off the active path — the web's "N inactive turns · kept" tab.
    private var inactiveCount: Int {
        max(0, (chat?.turns.count ?? 0) - activePath.count)
    }

    var body: some View {
        Group {
            if let node {
                VStack(spacing: 0) {
                    staleBanner
                    if node.kind == .consolidation {
                        finale(node)
                    } else {
                        conceptBody(node)
                    }
                }
            } else if let loadError {
                VStack(spacing: 10) {
                    Text("Couldn't load node")
                        .font(.voice(14, weight: .semibold))
                        .foregroundStyle(STheme.danger)
                    Text(loadError).font(.voice(12)).foregroundStyle(STheme.text2)
                        .multilineTextAlignment(.center)
                }
                .padding(24)
            } else {
                ProgressView()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(STheme.ground)
        .navigationTitle(node?.name ?? "")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let node, node.kind == .concept {
                ToolbarItem(placement: .topBarTrailing) {
                    AgentConfigMenu(
                        label: "judge",
                        model: judgeConfig.model,
                        effort: judgeConfig.effort,
                        fallbackEffort: JudgeConfig.default.effort ?? .high
                    ) { model, effort in
                        Task { await setJudgeConfig(JudgeConfig(model: model, effort: effort)) }
                    }
                }
            }
        }
        // Keyed on `decompositionPending` as well as the scene phase so the
        // loop below is torn down the moment there's nothing to poll for,
        // instead of waking every 2s to do nothing.
        .task(id: PollKey(scenePhase: scenePhase, pending: decompositionPending)) {
            guard scenePhase == .active else { return }
            await refresh()
            // Chat traffic is request-driven; the only background change is
            // the Architect inserting prerequisites under this node.
            guard decompositionPending else { return }
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(2))
                if Task.isCancelled { break }
                if !sending { await refresh() }
            }
        }
        .onDisappear { sendTask?.cancel() }
        .confirmationDialog(
            "Reveal the solution?", isPresented: $showingSkipConfirm, titleVisibility: .visible
        ) {
            Button("Skip and reveal", role: .destructive) { Task { await skip() } }
            Button("Keep deriving", role: .cancel) {}
        } message: {
            Text("Marks this node revealed instead of solved. There's no undo.")
        }
        .alert("Decompose this node?", isPresented: $showingDecomposePrompt) {
            TextField("What are you stuck on? (optional)", text: $decomposeReason)
            Button("Decompose") { Task { await decompose() } }
            Button("Cancel", role: .cancel) { decomposeReason = "" }
        } message: {
            Text("The Architect inserts prerequisite nodes under this one, then re-poses the problem.")
        }
        .confirmationDialog(
            "Revert here?",
            isPresented: Binding(
                get: { pendingRevert != nil },
                set: { if !$0 { pendingRevert = nil } }
            ),
            titleVisibility: .visible,
            presenting: pendingRevert
        ) { turn in
            Button("Revert to this turn", role: .destructive) {
                Task { await revert(to: turn) }
            }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text("Later turns stay in the tree as an inactive branch.")
        }
        .sAlert($alert)
    }

    /// Shown once the node is on screen and a later refresh has failed — the
    /// thread is still readable, it's just no longer live.
    @ViewBuilder
    private var staleBanner: some View {
        if loadError != nil {
            Text("refresh failing — showing stale data")
                .font(.data(10))
                .foregroundStyle(STheme.revealed)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 12)
                .padding(.vertical, 5)
                .background(STheme.revealedSoft)
        }
    }

    // MARK: - concept layout

    private func conceptBody(_ node: PublicNode) -> some View {
        VStack(spacing: 0) {
            if decompositionPending {
                decomposingBanner
            }
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 10) {
                        problemCard(node)
                        if node.solution != nil {
                            solutionCard(node)
                        }
                        chatThread
                        // Scroll anchor — kept at the very bottom.
                        Color.clear.frame(height: 1).id("bottom")
                    }
                    .padding(12)
                }
                .scrollDismissesKeyboard(.interactively)
                .onChange(of: activePath.count) { scrollToBottom(proxy) }
                .onChange(of: streamingText == nil) { scrollToBottom(proxy) }
                .onAppear { scrollToBottom(proxy, animated: false) }
            }
            composer(node)
        }
    }

    private var decomposingBanner: some View {
        HStack(spacing: 8) {
            ProgressView().controlSize(.small)
            Text("Architect is inserting prerequisites…")
                .font(.data(11))
                .foregroundStyle(STheme.accent)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(STheme.accentSoft)
    }

    private func problemCard(_ node: PublicNode) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.easeInOut(duration: 0.15)) { problemCollapsed.toggle() }
            } label: {
                HStack {
                    Text("Problem").font(.voice(13, weight: .semibold)).foregroundStyle(STheme.text)
                    if node.insertedBy != nil {
                        StatusPill(text: "inserted", tint: STheme.accent)
                    }
                    Spacer(minLength: 0)
                    Image(systemName: problemCollapsed ? "chevron.down" : "chevron.up")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(STheme.text2)
                }
            }
            .buttonStyle(.plain)

            if !problemCollapsed {
                MarkdownText(node.problem)
                ForEach(node.problemDiagrams) { diagram in
                    DiagramCard(svg: diagram.svg, caption: diagram.caption)
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .cardBackground(stateColor: STheme.nodeColor(node.status))
    }

    /// The Architect's reasoning — only rendered once `solution` is non-nil
    /// (the server's reveal gate is the sole authority).
    private func solutionCard(_ node: PublicNode) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.easeInOut(duration: 0.15)) { solutionCollapsed.toggle() }
            } label: {
                HStack {
                    Text("Architect's reasoning")
                        .font(.voice(13, weight: .semibold))
                        .foregroundStyle(STheme.revealed)
                    if solutionJustRevealed {
                        StatusPill(text: "revealed", tint: STheme.solved)
                    }
                    Spacer(minLength: 0)
                    Image(systemName: solutionCollapsed ? "chevron.down" : "chevron.up")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(STheme.text2)
                }
            }
            .buttonStyle(.plain)

            if !solutionCollapsed {
                if let solution = node.solution {
                    MarkdownText(solution)
                }
                ForEach(node.solutionDiagrams) { diagram in
                    DiagramCard(svg: diagram.svg, caption: diagram.caption)
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .cardBackground(stateColor: STheme.revealed)
    }

    // MARK: - chat thread

    private var chatThread: some View {
        VStack(alignment: .leading, spacing: 8) {
            if inactiveCount > 0 {
                branchIndicator
            }
            ForEach(activePath) { turn in
                turnBubble(turn)
            }
            if let optimisticUser {
                userBubble(optimisticUser)
            }
            if let streamingText {
                pendingJudgeBubble(streamingText)
            }
        }
    }

    private var branchIndicator: some View {
        HStack {
            Text("main · \(inactiveCount) inactive \(inactiveCount == 1 ? "turn" : "turns") kept")
                .font(.data(10))
                .foregroundStyle(STheme.text2)
            Spacer(minLength: 0)
        }
    }

    @ViewBuilder
    private func turnBubble(_ turn: ChatTurn) -> some View {
        switch turn.role {
        case .user:
            userBubble(turn.content)
                .contextMenu { revertButton(turn) }
        case .system:
            // Re-posed problems and other system inserts: full-width quiet card.
            VStack(alignment: .leading, spacing: 6) {
                Text("system").font(.data(9, weight: .medium)).foregroundStyle(STheme.text2)
                MarkdownText(turn.content)
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(STheme.raised, in: RoundedRectangle(cornerRadius: STheme.rMd))
            .contextMenu { revertButton(turn) }
        case .judge:
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Text("judge · \(shortModel(turn.model))")
                        .font(.data(9))
                        .foregroundStyle(STheme.text2)
                    if let verdict = turn.verdict {
                        StatusPill(text: verdict.label, tint: STheme.verdictColor(verdict))
                    }
                }
                MarkdownText(turn.content)
                ForEach(Array(turn.diagrams.enumerated()), id: \.offset) { _, svg in
                    DiagramCard(svg: svg)
                }
                if !turn.citations.isEmpty {
                    citationChips(turn.citations)
                }
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(STheme.surface, in: RoundedRectangle(cornerRadius: STheme.rMd))
            .overlay(
                RoundedRectangle(cornerRadius: STheme.rMd).stroke(STheme.hairline, lineWidth: 1)
            )
            .contextMenu { revertButton(turn) }
        }
    }

    private func userBubble(_ content: String) -> some View {
        HStack {
            Spacer(minLength: 40)
            Text(content)
                .font(.voice(13))
                .foregroundStyle(STheme.accentInk)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(STheme.accent, in: RoundedRectangle(cornerRadius: STheme.rLg))
        }
    }

    private func pendingJudgeBubble(_ text: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("judge · \(judgeConfig.model.label)")
                .font(.data(9))
                .foregroundStyle(STheme.text2)
            // Streaming display: plain text + caret; markdown renders on commit.
            Text(text.isEmpty ? "…" : text + " ▍")
                .font(.voice(13))
                .foregroundStyle(STheme.text)
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(STheme.surface, in: RoundedRectangle(cornerRadius: STheme.rMd))
        .overlay(
            RoundedRectangle(cornerRadius: STheme.rMd)
                .stroke(STheme.accent.opacity(0.5), lineWidth: 1)
        )
    }

    private func citationChips(_ citations: [Citation]) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(Array(citations.enumerated()), id: \.offset) { _, citation in
                if let url = URL(string: citation.url) {
                    Link(destination: url) {
                        HStack(spacing: 4) {
                            Image(systemName: "link").font(.system(size: 8))
                            Text(citation.title).font(.data(10)).lineLimit(1)
                        }
                        .foregroundStyle(STheme.accent)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(STheme.accentSoft, in: Capsule())
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func revertButton(_ turn: ChatTurn) -> some View {
        Button {
            pendingRevert = turn
        } label: {
            Label("Revert here", systemImage: "arrow.uturn.backward")
        }
    }

    // MARK: - composer

    private func composer(_ node: PublicNode) -> some View {
        HStack(alignment: .bottom, spacing: 8) {
            if !node.status.isTerminal {
                Button { showingSkipConfirm = true } label: {
                    Image(systemName: "eye")
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .tint(STheme.revealed)
                .disabled(sending)
                .accessibilityLabel("Skip — reveal solution")

                Button {
                    decomposeReason = ""
                    showingDecomposePrompt = true
                } label: {
                    Image(systemName: "arrow.triangle.branch")
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .tint(STheme.accent)
                .disabled(sending || decompositionPending)
                .accessibilityLabel("Decompose into prerequisites")
            }

            TextField("Answer…", text: $draft, axis: .vertical)
                .lineLimit(1...5)
                .focused($composerFocused)
                .sField(focused: composerFocused)
                .disabled(sending)

            Button {
                sendTask = Task { await send() }
            } label: {
                Image(systemName: "arrow.up")
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.small)
            .tint(STheme.accent)
            .disabled(sending || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            .accessibilityLabel("Send answer")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(STheme.surface)
        .overlay(alignment: .top) {
            Rectangle().fill(STheme.hairline).frame(height: 1)
        }
    }

    // MARK: - consolidation finale

    private func finale(_ node: PublicNode) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                Text(node.name)
                    .font(.voice(18, weight: .semibold))
                    .foregroundStyle(STheme.text)
                if let solution = node.solution {
                    MarkdownText(solution)
                }
                ForEach(node.diagrams) { diagram in
                    DiagramCard(svg: diagram.svg, caption: diagram.caption)
                }
                Button {
                    dismiss()
                } label: {
                    Label("Back to graph", systemImage: "arrow.left")
                        .font(.voice(13, weight: .medium))
                }
                .buttonStyle(.bordered)
                .tint(STheme.accent)
                .padding(.top, 6)
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    // MARK: - actions

    private func refresh() async {
        do {
            let detail = try await APIClient.shared.getNode(
                baseURL: serverURL, courseId: courseId, nodeId: nodeId
            )
            node = detail.node
            chat = detail.chat
            decompositionPending = detail.decompositionPending
            loadError = nil
        } catch {
            // Recorded on every failure, not just the first: with the node
            // already on screen it drives the stale-data banner instead of
            // the full-screen error.
            loadError = error.localizedDescription
        }
    }

    private func send() async {
        let content = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !content.isEmpty, !sending else { return }
        sending = true
        optimisticUser = content
        streamingText = ""
        draft = ""
        defer {
            sending = false
            optimisticUser = nil
            streamingText = nil
        }

        let hadSolution = node?.solution != nil
        do {
            let stream = APIClient.shared.sendMessage(
                baseURL: serverURL, courseId: courseId, nodeId: nodeId, content: content
            )
            for try await event in stream {
                switch event {
                case .delta(let text):
                    streamingText = (streamingText ?? "") + text
                case .done(let response):
                    commit(response)
                    if !hadSolution && response.node.solution != nil {
                        solutionJustRevealed = true
                        solutionCollapsed = false
                    }
                }
            }
        } catch {
            // The server finishes and commits an in-flight turn even when the
            // socket drops, so a failed stream does NOT mean nothing landed.
            // Refetch first; only restore the draft if the answer isn't
            // already in the committed thread.
            await refresh()
            let committed = chat?.activePath.contains {
                $0.role == .user && $0.content == content
            } ?? false
            if !committed { draft = content }

            if (error as? SocratError)?.status == 409 {
                alert = SAlert(
                    "A turn is already in flight",
                    detail: "The judge is still working on a previous answer for this node."
                )
            } else if !committed {
                alert = SAlert.failure("Send failed", error)
            }
        }
    }

    /// Merge the committed turns into the local tree by id — same semantics
    /// as the web's commit: upsert, then move the active head.
    private func commit(_ response: JudgeTurnResponse) {
        // Dropped here rather than in send()'s defer: the committed turns go
        // on screen this frame, and leaving these up until the stream closes
        // shows the user's message twice.
        optimisticUser = nil
        streamingText = nil

        var turns = chat?.turns ?? []
        // Duplicate ids are server data, so uniquing rather than trapping;
        // the map is id → index into `turns`, so last occurrence wins.
        var indexById = Dictionary(
            turns.enumerated().map { ($0.element.id, $0.offset) },
            uniquingKeysWith: { _, new in new })
        for turn in response.turns {
            if let index = indexById[turn.id] {
                turns[index] = turn
            } else {
                indexById[turn.id] = turns.count
                turns.append(turn)
            }
        }
        chat = ChatTree(nodeId: nodeId, turns: turns, activeId: response.activeId)
        node = response.node
    }

    private func skip() async {
        do {
            let updated = try await APIClient.shared.skipNode(
                baseURL: serverURL, courseId: courseId, nodeId: nodeId
            )
            node = updated
            solutionJustRevealed = true
            solutionCollapsed = false
        } catch {
            alert = SAlert.failure("Skip failed", error)
        }
    }

    private func decompose() async {
        let reason = decomposeReason.trimmingCharacters(in: .whitespacesAndNewlines)
        decomposeReason = ""
        do {
            _ = try await APIClient.shared.decomposeNode(
                baseURL: serverURL, courseId: courseId, nodeId: nodeId,
                reason: reason.isEmpty ? nil : reason
            )
            await refresh()
        } catch {
            alert = SAlert.failure("Decompose failed", error)
        }
    }

    private func revert(to turn: ChatTurn) async {
        do {
            let detail = try await APIClient.shared.revertNode(
                baseURL: serverURL, courseId: courseId, nodeId: nodeId, turnId: turn.id
            )
            node = detail.node
            chat = detail.chat
            decompositionPending = detail.decompositionPending
        } catch {
            alert = SAlert.failure("Revert failed", error)
        }
    }

    private func setJudgeConfig(_ config: JudgeConfig) async {
        do {
            // The server normalizes effort for models that reject it — the
            // returned node is the authority.
            node = try await APIClient.shared.putJudgeConfig(
                baseURL: serverURL, courseId: courseId, nodeId: nodeId, config: config
            )
        } catch {
            alert = SAlert.failure("Couldn't update judge", error)
        }
    }

    private func scrollToBottom(_ proxy: ScrollViewProxy, animated: Bool = true) {
        if animated {
            withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo("bottom", anchor: .bottom) }
        } else {
            proxy.scrollTo("bottom", anchor: .bottom)
        }
    }
}

#Preview {
    NavigationStack {
        NodeView(courseId: "seed0001", nodeId: "n1")
    }
}
