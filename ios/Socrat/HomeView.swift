import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

// The app's root screen: the "new course" composer plus the course list, and
// the single NavigationStack every other screen pushes onto. Mirrors
// apps/web/app/page.tsx (create form + rows + retry) with the phone
// affordances the web has no need for — swipe-to-delete, a photo picker, and
// a connection banner for the frequently-asleep tailnet server.

// MARK: - navigation routes

/// Value-based routes for the one NavigationStack (owned by HomeView).
/// Registered as `.navigationDestination` at the stack root so both hops
/// (home → course → node) resolve from anywhere in the stack.
struct CourseRoute: Hashable {
    let courseId: String
}

struct NodeRoute: Hashable {
    let courseId: String
    let nodeId: String
}

// MARK: - shared small pieces
//
// Screen-level pieces the four views share live here — every screen already
// imports this file for the navigation routes.

/// A one-shot error/notice alert. Identifiable so a fresh failure re-presents
/// even while an older one is still on screen.
struct SAlert: Identifiable, Equatable {
    let id = UUID()
    let title: String
    var detail: String?

    init(_ title: String, detail: String? = nil) {
        self.title = title
        self.detail = detail
    }

    /// The standard mapping for a thrown APIClient error: the action that
    /// failed as the title, the server's own message as the body.
    static func failure(_ what: String, _ error: Error) -> SAlert {
        SAlert(what, detail: error.localizedDescription)
    }
}

extension View {
    /// Presents `alert` and clears it on dismiss.
    func sAlert(_ alert: Binding<SAlert?>) -> some View {
        self.alert(
            alert.wrappedValue?.title ?? "",
            isPresented: Binding(
                get: { alert.wrappedValue != nil },
                set: { if !$0 { alert.wrappedValue = nil } }
            ),
            presenting: alert.wrappedValue
        ) { _ in
            Button("OK", role: .cancel) {}
        } message: { presented in
            if let detail = presented.detail { Text(detail) }
        }
    }
}

/// The 3pt rail under a course row — solved+revealed over nodeCount.
struct ThinProgressBar: View {
    let value: Double
    var tint: Color = STheme.accent

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule().fill(STheme.hairline)
                Capsule()
                    .fill(tint)
                    .frame(width: max(0, min(1, value)) * geo.size.width)
            }
        }
        .frame(height: 3)
    }
}

/// StatusPill with a slow breathe — only ever used for `generating`, so the
/// list reads as live without a spinner per row.
struct PulsingPill: View {
    let text: String
    var tint: Color = STheme.accent
    @State private var dim = false

    var body: some View {
        StatusPill(text: text, tint: tint)
            .opacity(dim ? 0.5 : 1)
            .animation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true), value: dim)
            .onAppear { dim = true }
    }
}

/// "can't reach socrat" — shown whenever ConnectionModel has a verdict and
/// that verdict is bad. `.checking` renders nothing: the first check on a
/// cold launch shouldn't flash a failure banner.
struct ConnectionBanner: View {
    let connection: ConnectionModel

    var body: some View {
        if connection.status == .unreachable {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: "wifi.exclamationmark")
                    .font(.system(size: 12))
                    .foregroundStyle(STheme.danger)
                VStack(alignment: .leading, spacing: 2) {
                    Text("can't reach socrat")
                        .font(.data(11, weight: .semibold))
                        .foregroundStyle(STheme.danger)
                    if let lastError = connection.lastError {
                        Text(lastError)
                            .font(.voice(11))
                            .foregroundStyle(STheme.text2)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(10)
            .background(STheme.dangerSoft, in: RoundedRectangle(cornerRadius: STheme.rMd))
        }
    }
}

/// The model × effort chip both agent pickers use (architect on Home/Course,
/// judge on Node/Settings). Effort is disabled — and reported as nil — for
/// models that reject it, matching AgentModel.acceptsEffort.
struct AgentConfigMenu: View {
    let label: String
    let model: AgentModel
    let effort: Effort?
    /// Effort restored when switching back to a model that accepts one.
    var fallbackEffort: Effort = .high
    let onChange: (AgentModel, Effort?) -> Void

