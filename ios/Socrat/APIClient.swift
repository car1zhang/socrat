import Foundation

enum SocratDefaults {
    /// The Mac's tailnet address; the Fastify server binds it via
    /// `npm run dev:tailnet` (port 5050, plain HTTP inside the tailnet).
    static let serverURL = "http://100.90.94.3:5050"
}

/// Every failure the client surfaces. `.http` carries the status because
/// callers special-case it — 409 in particular means "someone else got
/// there first" (a retry already running, a turn in flight, a decomposition
/// already pending) and should read as a normal outcome, not an error.
enum SocratError: Error, LocalizedError, Equatable {
    /// Transport or client-side failure — no HTTP status to report.
    case message(String)
    /// Non-2xx response, or an `{ok:false}` envelope on a 2xx.
    case http(status: Int, message: String)
    /// The call definitely committed nothing server-side; issuing it again
    /// is safe. Carried by an explicit `error` frame on the judge stream —
    /// the server reports the judge call failed before committing anything.
    case retryable(String)

    /// nil for failures that never reached the server.
    var status: Int? {
        if case .http(let status, _) = self { return status }
        return nil
    }

    var errorDescription: String? {
        switch self {
        case .message(let m): return m
        case .http(_, let m): return m
        case .retryable(let m): return m
        }
    }
}

/// One file part of the multipart course-creation request.
struct UploadFile: Hashable, Sendable {
    let filename: String
    let mimeType: String
    let data: Data
}

/// A frame yielded by the streamed judge turn. An `error` frame is not
/// modeled here — it's thrown, so `for try await` handles it like any other
/// failure.
enum JudgeStreamEvent: Hashable, Sendable {
    /// An incremental fragment of the judge's message — consumers append.
    /// Display hint only: the authoritative text arrives in `.done`.
    case delta(String)
    /// The terminal frame — the turns the server committed.
    case done(JudgeTurnResponse)
}

/// The API envelope every /api route wraps its payload in:
/// `{ok:true, data:...}` or `{ok:false, error:...}`. Decoded as one struct
/// with optionals rather than an enum so a payload that fails to decode
/// reports its own key path (see decodeErrorMessage) instead of collapsing
/// into "no matching case".
private struct Envelope<T: Decodable>: Decodable {
    let ok: Bool
    let data: T?
    let error: String?
}

/// GET /health — the one route outside the envelope; it answers a bare
/// `{"ok": true}`.
private struct HealthResponse: Decodable {
    let ok: Bool
}

// Request bodies. Swift's synthesized Encodable uses encodeIfPresent for
// Optionals, so a nil field is omitted from the JSON entirely — which is
// exactly what the routes want (absent architectConfig = keep the stored
// one; absent nodeId = cancel the whole course).
private struct RetryRequest: Encodable {
    let architectConfig: ArchitectConfig?
}

private struct CancelRequest: Encodable {
    let nodeId: String?
}

private struct DecomposeRequest: Encodable {
    let reason: String?
}

private struct RevertRequest: Encodable {
    let turnId: String
}

private struct MessageRequest: Encodable {
    let content: String
}

/// Turns a DecodingError into the exact key path/expectation that failed,
/// instead of Swift's generic localizedDescription — otherwise every wire
/// drift shows up as an opaque "couldn't parse server response". Array
/// indices render as bracketed segments (data.nodes[3].kind) rather than
/// dotted ones, and attach without a leading dot.
private func decodingFailureDescription(_ error: Error) -> String {
    guard let decodingError = error as? DecodingError else {
        return "couldn't parse server response: \(error.localizedDescription)"
    }
    func keyPath(_ codingPath: [CodingKey]) -> String {
        var result = ""
        for key in codingPath {
            if let index = key.intValue {
                result += "[\(index)]"
            } else {
                result += result.isEmpty ? key.stringValue : ".\(key.stringValue)"
            }
        }
        return result
    }
    switch decodingError {
    case .typeMismatch(_, let context):
        let fullPath = keyPath(context.codingPath)
        return fullPath.isEmpty
            ? context.debugDescription
            : "key \"\(fullPath)\": \(context.debugDescription)"
    case .keyNotFound(let key, let context):
        let fullPath = context.codingPath.isEmpty
            ? key.stringValue
            : keyPath(context.codingPath) + "." + key.stringValue
        return "missing key \"\(fullPath)\": \(context.debugDescription)"
    case .valueNotFound(let type, let context):
        let fullPath = keyPath(context.codingPath)
        return fullPath.isEmpty
            ? "expected \(type), found null"
            : "key \"\(fullPath)\": expected \(type), found null"
    case .dataCorrupted(let context):
        let fullPath = keyPath(context.codingPath)
        return fullPath.isEmpty
            ? "malformed response: \(context.debugDescription)"
            : "key \"\(fullPath)\": \(context.debugDescription)"
    @unknown default:
        return "couldn't parse server response: \(decodingError.localizedDescription)"
    }
}

