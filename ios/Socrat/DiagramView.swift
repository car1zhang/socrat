import Foundation
import SwiftUI
import UIKit
import WebKit

// MARK: - diagrams
//
// Architect-authored diagrams arrive as raw SVG markup (often SMIL/CSS
// animated). Two pieces live here:
//
//   • DiagramCard   — the compact, cheap, inline representation used in
//                     chat/problem context. Deliberately NOT a rasterized
//                     preview: rendering SVG inline means a web view per
//                     card, which is exactly the pattern that got the kraken
//                     app jetsam-killed (see MarkdownText.swift's header).
//   • DiagramViewer — a full-screen sheet wrapping ONE WKWebView, presented
//                     on tap. One at a time, torn down on dismiss.
//
// Everything the web view loads is a locally-built HTML string with
// JavaScript disabled, built around SVG that has been through
// `sanitizeSvg` first — a port of apps/web/lib/sanitizeSvg.ts.

// MARK: - SVG sanitizer (port of apps/web/lib/sanitizeSvg.ts)

private let bannedSVGElements: Set<String> = [
    "script", "foreignobject", "iframe", "object", "embed", "audio", "video",
]

private let svgURLAttributes: Set<String> = ["href", "xlink:href", "src"]

/// True when any url(...) in the value points outside the document.
private func hasExternalURL(_ value: String) -> Bool {
    let pattern = #"url\s*\(\s*['"]?\s*([^'")\s]*)"#
    guard let re = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) else {
        return false
    }
    let ns = value as NSString
    let matches = re.matches(in: value, range: NSRange(location: 0, length: ns.length))
    for m in matches {
        let r = m.range(at: 1)
        let captured = r.location == NSNotFound ? "" : ns.substring(with: r)
        if !captured.hasPrefix("#") { return true }
    }
    return false
}

/// Minimal element tree — enough to strip and re-serialize. Deliberately
/// not a general XML DOM.
private final class SVGElement {
    let name: String
    var attributes: [String: String]
    var children: [SVGContent] = []

    init(name: String, attributes: [String: String]) {
        self.name = name
        self.attributes = attributes
    }

    /// Concatenated direct text (used for the <style> external-fetch check).
    var text: String {
        children.reduce(into: "") { acc, child in
            if case .text(let t) = child { acc += t }
        }
    }
}

private enum SVGContent {
    case element(SVGElement)
    case text(String)
}

/// Builds an `SVGElement` tree with XMLParser. Namespace processing stays
/// off so qualified names ("xlink:href") arrive verbatim, matching the
/// attribute names the TS sanitizer matches on. External entity resolution
/// stays off too — that's the XXE guard the browser's DOMParser gives for
/// free in image/svg+xml mode.
private final class SVGTreeBuilder: NSObject, XMLParserDelegate {
    private(set) var root: SVGElement?
    private var stack: [SVGElement] = []
    private(set) var failed = false

    func parse(_ svg: String) -> SVGElement? {
        guard let data = svg.data(using: .utf8) else { return nil }
        let parser = XMLParser(data: data)
        parser.shouldProcessNamespaces = false
        parser.shouldReportNamespacePrefixes = false
        parser.shouldResolveExternalEntities = false
        parser.delegate = self
        guard parser.parse(), !failed else { return nil }
        return root
    }

    func parser(
        _ parser: XMLParser,
        didStartElement elementName: String,
        namespaceURI: String?,
        qualifiedName qName: String?,
        attributes attributeDict: [String: String]
    ) {
        let el = SVGElement(name: qName ?? elementName, attributes: attributeDict)
        if let parent = stack.last {
            parent.children.append(.element(el))
        } else if root == nil {
            root = el
        }
        stack.append(el)
    }

    func parser(
        _ parser: XMLParser,
        didEndElement elementName: String,
        namespaceURI: String?,
        qualifiedName qName: String?
    ) {
        if !stack.isEmpty { stack.removeLast() }
    }

    func parser(_ parser: XMLParser, foundCharacters string: String) {
        stack.last?.children.append(.text(string))
    }

    func parser(_ parser: XMLParser, foundCDATA CDATABlock: Data) {
        guard let s = String(data: CDATABlock, encoding: .utf8) else { return }
        stack.last?.children.append(.text(s))
    }

    func parser(_ parser: XMLParser, parseErrorOccurred parseError: Error) {
        failed = true
    }
}