    var body: some View {
        Menu {
            Section("model") {
                ForEach(AgentModel.allCases) { candidate in
                    Button {
                        onChange(
                            candidate,
                            candidate.acceptsEffort ? (effort ?? fallbackEffort) : nil
                        )
                    } label: {
                        if candidate == model {
                            Label(candidate.label, systemImage: "checkmark")
                        } else {
                            Text(candidate.label)
                        }
                    }
                }
            }
            if model.acceptsEffort {
                Section("effort") {
                    ForEach(Effort.allCases) { candidate in
                        Button {
                            onChange(model, candidate)
                        } label: {
                            if candidate == effort {
                                Label(candidate.label, systemImage: "checkmark")
                            } else {
                                Text(candidate.label)
                            }
                        }
                    }
                }
            }
        } label: {
            HStack(spacing: 4) {
                Text("\(label): \(model.label)\(effort.map { " · \($0.label)" } ?? "")")
                    .font(.data(11))
                Image(systemName: "chevron.down").font(.system(size: 8, weight: .semibold))
            }
            .foregroundStyle(STheme.accent)
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .background(STheme.accentSoft, in: Capsule())
        }
        .accessibilityLabel("\(label) model and effort")
    }
}

/// A removable reference chip (file or URL) in the create form.
struct ReferenceChip: View {
    let title: String
    var trailing: String?
    let onRemove: () -> Void

    var body: some View {
        Button(action: onRemove) {
            HStack(spacing: 4) {
                Text(title).font(.data(10)).lineLimit(1)
                if let trailing {
                    Text(trailing).font(.data(10)).foregroundStyle(STheme.text2)
                }
                Image(systemName: "xmark").font(.system(size: 7, weight: .bold))
            }
            .foregroundStyle(STheme.text)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(STheme.raised, in: Capsule())
            .overlay(Capsule().stroke(STheme.hairline2, lineWidth: 1))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Remove \(title)")
    }
}

// MARK: - HomeView

@MainActor
struct HomeView: View {
    @AppStorage("serverURL") private var serverURL = SocratDefaults.serverURL
    @AppStorage("defaultArchitectModel") private var defaultArchitectModel =
        ArchitectConfig.default.model.rawValue
    @AppStorage("defaultArchitectEffort") private var defaultArchitectEffort =
        ArchitectConfig.default.effort?.rawValue ?? ""
    @Environment(\.scenePhase) private var scenePhase

    @State private var connection = ConnectionModel()
    @State private var courses: [CourseListItem] = []
    @State private var listError: String?
    @State private var loadedOnce = false

    // --- create form ---
    @State private var topic = ""
    @State private var files: [UploadFile] = []
    @State private var urls: [String] = []
    /// nil until the picker is touched — the form then shows the Settings
    /// default (which is itself seeded from ArchitectConfig.default).
    @State private var pickedArchitect: ArchitectConfig?
    @State private var building = false
    @State private var showingFileImporter = false
    @State private var photoItems: [PhotosPickerItem] = []
    @State private var showingURLPrompt = false
    @State private var urlInput = ""
    @State private var showingCapConfirm = false
    /// Monotonic, never reused: `files.count` would hand the same name to a
    /// second photo after the first was removed, and the server stores
    /// references by filename.
    @State private var photoSeq = 0

    // --- row actions ---
    @State private var pendingDelete: CourseListItem?
    @State private var rejectionNotice: SAlert?
    @State private var alert: SAlert?
    @FocusState private var topicFocused: Bool

