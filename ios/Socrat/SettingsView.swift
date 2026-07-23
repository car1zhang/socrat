import SwiftUI

// Settings: the server URL (the one thing the web app never needed — its API
// is same-origin), connection diagnostics, appearance, and the default agent
// configs new courses/nodes start from.

@MainActor
struct SettingsView: View {
    @AppStorage("serverURL") private var serverURL = SocratDefaults.serverURL
    @AppStorage("appearance") private var appearance = "system"
    @AppStorage("defaultArchitectModel") private var defaultArchitectModel =
        ArchitectConfig.default.model.rawValue
    @AppStorage("defaultArchitectEffort") private var defaultArchitectEffort =
        ArchitectConfig.default.effort?.rawValue ?? ""
    @AppStorage("defaultJudgeModel") private var defaultJudgeModel =
        JudgeConfig.default.model.rawValue
    @AppStorage("defaultJudgeEffort") private var defaultJudgeEffort =
        JudgeConfig.default.effort?.rawValue ?? ""

    @State private var connection = ConnectionModel()
    /// Debounce so we don't health-check every keystroke of the URL field.
    @State private var checkTask: Task<Void, Never>?
    @FocusState private var urlFocused: Bool

    private var architect: ArchitectConfig {
        let model = AgentModel(rawValue: defaultArchitectModel) ?? ArchitectConfig.default.model
        return ArchitectConfig(
            model: model,
            effort: model.acceptsEffort ? Effort(rawValue: defaultArchitectEffort) : nil
        )
    }

    private var judge: JudgeConfig {
        let model = AgentModel(rawValue: defaultJudgeModel) ?? JudgeConfig.default.model
        return JudgeConfig(
            model: model,
            effort: model.acceptsEffort ? Effort(rawValue: defaultJudgeEffort) : nil
        )
    }

    var body: some View {
        List {
            sSection("Server") {
                TextField("http://100.x.y.z:5050", text: $serverURL)
                    .font(.data(12))
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .focused($urlFocused)
                    .onChange(of: serverURL) { scheduleCheck() }

                connectionRow

                Text("Run `npm run dev:tailnet` on the Mac. Traffic stays inside your tailnet — plain HTTP over WireGuard, nothing on LAN or public.")
                    .font(.voice(11))
                    .foregroundStyle(STheme.text2)
            }

            sSection("Appearance") {
                Picker("Theme", selection: $appearance) {
                    Text("System").tag("system")
                    Text("Light").tag("light")
                    Text("Dark").tag("dark")
                }
                .pickerStyle(.segmented)
                .listRowSeparator(.hidden)
            }

            sSection("Defaults") {
                HStack {
                    Text("Architect").font(.voice(13)).foregroundStyle(STheme.text)
                    Spacer(minLength: 0)
                    AgentConfigMenu(
                        label: "architect",
                        model: architect.model,
                        effort: architect.effort,
                        fallbackEffort: ArchitectConfig.default.effort ?? .max
                    ) { model, effort in
                        defaultArchitectModel = model.rawValue
                        defaultArchitectEffort = effort?.rawValue ?? ""
                    }
                }
                HStack {
                    Text("Judge").font(.voice(13)).foregroundStyle(STheme.text)
                    Spacer(minLength: 0)
                    AgentConfigMenu(
                        label: "judge",
                        model: judge.model,
                        effort: judge.effort,
                        fallbackEffort: JudgeConfig.default.effort ?? .high
                    ) { model, effort in
                        defaultJudgeModel = model.rawValue
                        defaultJudgeEffort = effort?.rawValue ?? ""
                    }
                }
                Text("The judge default applies to nodes without a per-node override.")
                    .font(.voice(11))
                    .foregroundStyle(STheme.text2)
            }

            Section {
                Text("socrat ios · no account · tailnet-only")
                    .font(.data(10))
                    .foregroundStyle(STheme.text2)
                    .frame(maxWidth: .infinity)
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
            }
        }
        .sListStyle()
        .navigationTitle("settings")
        .navigationBarTitleDisplayMode(.inline)
        .task { await connection.check(baseURL: serverURL) }
        .onDisappear { checkTask?.cancel() }
    }

    private var connectionRow: some View {
        HStack(spacing: 8) {
            switch connection.status {
            case .checking:
                ProgressView().controlSize(.small)
                Text("checking…").font(.data(11)).foregroundStyle(STheme.text2)
            case .connected:
                StatusPill(text: "connected", tint: STheme.solved)
                if let latency = connection.latencyMs {
                    Text("\(latency) ms").font(.data(11)).foregroundStyle(STheme.text2)
                }
            case .unreachable:
                StatusPill(text: "unreachable", tint: STheme.danger)
                if let lastError = connection.lastError {
                    Text(lastError).font(.data(10)).foregroundStyle(STheme.text2).lineLimit(2)
                }
            }
            Spacer(minLength: 0)
            Button {
                Task { await connection.check(baseURL: serverURL) }
            } label: {
                Image(systemName: "arrow.clockwise")
            }
            .buttonStyle(.borderless)
            .controlSize(.small)
            .tint(STheme.accent)
            .accessibilityLabel("Re-check connection")
        }
    }

    private func scheduleCheck() {
        checkTask?.cancel()
        // Before the debounce, not after: a check of the OLD address may
        // still be in flight, and ConnectionModel collapses concurrent calls
        // — without this the stale verdict would stand and the new check
        // would be dropped. Also makes the row read `checking` immediately.
        connection.reset()
        checkTask = Task {
            try? await Task.sleep(for: .milliseconds(600))
            guard !Task.isCancelled else { return }
            await connection.check(baseURL: serverURL)
        }
    }
}

#Preview {
    NavigationStack {
        SettingsView()
    }
}