/// Applies the TS sanitizer's rules to one element and its subtree:
/// children first (dropping banned elements and external-fetching <style>),
/// then the element's own attributes.
private func sanitizeElement(_ el: SVGElement) {
    var kept: [SVGContent] = []
    for child in el.children {
        guard case .element(let childEl) = child else {
            kept.append(child)
            continue
        }
        let tag = childEl.name.lowercased()
        if bannedSVGElements.contains(tag) { continue }
        // <style> may keep CSS animation, but never external fetches
        if tag == "style" {
            let css = childEl.text
            if hasExternalURL(css) || css.range(of: "@import", options: .caseInsensitive) != nil {
                continue
            }
        }
        sanitizeElement(childEl)
        kept.append(child)
    }
    el.children = kept

    for (name, rawValue) in el.attributes {
        let lower = name.lowercased()
        let value = rawValue.trimmingCharacters(in: .whitespacesAndNewlines)
        if lower.hasPrefix("on") {
            el.attributes.removeValue(forKey: name)
        } else if svgURLAttributes.contains(lower), !value.hasPrefix("#") {
            // external or javascript: reference — drop it
            el.attributes.removeValue(forKey: name)
        } else if value.lowercased().contains("javascript:") {
            el.attributes.removeValue(forKey: name)
        } else if hasExternalURL(value) {
            // fill/filter/mask/style/etc. pointing at an external resource
            el.attributes.removeValue(forKey: name)
        }
    }
}

private func escapeXMLText(_ s: String) -> String {
    var out = ""
    out.reserveCapacity(s.count)
    for c in s {
        switch c {
        case "&": out += "&amp;"
        case "<": out += "&lt;"
        case ">": out += "&gt;"
        default: out.append(c)
        }
    }
    return out
}

private func escapeXMLAttribute(_ s: String) -> String {
    escapeXMLText(s).replacingOccurrences(of: "\"", with: "&quot;")
}

private func serializeSVG(_ el: SVGElement) -> String {
    // Attributes come out of XMLParser in a dictionary, so their source
    // order is already lost; sorting by name makes the output deterministic
    // (which the parity/unit tests rely on) and is irrelevant to rendering.
    let attrs = el.attributes
        .sorted { $0.key < $1.key }
        .map { " \($0.key)=\"\(escapeXMLAttribute($0.value))\"" }
        .joined()
    // The sanitized markup is embedded in an HTML document, where <style>
    // is a raw-text element: entity-escaping its contents would corrupt CSS
    // ("&" in nesting selectors, ">" in child combinators). Emit it raw
    // minus any "<", which is the only character that could close the
    // element early — and which valid CSS never contains outside a string.
    let isRawText = el.name.lowercased() == "style"
    var inner = ""
    for child in el.children {
        switch child {
        case .element(let childEl):
            inner += serializeSVG(childEl)
        case .text(let t):
            inner += isRawText ? t.replacingOccurrences(of: "<", with: "") : escapeXMLText(t)
        }
    }
    if inner.isEmpty { return "<\(el.name)\(attrs)/>" }
    return "<\(el.name)\(attrs)>\(inner)</\(el.name)>"
}

/// Sanitizes model-generated inline SVG: strips scripting vectors while
/// keeping SMIL/CSS animation. Removes `<script>`-like elements, `on*` event
/// attributes, and any href/src that isn't a same-document fragment
/// reference. Returns "" for unparseable or non-SVG input.
///
/// Differences from the browser implementation, all incidental to using
/// XMLParser instead of DOMParser: comments, processing instructions and
/// DOCTYPE declarations are dropped rather than preserved (a hardening bonus
/// — a DOCTYPE is the entity-expansion vector), and attribute order is not
/// preserved. Element and attribute *sets* match exactly.
func sanitizeSvg(_ svg: String) -> String {
    guard let root = SVGTreeBuilder().parse(svg) else { return "" }
    guard root.name.lowercased() == "svg" else { return "" }
    sanitizeElement(root)
    return serializeSVG(root)
}

// MARK: - render guard

/// Cap on the raw SVG source handed to the web view. `loadHTMLString`
/// transiently holds several multiples of the input in memory (the built
/// document + WebKit's own parse), and a sanitize pass allocates a full
/// element tree on top of that — so an oversized diagram can push the app
/// over its memory limit on its own. Kraken's artifact viewer uses the same
/// 1MB bound; unlike a log file a diagram can't be usefully truncated, so
/// this one refuses to render instead.
let diagramByteCap = 1_000_000

/// What DiagramViewer resolved the SVG to.
private enum DiagramRender: Equatable {
    case loading
    case ready(String)   // sanitized markup
    case tooLarge(Int)   // byte count of the source
    case unrenderable    // failed to parse, or wasn't an <svg> at all
}

/// Size guard + sanitize, off the main actor (a megabyte of SVG is a
/// non-trivial parse and this runs while a sheet is animating in).
private func prepareDiagram(_ svg: String) -> DiagramRender {
    let bytes = svg.utf8.count
    if bytes > diagramByteCap { return .tooLarge(bytes) }
    let clean = sanitizeSvg(svg)
    return clean.isEmpty ? .unrenderable : .ready(clean)
}

// MARK: - HTML shell

