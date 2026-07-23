import SwiftUI

// MARK: - native SwiftUI markdown renderer
//
// Renders `parseMarkdownBlocks` (MarkdownParser.swift) directly as SwiftUI
// views. Adapted from kraken's MarkdownText.swift, whose header carries the
// hard-won rule this app inherits: never put a WKWebView behind an inline
// markdown body. Kraken's chat transcript did exactly that (one web view per
// body, inflated to content height), defeated WebKit's viewport tiling, and
// got jetsam-killed. Socrat's chat bubbles, problem statements and solution
// scripts all render through this view; the only WKWebView in the app is
// DiagramViewer's, one at a time, full screen.
//
// Styling uses STheme tokens (Theme.swift) and the .voice/.data font
// helpers — h1 accent, h2 hairline-underlined, monospace code on a ground
// background.

/// Both call shapes work: `MarkdownText(turn.content)` and the memberwise
/// `MarkdownText(markdown: turn.content, blockSpacing: 4)`. The unlabeled
/// convenience lives in an extension on purpose — declaring an init in the
/// struct body would suppress the memberwise one.
struct MarkdownText: View {
    let markdown: String

    /// Vertical rhythm between top-level blocks. Chat bubbles run tighter
    /// than a full problem statement, so callers can dial it.
    var blockSpacing: CGFloat = 8

    var body: some View {
        VStack(alignment: .leading, spacing: blockSpacing) {
            ForEach(Array(parseMarkdownBlocks(markdown).enumerated()), id: \.offset) { _, block in
                blockView(block)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func blockView(_ block: MarkdownBlock) -> some View {
        switch block {
        case .heading(let level, let text):
            headingView(level: level, text: text)
        case .paragraph(let text):
            Text(styledInline(text))
                .font(.voice(13))
                .foregroundStyle(STheme.text)
                .textSelection(.enabled)
        case .list(let ordered, let items):
            listView(ordered: ordered, items: items)
        case .codeFence(let code):
            codeView(code)
        case .blockquote(let text):
            blockquoteView(text)
        case .table(let header, let alignments, let rows):
            tableView(header: header, alignments: alignments, rows: rows)
        }
    }

    /// h1 → accent/semibold; h2 → hairline underline via a bottom overlay;
    /// h3/h4 step down in size only.
    @ViewBuilder
    private func headingView(level: Int, text: String) -> some View {
        switch level {
        case 1:
            Text(styledInline(text))
                .font(.voice(17, weight: .semibold))
                .foregroundStyle(STheme.accent)
                .textSelection(.enabled)
        case 2:
            Text(styledInline(text))
                .font(.voice(15, weight: .semibold))
                .foregroundStyle(STheme.text)
                .padding(.bottom, 3)
                .overlay(alignment: .bottom) {
                    Rectangle().fill(STheme.hairline).frame(height: 1)
                }
                .textSelection(.enabled)
        case 3:
            Text(styledInline(text))
                .font(.voice(14, weight: .semibold))
                .foregroundStyle(STheme.text)
                .textSelection(.enabled)
        default:
            Text(styledInline(text))
                .font(.voice(13, weight: .semibold))
                .foregroundStyle(STheme.text)
                .textSelection(.enabled)
        }
    }

    /// Leading "•"/"N." marker column, indenting without SwiftUI's system
    /// List chrome.
    private func listView(ordered: Bool, items: [String]) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            ForEach(Array(items.enumerated()), id: \.offset) { idx, item in
                HStack(alignment: .top, spacing: 6) {
                    Text(ordered ? "\(idx + 1)." : "•")
                        .font(.voice(13))
                        .foregroundStyle(STheme.text2)
                        .frame(minWidth: 18, alignment: .trailing)
                    Text(styledInline(item))
                        .font(.voice(13))
                        .foregroundStyle(STheme.text)
                        .textSelection(.enabled)
                }
            }
        }
    }

    /// Raw text, not inline-styled — a code fence's contents are literal.
    /// Horizontal scroll instead of wrapping.
    private func codeView(_ code: String) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            Text(code)
                .font(.data(12))
                .foregroundStyle(STheme.text)
                .textSelection(.enabled)
                .padding(10)
        }
        .background(STheme.ground)
        .overlay(Rectangle().stroke(STheme.hairline, lineWidth: 1))
    }

    /// 2pt leading bar, dimmed text2 body.
    private func blockquoteView(_ text: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Rectangle()
                .fill(STheme.hairline2)
                .frame(width: 2)
            Text(styledInline(text))
                .font(.voice(13))
                .foregroundStyle(STheme.text2)
                .textSelection(.enabled)
        }
    }

    /// Bordered-cell GFM table via Grid, header row on a raised background.
    /// Wrapped in a horizontal ScrollView so a wide table scrolls instead of
    /// squeezing the phone layout.
    private func tableView(header: [String], alignments: [String], rows: [[String]]) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            Grid(horizontalSpacing: 0, verticalSpacing: 0) {
                GridRow {
                    ForEach(Array(header.enumerated()), id: \.offset) { i, cell in
                        Text(styledInline(cell))
                            .font(.voice(12, weight: .semibold))
                            .foregroundStyle(STheme.text)
                            .textSelection(.enabled)
                            .padding(6)
                            .frame(maxWidth: .infinity, alignment: columnAlignment(i, in: alignments))
                            .background(STheme.raised)
                            .overlay(Rectangle().stroke(STheme.hairline, lineWidth: 0.5))
                    }
                }
                // Ragged rows pad with an empty cell (fewer than the header)
                // or truncate (more) against the header's column count.
                ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                    GridRow {
                        ForEach(0..<header.count, id: \.self) { i in
                            Text(styledInline(i < row.count ? row[i] : ""))
                                .font(.voice(12))
                                .foregroundStyle(STheme.text)
                                .textSelection(.enabled)
                                .padding(6)
                                .frame(maxWidth: .infinity, alignment: columnAlignment(i, in: alignments))
                                .overlay(Rectangle().stroke(STheme.hairline, lineWidth: 0.5))
                        }
                    }
                }
            }
        }
    }

    private func columnAlignment(_ i: Int, in alignments: [String]) -> Alignment {
        switch i < alignments.count ? alignments[i] : "left" {
        case "center": return .center
        case "right": return .trailing
        default: return .leading
        }
    }

    /// `inlineAttributed` plus the one bit of styling it can't apply itself
    /// (font/color live in SwiftUI, not Foundation): code-intent runs get the
    /// mono data font and the "revealed" tint.
    private func styledInline(_ s: String) -> AttributedString {
        var attr = inlineAttributed(s)
        for run in attr.runs where run.inlinePresentationIntent == .code {
            attr[run.range].font = .data(12)
            attr[run.range].foregroundColor = STheme.revealed
        }
        return attr
    }
}

extension MarkdownText {
    init(_ markdown: String, blockSpacing: CGFloat = 8) {
        self.init(markdown: markdown, blockSpacing: blockSpacing)
    }
}