/// One networking client for the whole app: plain async/await URLSession,
/// generic get/post/put/delete plumbing that unwraps the API envelope, and a
/// typed convenience method per endpoint. An actor so it's safe to share a
/// single instance (and its URLSession) across concurrently-refreshing views
/// without any manual locking.
actor APIClient {
    static let shared = APIClient()

    private let session: URLSession
    // Multi-MB reference uploads over cellular can easily take longer than
    // the snappy 5s resource cap every other call uses — a dedicated session
    // with a generous resource timeout, used only by createCourse.
    private let uploadSession: URLSession
    // The judge stream deliberately does NOT use either of the above: a turn
    // takes as long as the model takes. `timeoutIntervalForRequest` here is
    // the *idle* budget between chunks (the server sends deltas
    // continuously once it starts), and the resource cap is a 10-minute
    // backstop so a wedged socket can't hang the composer forever.
    // `nonisolated` so the streaming path can reach it without occupying the
    // actor for the whole turn — otherwise every poll would queue behind it.
    private nonisolated let streamSession: URLSession
    private let decoder = JSONDecoder()
    private let encoder = JSONEncoder()

    private init() {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 5
        config.timeoutIntervalForResource = 5
        session = URLSession(configuration: config)

        let uploadConfig = URLSessionConfiguration.ephemeral
        // The 20MB reference soft cap is a warning the user can wave through,
        // and a cellular tailnet hop is slow — 10 minutes, not 60 seconds.
        uploadConfig.timeoutIntervalForResource = 600
        uploadSession = URLSession(configuration: uploadConfig)

        let streamConfig = URLSessionConfiguration.ephemeral
        // timeoutIntervalForRequest is an IDLE budget, and the judge route
        // sends nothing until the first delta — a high-effort turn can think
        // for minutes before one arrives. Only the resource cap bounds it.
        streamConfig.timeoutIntervalForRequest = 600
        streamConfig.timeoutIntervalForResource = 600
        streamSession = URLSession(configuration: streamConfig)
    }

    // MARK: - low-level plumbing

    // URLQueryItem's automatic percent-encoding is not reliable for "%" and
    // "+" across Foundation versions, so every interpolated path segment is
    // escaped by hand against `.alphanumerics` — Unicode-wide, but the ids
    // that pass through here are server-generated 8-char hex, so in practice
    // nothing survives unescaped that shouldn't. They land in the path, and
    // one stray "/" would silently hit a different route.
    private nonisolated func percentEncode(_ s: String) -> String {
        s.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? s
    }

    private nonisolated func buildURL(baseURL: String, path: String) throws -> URL {
        // Settings lets the user type a server URL freehand, so nothing about
        // it can be assumed: strip surrounding whitespace (the iOS keyboard
        // adds a trailing space readily) and every trailing slash, so
        // "http://host:5050//" + "/api/courses" doesn't produce a double
        // slash (Fastify would 404 it outright).
        var trimmedBase = baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
        while trimmedBase.hasSuffix("/") { trimmedBase = String(trimmedBase.dropLast()) }
        // URL(string:) happily accepts "host:5050" and other relative forms
        // that then fail opaquely at request time; require the shape the
        // server actually speaks instead.
        guard
            let url = URL(string: trimmedBase + path),
            let scheme = url.scheme?.lowercased(),
            scheme == "http" || scheme == "https",
            let host = url.host, !host.isEmpty
        else {
            throw SocratError.message("Invalid server URL — expected http://host:port")
        }
        return url
    }

    /// Runs a request and hands back the body plus the status. Non-2xx is
    /// NOT an error here — the envelope decoder below needs the body to pull
    /// the server's own message out of it.
    private func perform(_ request: URLRequest, session: URLSession? = nil) async throws -> (Data, Int) {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await (session ?? self.session).data(for: request)
        } catch {
            throw SocratError.message(error.localizedDescription)
        }
        guard let http = response as? HTTPURLResponse else {
            throw SocratError.message("no HTTP response from server")
        }
        return (data, http.statusCode)
    }

    // Names the request, then defers to decodingFailureDescription for the
    // exact key path/expectation that failed. Non-DecodingError failures
    // (e.g. malformed JSON entirely) keep the generic wording unprefixed,
    // since there's no key path to report.
    private nonisolated func decodeErrorMessage(_ error: Error, method: String, path: String) -> String {
        guard error is DecodingError else {
            return "couldn't parse server response: \(error.localizedDescription)"
        }
        return "\(method) \(path) — \(decodingFailureDescription(error))"
    }

    /// Unwraps `{ok:true, data:T}`. An `{ok:false}` body (whatever the
    /// status) becomes `.http` carrying the server's message; a body that
    /// isn't the envelope at all on a non-2xx becomes `.http` with a generic
    /// message; anything else is a decode failure with a key path.
    private nonisolated func unwrap<T: Decodable>(
        _ data: Data, status: Int, method: String, path: String, decoder: JSONDecoder
    ) throws -> T {
        let envelope: Envelope<T>
        do {
            envelope = try decoder.decode(Envelope<T>.self, from: data)
        } catch {
            // A proxy/HTML error page, or an empty body — the status is the
            // only thing worth reporting.
            guard (200...299).contains(status) else {
                throw SocratError.http(status: status, message: "server returned HTTP \(status)")
            }
            throw SocratError.message(decodeErrorMessage(error, method: method, path: path))
        }
        guard envelope.ok else {
            let message = envelope.error.flatMap { $0.isEmpty ? nil : $0 }
                ?? "server returned HTTP \(status)"
            throw SocratError.http(status: status, message: message)
        }
        guard let payload = envelope.data else {
            throw SocratError.message("\(method) \(path) — server answered ok with no data")
        }
        return payload
    }

    private func get<T: Decodable>(baseURL: String, path: String) async throws -> T {
        var request = URLRequest(url: try buildURL(baseURL: baseURL, path: path))
        request.httpMethod = "GET"
        let (data, status) = try await perform(request)
        return try unwrap(data, status: status, method: "GET", path: path, decoder: decoder)
    }

    private func send<B: Encodable, T: Decodable>(
        _ method: String, baseURL: String, path: String, body: B?
    ) async throws -> T {
        var request = URLRequest(url: try buildURL(baseURL: baseURL, path: path))
        request.httpMethod = method
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try encoder.encode(body)
        }
        let (data, status) = try await perform(request)
        return try unwrap(data, status: status, method: method, path: path, decoder: decoder)
    }

    private func post<B: Encodable, T: Decodable>(baseURL: String, path: String, body: B) async throws -> T {
        try await send("POST", baseURL: baseURL, path: path, body: body)
    }

    private func post<T: Decodable>(baseURL: String, path: String) async throws -> T {
        // The routes that take no body still parse `request.body ?? {}`, so
        // an omitted body is fine — and avoids sending "null" as JSON.
        try await send("POST", baseURL: baseURL, path: path, body: Optional<MessageRequest>.none)
    }

    // MARK: - health

    /// GET /health. The one route that isn't enveloped: it answers a bare
    /// `{"ok": true}`. Throws on anything else, so callers can treat a
    /// successful return as "the server is up and speaking socrat".
    func checkHealth(baseURL: String) async throws {
        var request = URLRequest(url: try buildURL(baseURL: baseURL, path: "/health"))
        request.httpMethod = "GET"
        let (data, status) = try await perform(request)
        guard (200...299).contains(status) else {
            throw SocratError.http(status: status, message: "server returned HTTP \(status)")
        }
        let health: HealthResponse
        do {
            health = try decoder.decode(HealthResponse.self, from: data)
        } catch {
            throw SocratError.message("that address answered, but not with socrat's /health")
        }
        guard health.ok else {
            throw SocratError.message("server reported itself unhealthy")
        }
    }

    // MARK: - courses

    func listCourses(baseURL: String) async throws -> [CourseListItem] {
        try await get(baseURL: baseURL, path: "/api/courses")
    }

    /// POST /api/courses — multipart/form-data with a `topic` text part, an
    /// optional `urls` part (a JSON array of strings), an optional
    /// `architectConfig` part (JSON), and zero or more `files` parts.
    /// Foundation has no multipart encoder, so the body is hand-assembled;
    /// everything else (URL building, envelope unwrapping, decode-failure
    /// messaging) reuses the same plumbing as every JSON call. 202 on
    /// success — the course is created `generating` and the job is queued.
    func createCourse(
        baseURL: String,
        topic: String,
        urls: [String] = [],
        files: [UploadFile] = [],
        architectConfig: ArchitectConfig? = nil
    ) async throws -> CreateCourseResponse {
        let path = "/api/courses"
        let url = try buildURL(baseURL: baseURL, path: path)
        let boundary = "SocratBoundary-\(UUID().uuidString)"
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")

        var body = Data()
        func appendString(_ s: String) {
            body.append(Data(s.utf8))
        }
        func appendField(_ name: String, _ value: String) {
            appendString("--\(boundary)\r\n")
            appendString("Content-Disposition: form-data; name=\"\(name)\"\r\n\r\n")
            appendString("\(value)\r\n")
        }

        appendField("topic", topic)
        if !urls.isEmpty {
            let json = try encoder.encode(urls)
            appendField("urls", String(decoding: json, as: UTF8.self))
        }
        if let architectConfig {
            let json = try encoder.encode(architectConfig)
            appendField("architectConfig", String(decoding: json, as: UTF8.self))
        }
        for file in files {
            appendString("--\(boundary)\r\n")
            appendString(
                "Content-Disposition: form-data; name=\"files\"; "
                    + "filename=\"\(sanitizedFilename(file.filename))\"\r\n")
            appendString("Content-Type: \(file.mimeType)\r\n\r\n")
            body.append(file.data)
            appendString("\r\n")
        }
        appendString("--\(boundary)--\r\n")
        request.httpBody = body

        let (data, status) = try await perform(request, session: uploadSession)
        return try unwrap(data, status: status, method: "POST", path: path, decoder: decoder)
    }

    /// A quote or a bare CR/LF in a filename would close the
    /// Content-Disposition value early or inject a header line — the filename
    /// comes from a user-picked document, so it can contain either.
    private nonisolated func sanitizedFilename(_ name: String) -> String {
        let stripped = name.filter { $0 != "\"" && $0 != "\r" && $0 != "\n" }
        return stripped.isEmpty ? "file" : stripped
    }

    func getCourse(baseURL: String, courseId: String) async throws -> CourseDetail {
        try await get(baseURL: baseURL, path: "/api/courses/\(percentEncode(courseId))")
    }

    /// POST /api/courses/:courseId/retry — wipes the course's content and
    /// re-runs the Architect. Omitting `architectConfig` keeps the course's
    /// stored config. 409 when the course isn't failed/rejected/cancelled,
    /// or when a concurrent retry already claimed it.
    @discardableResult
    func retryCourse(
        baseURL: String, courseId: String, architectConfig: ArchitectConfig? = nil
    ) async throws -> CreateCourseResponse {
        try await post(
            baseURL: baseURL,
            path: "/api/courses/\(percentEncode(courseId))/retry",
            body: RetryRequest(architectConfig: architectConfig)
        )
    }

    /// POST /api/courses/:courseId/cancel — cancels the course's active
    /// Architect job; `nodeId` narrows the cancel to that node's decompose
    /// job. 409 when there's no active job.
    @discardableResult
    func cancelCourse(
        baseURL: String, courseId: String, nodeId: String? = nil
    ) async throws -> CreateCourseResponse {
        try await post(
            baseURL: baseURL,
            path: "/api/courses/\(percentEncode(courseId))/cancel",
            body: CancelRequest(nodeId: nodeId)
        )
    }

    /// DELETE /api/courses/:courseId — implies cancel: any queued/running
    /// job is killed and awaited before the files come off disk.
    @discardableResult
    func deleteCourse(baseURL: String, courseId: String) async throws -> CreateCourseResponse {
        try await send(
            "DELETE",
            baseURL: baseURL,
            path: "/api/courses/\(percentEncode(courseId))",
            body: Optional<MessageRequest>.none
        )
    }

    // MARK: - nodes

    func getNode(baseURL: String, courseId: String, nodeId: String) async throws -> NodeDetail {
        try await get(baseURL: baseURL, path: nodePath(courseId, nodeId))
    }

    /// POST .../skip — reveals the solution without solving. Idempotent: a
    /// node already in a terminal state comes back unchanged. 400 for
    /// consolidation nodes (they have nothing to skip).
    @discardableResult
    func skipNode(baseURL: String, courseId: String, nodeId: String) async throws -> PublicNode {
        try await post(baseURL: baseURL, path: nodePath(courseId, nodeId) + "/skip")
    }

    /// POST .../decompose — queues an Architect job that inserts a
    /// prerequisite subgraph under this node. 409 when one is already
    /// pending, 400 for consolidation nodes.
    @discardableResult
    func decomposeNode(
        baseURL: String, courseId: String, nodeId: String, reason: String? = nil
    ) async throws -> JobIdResponse {
        try await post(
            baseURL: baseURL,
            path: nodePath(courseId, nodeId) + "/decompose",
            body: DecomposeRequest(reason: reason)
        )
    }

    /// POST .../revert — moves the chat's active head back to `turnId`,
    /// branching the tree rather than deleting anything. 404 when the turn
    /// isn't in this node's chat.
    @discardableResult
    func revertNode(
        baseURL: String, courseId: String, nodeId: String, turnId: String
    ) async throws -> NodeDetail {
        try await post(
            baseURL: baseURL,
            path: nodePath(courseId, nodeId) + "/revert",
            body: RevertRequest(turnId: turnId)
        )
    }

    /// PUT .../judge-config — per-node model/effort override. The server
    /// normalizes effort to null for models that reject it, so the returned
    /// node is the authority on what actually stuck.
    @discardableResult
    func putJudgeConfig(
        baseURL: String, courseId: String, nodeId: String, config: JudgeConfig
    ) async throws -> PublicNode {
        try await send(
            "PUT",
            baseURL: baseURL,
            path: nodePath(courseId, nodeId) + "/judge-config",
            body: config
        )
    }

    private nonisolated func nodePath(_ courseId: String, _ nodeId: String) -> String {
        "/api/courses/\(percentEncode(courseId))/nodes/\(percentEncode(nodeId))"
    }

    // MARK: - streamed judge turn

    /// POST .../messages, streamed. Pre-flight failures (400 empty content,
    /// 404 unknown node, 409 turn already in flight, 400 consolidation node)
    /// come back as plain JSON and are thrown as `.http` before a single
    /// event is yielded. Past that point the server has committed to
    /// streaming: the body is `text/event-stream` carrying zero or more
    /// `delta` frames (a live prefix of the judge's message — display hint
    /// only) followed by exactly one terminal `done` or `error` frame, on a
    /// 200 either way.
    ///
    /// The stream yields `.delta` / `.done` and throws on an `error` frame.
    /// A stream that ends with no terminal frame (server restart, dropped
    /// socket) throws `.retryable`: nothing was committed, so re-sending the
    /// same message can't duplicate a turn.
    ///
    /// `nonisolated` and non-async: it returns immediately, and the work runs
    /// off the actor so a multi-minute turn never blocks the polling calls.
    nonisolated func sendMessage(
        baseURL: String, courseId: String, nodeId: String, content: String
    ) -> AsyncThrowingStream<JudgeStreamEvent, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    try await self.streamJudgeTurn(
                        baseURL: baseURL, courseId: courseId, nodeId: nodeId,
                        content: content, continuation: continuation
                    )
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            // Cancelling the consuming task (navigating away mid-turn) tears
            // down the socket. The server finishes the turn and commits it
            // regardless — a refetch picks it up.
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    private nonisolated func streamJudgeTurn(
        baseURL: String,
        courseId: String,
        nodeId: String,
        content: String,
        continuation: AsyncThrowingStream<JudgeStreamEvent, Error>.Continuation
    ) async throws {
        let path = nodePath(courseId, nodeId) + "/messages"
        var request = URLRequest(url: try buildURL(baseURL: baseURL, path: path))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        request.httpBody = try JSONEncoder().encode(MessageRequest(content: content))

        let bytes: URLSession.AsyncBytes
        let response: URLResponse
        do {
            (bytes, response) = try await streamSession.bytes(for: request)
        } catch {
            throw SocratError.message(error.localizedDescription)
        }
        guard let http = response as? HTTPURLResponse else {
            throw SocratError.message("no HTTP response from server")
        }
        let contentType = (http.value(forHTTPHeaderField: "Content-Type") ?? "").lowercased()
        let decoder = JSONDecoder()

        // Pre-flight rejection: a normal enveloped JSON reply, not a stream.
        guard contentType.contains("text/event-stream") else {
            var data = Data()
            for try await byte in bytes { data.append(byte) }
            // unwrap() throws on {ok:false}; a well-formed {ok:true} here
            // would mean a non-streaming server, which is a contract break
            // worth surfacing rather than silently accepting.
            let _: JudgeTurnResponse = try unwrap(
                data, status: http.statusCode, method: "POST", path: path, decoder: decoder
            )
            throw SocratError.message("POST \(path) — expected an event stream, got JSON")
        }

        // AsyncBytes.lines is NOT usable here: Foundation's line sequence
        // drops empty lines, and an empty line is exactly what terminates an
        // SSE frame. Split the bytes by hand and feed JudgeStreamParser.
        var parser = JudgeStreamParser()
        var line = [UInt8]()
        let newline = UInt8(ascii: "\n")
        for try await byte in bytes {
            guard byte == newline else {
                line.append(byte)
                continue
            }
            let text = String(decoding: line, as: UTF8.self)
            line.removeAll(keepingCapacity: true)
            switch parser.feed(line: text) {
            case .delta(let chunk)?:
                continuation.yield(.delta(chunk))
            case .done(let payload)?:
                continuation.yield(.done(payload))
                return
            case .error(let message)?:
                // An explicit error frame means the judge call failed and
                // the server committed nothing — safe to retry verbatim.
                throw SocratError.retryable(message)
            case .malformedDone(let detail)?:
                // The turn landed; only this build's view of it is broken.
                // NOT retryable — re-sending would duplicate it.
                throw SocratError.message(
                    "The result arrived but couldn't be decoded: \(detail). "
                        + "Refreshing may show it.")
            case nil:
                continue
            }
        }
        // Fell off the end with no terminal frame. NOT retryable: the server
        // does not abort an in-flight turn when the socket drops — it
        // finishes and commits regardless — so blind resending can duplicate
        // the turn. Callers should refetch and let the user decide.
        throw SocratError.message(
            "The connection dropped mid-turn — the answer may still have landed. Refreshing…")
    }
}