/// Wraps sanitized SVG in a minimal light/dark document that scales the
/// figure to fit the phone's width and lets the user pinch to zoom in.
private func diagramHTML(svg: String) -> String {
    """
    <!doctype html>
    <html>
    <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=6, user-scalable=yes">
    <style>
      /* STheme.ground / STheme.text, both halves — the shell is the only
         place the palette isn't reachable through STheme. */
      :root {
        color-scheme: light dark;
        --ground: #FCFCFD;
        --text: #1B1C1F;
      }
      @media (prefers-color-scheme: dark) {
        :root {
          --ground: #0F1011;
          --text: #E8E9EB;
        }
      }
      * { box-sizing: border-box; -webkit-text-size-adjust: 100%; }
      html, body { margin: 0; height: 100%; background: var(--ground); color: var(--text); }
      body {
        display: flex; align-items: center; justify-content: center;
        padding: 12px;
        font: 15px/1.55 -apple-system, "Avenir Next", "Helvetica Neue", sans-serif;
      }
      svg { max-width: 100%; height: auto; display: block; }
    </style>
    </head>
    <body>
    \(svg)
    </body>
    </html>
    """
}

// MARK: - WKWebView wrapper

/// The app's only WKWebView. Loads a locally-built HTML string with content
/// JavaScript disabled — the sanitizer already removed scripting vectors;
/// this is the belt to its braces.
private struct DiagramWebView: UIViewRepresentable {
    let html: String

    final class Coordinator {
        var lastLoaded: String?
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.defaultWebpagePreferences.allowsContentJavaScript = false
        let webView = WKWebView(frame: .zero, configuration: config)
        webView.isOpaque = false
        webView.backgroundColor = UIColor(STheme.ground)
        webView.scrollView.backgroundColor = UIColor(STheme.ground)
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        // SwiftUI calls updateUIView on unrelated state changes too; only
        // (re)load when the content actually changed, else every ambient
        // re-render would re-inject the HTML and restart the SVG animation.
        guard context.coordinator.lastLoaded != html else { return }
        context.coordinator.lastLoaded = html
        webView.loadHTMLString(html, baseURL: nil)
    }
}

// MARK: - inline card

/// Compact inline representation of a diagram: caption (or "diagram") plus a
/// glyph on a surface-tinted card. Tapping presents `DiagramViewer`.
///
/// No inline SVG rasterization on purpose — see this file's header.
struct DiagramCard: View {
    let svg: String
    let caption: String?

    @State private var presented = false

    init(svg: String, caption: String? = nil) {
        self.svg = svg
        self.caption = caption
    }

    private var title: String {
        let trimmed = caption?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? "diagram" : trimmed
    }

    var body: some View {
        Button {
            presented = true
        } label: {
            HStack(alignment: .center, spacing: 10) {
                Image(systemName: "rectangle.3.group")
                    .font(.system(size: 16))
                    .foregroundStyle(STheme.accent)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.voice(13))
                        .foregroundStyle(STheme.text)
                        .multilineTextAlignment(.leading)
                        .lineLimit(2)
                    Text("tap to view")
                        .font(.data(10))
                        .foregroundStyle(STheme.text2)
                }
                Spacer(minLength: 0)
                Image(systemName: "arrow.up.left.and.arrow.down.right")
                    .font(.system(size: 11))
                    .foregroundStyle(STheme.text2)
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(STheme.surface)
            .overlay(Rectangle().stroke(STheme.hairline, lineWidth: 1))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Diagram: \(title)")
        .accessibilityHint("Opens the diagram full screen")
        .sheet(isPresented: $presented) {
            DiagramViewer(svg: svg, caption: caption)
        }
    }
}

// MARK: - full-screen viewer

/// Full-screen sheet around a single WKWebView showing the sanitized SVG.
struct DiagramViewer: View {
    let svg: String
    let caption: String?

    @Environment(\.dismiss) private var dismiss
    @State private var render: DiagramRender = .loading

    init(svg: String, caption: String? = nil) {
        self.svg = svg
        self.caption = caption
    }

    private var title: String {
        let trimmed = caption?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? "diagram" : trimmed
    }

    var body: some View {
        NavigationStack {
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(STheme.ground)
                .navigationTitle(title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button {
                            dismiss()
                        } label: {
                            Image(systemName: "xmark")
                        }
                        .tint(STheme.accent)
                        .accessibilityLabel("Close")
                    }
                }
        }
        .task {
            // Recomputed only when the sheet is (re)presented; the sanitize
            // pass never runs on the main actor.
            guard case .loading = render else { return }
            let source = svg
            render = await Task.detached(priority: .userInitiated) {
                prepareDiagram(source)
            }.value
        }
    }

    @ViewBuilder
    private var content: some View {
        switch render {
        case .loading:
            ProgressView().tint(STheme.accent)
        case .ready(let clean):
            DiagramWebView(html: diagramHTML(svg: clean))
        case .tooLarge(let bytes):
            fallback(
                symbol: "exclamationmark.triangle",
                message: String(
                    format: "diagram too large to render (%.1f MB)",
                    Double(bytes) / 1_000_000
                )
            )
        case .unrenderable:
            fallback(symbol: "questionmark.square.dashed", message: "diagram could not be rendered")
        }
    }

    private func fallback(symbol: String, message: String) -> some View {
        VStack(spacing: 12) {
            Image(systemName: symbol)
                .font(.system(size: 28))
                .foregroundStyle(STheme.text2)
            Text(message)
                .font(.voice(13))
                .foregroundStyle(STheme.text2)
                .multilineTextAlignment(.center)
        }
        .padding(24)
    }
}