    private var trimmedTopic: String {
        topic.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var settingsArchitect: ArchitectConfig {
        let model = AgentModel(rawValue: defaultArchitectModel) ?? ArchitectConfig.default.model
        let effort = Effort(rawValue: defaultArchitectEffort)
        return ArchitectConfig(model: model, effort: model.acceptsEffort ? effort : nil)
    }

    private var architectConfig: ArchitectConfig { pickedArchitect ?? settingsArchitect }

    private var totalBytes: Int { files.reduce(0) { $0 + $1.data.count } }
    private var overCap: Bool { totalBytes > referenceSoftCapBytes }
    private var anyGenerating: Bool { courses.contains { $0.status == .generating } }

    var body: some View {
        NavigationStack {
            List {
                if connection.status == .unreachable {
                    Section {
                        ConnectionBanner(connection: connection)
                            .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 16))
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                    }
                }

                Section {
                    newCourseCard
                        .listRowInsets(EdgeInsets(top: 8, leading: 16, bottom: 8, trailing: 16))
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                }

                Section {
                    if courses.isEmpty {
                        Text(listError ?? (loadedOnce ? "No courses yet — derive something." : "Loading…"))
                            .font(.voice(12))
                            .foregroundStyle(listError == nil ? STheme.text2 : STheme.danger)
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                    } else {
                        ForEach(courses) { course in
                            courseRow(course)
                                .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16))
                                .listRowBackground(Color.clear)
                                .listRowSeparator(.hidden)
                                .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                    Button(role: .destructive) {
                                        pendingDelete = course
                                    } label: {
                                        Label("Delete", systemImage: "trash")
                                    }
                                }
                        }
                    }
                } header: {
                    Text("Courses").sLabelStyle()
                }
            }
            .listStyle(.plain)
            .sListStyle()
            .navigationTitle("socrat")
            .navigationBarTitleDisplayMode(.large)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    NavigationLink {
                        SettingsView()
                    } label: {
                        Image(systemName: "gearshape")
                    }
                    .accessibilityLabel("Settings")
                }
            }
            .navigationDestination(for: CourseRoute.self) { route in
                CourseView(courseId: route.courseId)
            }
            .navigationDestination(for: NodeRoute.self) { route in
                NodeView(courseId: route.courseId, nodeId: route.nodeId)
            }
            .refreshable { await refresh() }
            .task(id: scenePhase) {
                guard scenePhase == .active else { return }
                await connection.check(baseURL: serverURL)
                await refresh()
                while !Task.isCancelled {
                    // 2s while a course is mid-generation so the node counter
                    // and the ready flip land promptly; 4s otherwise.
                    try? await Task.sleep(for: .seconds(anyGenerating ? 2 : 4))
                    if Task.isCancelled { break }
                    await connection.check(baseURL: serverURL)
                    await refresh()
                }
            }
            .confirmationDialog(
                "Delete this course?",
                isPresented: Binding(
                    get: { pendingDelete != nil },
                    set: { if !$0 { pendingDelete = nil } }
                ),
                presenting: pendingDelete
            ) { course in
                Button("Delete course", role: .destructive) {
                    Task { await delete(course) }
                }
                Button("Cancel", role: .cancel) {}
            } message: { course in
                Text("Delete \"\(course.topic)\"? All nodes, chats, and history — permanent.")
            }
            .confirmationDialog(
                "Over the soft cap",
                isPresented: $showingCapConfirm,
                titleVisibility: .visible
            ) {
                Button("Continue anyway") { Task { await build() } }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text(
                    "Total reference payload is \(formatBytes(totalBytes)), over the "
                        + "\(formatBytes(referenceSoftCapBytes)) soft cap. Generation may be slower."
                )
            }
            .alert("Add a reference URL", isPresented: $showingURLPrompt) {
                TextField("https://…", text: $urlInput)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                Button("Add") { addURL() }
                Button("Cancel", role: .cancel) { urlInput = "" }
            }
            .fileImporter(
                isPresented: $showingFileImporter,
                allowedContentTypes: [.pdf, .plainText, .text, .image],
                allowsMultipleSelection: true
            ) { result in
                switch result {
                case .success(let picked): addFiles(picked)
                case .failure(let error): alert = SAlert.failure("Couldn't read that file", error)
                }
            }
            .onChange(of: photoItems) { _, items in
                guard !items.isEmpty else { return }
                Task { await addPhotos(items) }
            }
            .sAlert($alert)
            .sAlert($rejectionNotice)
        }
    }

    // MARK: - create form

    private var newCourseCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("New course")
                .font(.voice(14, weight: .semibold))
                .foregroundStyle(STheme.text)

            TextField("What do you want to derive?", text: $topic, axis: .vertical)
                .lineLimit(1...4)
                .focused($topicFocused)
                .sField(focused: topicFocused)
                .submitLabel(.done)

            // reference affordances — the phone equivalent of the web's
            // drag-and-drop dropzone
            HStack(spacing: 6) {
                Button { showingFileImporter = true } label: {
                    chipLabel("files", systemImage: "doc")
                }
                .buttonStyle(.plain)

                PhotosPicker(selection: $photoItems, maxSelectionCount: 10, matching: .images) {
                    chipLabel("photos", systemImage: "photo")
                }
                .buttonStyle(.plain)

                Button {
                    urlInput = ""
                    showingURLPrompt = true
                } label: {
                    chipLabel("URL", systemImage: "link")
                }
                .buttonStyle(.plain)

                Spacer(minLength: 0)
            }

            if !files.isEmpty || !urls.isEmpty {
                referenceChips
            }

            if overCap {
                Text(
                    "⚠ Reference payload is \(formatBytes(totalBytes)) — over the "
                        + "\(formatBytes(referenceSoftCapBytes)) soft cap. Generation may be slower."
                )
                .font(.voice(11))
                .foregroundStyle(STheme.revealed)
                .fixedSize(horizontal: false, vertical: true)
            }

            HStack(spacing: 10) {
                Button {
                    topicFocused = false
                    if overCap {
                        showingCapConfirm = true
                    } else {
                        Task { await build() }
                    }
                } label: {
                    if building {
                        ProgressView().frame(maxWidth: .infinity)
                    } else {
                        Text("Build course").font(.voice(13, weight: .medium))
                            .frame(maxWidth: .infinity)
                    }
                }
                .buttonStyle(.borderedProminent)
                .tint(STheme.accent)
                .disabled(trimmedTopic.isEmpty || building)

                AgentConfigMenu(
                    label: "architect",
                    model: architectConfig.model,
                    effort: architectConfig.effort,
                    fallbackEffort: ArchitectConfig.default.effort ?? .max
                ) { model, effort in
                    pickedArchitect = ArchitectConfig(model: model, effort: effort)
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .cardBackground(stateColor: STheme.accent)
    }

    private func chipLabel(_ title: String, systemImage: String) -> some View {
        HStack(spacing: 4) {
            Image(systemName: systemImage).font(.system(size: 9, weight: .semibold))
            Text(title).font(.data(10))
        }
        .foregroundStyle(STheme.accent)
        .padding(.horizontal, 9)
        .padding(.vertical, 5)
        .background(STheme.accentSoft, in: Capsule())
    }

    /// Reference list — one chip per row. Filenames run long and the phone is
    /// narrow, so a wrapping flow layout (which iOS 17 has no native support
    /// for anyway) would buy nothing here.
    private var referenceChips: some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(Array(files.enumerated()), id: \.offset) { index, file in
                ReferenceChip(title: file.filename, trailing: formatBytes(file.data.count)) {
                    files.remove(at: index)
                }
            }
            ForEach(urls, id: \.self) { url in
                ReferenceChip(title: displayURL(url)) {
                    urls.removeAll { $0 == url }
                }
            }
        }
    }

    private func displayURL(_ url: String) -> String {
        var trimmed = url
        for prefix in ["https://", "http://"] where trimmed.hasPrefix(prefix) {
            trimmed = String(trimmed.dropFirst(prefix.count))
        }
        return trimmed.count > 34 ? String(trimmed.prefix(34)) + "…" : trimmed
    }

    // MARK: - course row

    private func courseRow(_ course: CourseListItem) -> some View {
        let done = course.solvedCount + course.revealedCount
        return NavigationLink(value: CourseRoute(courseId: course.id)) {
            VStack(alignment: .leading, spacing: 6) {
                Text(course.topic)
                    .font(.voice(14, weight: .medium))
                    .foregroundStyle(STheme.text)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)

                if course.status != .rejected {
                    ThinProgressBar(
                        value: course.progress,
                        tint: STheme.courseColor(course.status)
                    )
                }

                HStack(spacing: 8) {
                    if course.status != .rejected {
                        Text("\(done)/\(course.nodeCount) solved")
                            .font(.data(10))
                            .foregroundStyle(STheme.text2)
                    }
                    if course.costUsd > 0 {
                        Text("· \(formatUsd(course.costUsd))")
                            .font(.data(10))
                            .foregroundStyle(STheme.text2)
                    }

                    Spacer(minLength: 4)

                    if course.status.isRetryable {
                        Button("Retry") { Task { await retry(course) } }
                            .font(.data(10, weight: .medium))
                            .buttonStyle(.bordered)
                            .controlSize(.mini)
                            .tint(STheme.accent)
                    }

                    statusPill(course)
                }
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .cardBackground(
                stateColor: STheme.courseColor(course.status),
                flagged: course.status == .failed
            )
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private func statusPill(_ course: CourseListItem) -> some View {
        if course.status == .generating {
            PulsingPill(text: "generating", tint: STheme.accent)
        } else if course.status == .rejected {
            // The web puts the reason in a hover tooltip; on a phone it's a
            // tap on the pill.
            Button {
                rejectionNotice = SAlert(
                    "Declined",
                    detail: course.rejectionReason ?? "No reason given"
                )
            } label: {
                StatusPill(text: "declined", tint: STheme.revealed)
            }
            .buttonStyle(.plain)
        } else {
            StatusPill(text: course.status.rawValue, tint: STheme.courseColor(course.status))
        }
    }

    // MARK: - actions

    private func refresh() async {
        do {
            courses = try await APIClient.shared.listCourses(baseURL: serverURL)
            listError = nil
        } catch {
            listError = error.localizedDescription
        }
        loadedOnce = true
    }

    private func build() async {
        let topicText = trimmedTopic
        guard !topicText.isEmpty, !building else { return }
        building = true
        defer { building = false }
        do {
            _ = try await APIClient.shared.createCourse(
                baseURL: serverURL,
                topic: topicText,
                urls: urls,
                files: files,
                architectConfig: architectConfig
            )
            topic = ""
            files = []
            urls = []
            await refresh()
        } catch {
            alert = SAlert.failure("Build failed", error)
        }
    }

    private func retry(_ course: CourseListItem) async {
        do {
            try await APIClient.shared.retryCourse(baseURL: serverURL, courseId: course.id)
            await refresh()
        } catch {
            alert = SAlert.failure("Retry failed", error)
        }
    }

    private func delete(_ course: CourseListItem) async {
        do {
            try await APIClient.shared.deleteCourse(baseURL: serverURL, courseId: course.id)
            await refresh()
        } catch {
            alert = SAlert.failure("Delete failed", error)
        }
    }

    private func addURL() {
        let candidate = urlInput.trimmingCharacters(in: .whitespacesAndNewlines)
        urlInput = ""
        guard !candidate.isEmpty, !urls.contains(candidate) else { return }
        urls.append(candidate)
    }

    /// Security-scoped read of each picked document. A file that can't be
    /// read is skipped rather than failing the whole selection.
    private func addFiles(_ picked: [URL]) {
        for url in picked {
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            guard let data = try? Data(contentsOf: url) else { continue }
            files.append(
                UploadFile(
                    filename: url.lastPathComponent,
                    mimeType: UTType(filenameExtension: url.pathExtension)?.preferredMIMEType
                        ?? "application/octet-stream",
                    data: data
                )
            )
        }
    }

    private func addPhotos(_ items: [PhotosPickerItem]) async {
        for item in items {
            guard let data = try? await item.loadTransferable(type: Data.self) else { continue }
            let type = item.supportedContentTypes.first
            let ext = type?.preferredFilenameExtension ?? "jpg"
            photoSeq += 1
            files.append(
                UploadFile(
                    filename: "photo-\(photoSeq).\(ext)",
                    mimeType: type?.preferredMIMEType ?? "image/jpeg",
                    data: data
                )
            )
        }
        // Clearing re-fires onChange with an empty array, which the guard
        // there drops — so this can't loop.
        photoItems = []
    }
}

#Preview {
    HomeView()
}