/// Incremental parser for the judge turn's `text/event-stream` body, split
/// out of APIClient so tests can drive it with arbitrary chunk boundaries.
///
/// SSE shape (apps/server/src/sse.ts + routes/nodes.ts): frames are one or
/// more `data: <json>` lines terminated by a blank line; lines starting with
/// `:` are comments/heartbeats. Each frame's JSON is one of
/// `{type:"delta",text}`, `{type:"done",data}`, `{type:"error",error}`.
/// A frame whose JSON doesn't parse is skipped rather than fatal — the same
/// thing the web client does, since the terminal frame is what matters. The
/// one exception is a `done` frame whose payload fails to decode: that IS
/// the terminal frame, so it surfaces as `.malformedDone` rather than
/// leaving the caller to time out waiting for a frame that already went by.
struct JudgeStreamParser {
    enum Frame: Hashable {
        case delta(String)
        case done(JudgeTurnResponse)
        case error(String)
        /// A terminal `done` frame whose payload didn't decode. Distinct from
        /// a skipped frame: the turn IS committed server-side, and silently
        /// waiting past it would misreport the stream as a dropped socket.
        case malformedDone(String)
    }

    /// Wire shape of one frame. All variants share a decoder so a single pass
    /// covers them. `data` is decoded by hand rather than synthesized so a
    /// `done` payload that fails to decode leaves its key path in
    /// `dataError` instead of vanishing into a nil Optional.
    private struct RawFrame: Decodable {
        let type: String
        let text: String?
        let data: JudgeTurnResponse?
        /// Why `data` failed to decode; nil when it decoded or was absent.
        let dataError: String?
        let error: String?

        private enum CodingKeys: String, CodingKey { case type, text, data, error }

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            type = try container.decode(String.self, forKey: .type)
            text = try container.decodeIfPresent(String.self, forKey: .text)
            error = try container.decodeIfPresent(String.self, forKey: .error)
            var decoded: JudgeTurnResponse?
            var failure: String?
            do {
                decoded = try container.decodeIfPresent(JudgeTurnResponse.self, forKey: .data)
            } catch {
                failure = decodingFailureDescription(error)
            }
            data = decoded
            dataError = failure
        }
    }

    private var dataLines: [String] = []
    private var pending = ""
    private let decoder = JSONDecoder()

    init() {}

    /// Feeds one complete line (without its trailing newline). At most one
    /// frame can complete per line — the blank line that closes a frame.
    mutating func feed(line rawLine: String) -> Frame? {
        // Tolerate CRLF: the server writes bare \n, but a proxy might not.
        let line = rawLine.hasSuffix("\r") ? String(rawLine.dropLast()) : rawLine

        if line.isEmpty {
            let payload = dataLines.joined()
            dataLines.removeAll(keepingCapacity: true)
            guard !payload.isEmpty else { return nil }
            return parse(payload)
        }
        // ": connected", ": ping" — heartbeats, never data.
        if line.hasPrefix(":") { return nil }
        guard line.hasPrefix("data:") else {
            // event:/id:/retry: and anything unrecognized — SSE says ignore.
            return nil
        }
        var value = line.dropFirst(5)
        while value.first == " " { value = value.dropFirst() }
        dataLines.append(String(value))
        return nil
    }

    /// Feeds an arbitrary chunk of the body, buffering a trailing partial
    /// line until the rest of it arrives. Returns every frame the chunk
    /// completed, in order.
    mutating func feed(chunk: String) -> [Frame] {
        pending += chunk
        // In Swift, "\r\n" is a SINGLE grapheme cluster, so
        // firstIndex(of: "\n") never matches inside a CRLF — normalize on the
        // whole buffer (a CRLF split across chunks re-fuses on concatenation,
        // so this also heals chunk-boundary splits).
        if pending.contains("\r\n") {
            pending = pending.replacingOccurrences(of: "\r\n", with: "\n")
        }
        var frames: [Frame] = []
        while let index = pending.firstIndex(of: "\n") {
            let line = String(pending[pending.startIndex..<index])
            pending = String(pending[pending.index(after: index)...])
            if let frame = feed(line: line) { frames.append(frame) }
        }
        return frames
    }

    private func parse(_ payload: String) -> Frame? {
        guard let raw = try? decoder.decode(RawFrame.self, from: Data(payload.utf8)) else {
            return nil // malformed frame — skip, wait for the terminal one
        }
        switch raw.type {
        case "delta":
            guard let text = raw.text else { return nil }
            return .delta(text)
        case "done":
            if let data = raw.data { return .done(data) }
            return .malformedDone(raw.dataError ?? "the done frame carried no data")
        case "error":
            return .error(raw.error ?? "the judge turn failed")
        default:
            return nil
        }
    }
}
