"use client";

import { Fragment, type ReactNode } from "react";

/**
 * Minimal hand-rolled markdown: paragraphs, #/##/### headings, - lists,
 * ``` code fences, and inline **bold** / *italic* / `code`. With
 * `counterArrows`, bare "→" glyphs render in the counter color (used by
 * the consolidation "your words → real names" mapping lines).
 */

const INLINE = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*|→)/g;

export function renderInline(text: string, counterArrows?: boolean): ReactNode {
  const parts = text.split(INLINE);
  return parts.map((part, i) => {
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return <strong key={i}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      return <code key={i}>{part.slice(1, -1)}</code>;
    }
    if (part.startsWith("*") && part.endsWith("*") && part.length > 2) {
      return <em key={i}>{part.slice(1, -1)}</em>;
    }
    if (part === "→" && counterArrows) {
      return (
        <span key={i} className="arrow">
          →
        </span>
      );
    }
    return <Fragment key={i}>{part}</Fragment>;
  });
}

type Block =
  | { kind: "p"; lines: string[] }
  | { kind: "h"; level: number; text: string }
  | { kind: "ul"; items: string[] }
  | { kind: "code"; text: string };

function parseBlocks(text: string): Block[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (line.trim() === "") {
      i++;
      continue;
    }
    if (line.trimStart().startsWith("```")) {
      const buf: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? "").trimStart().startsWith("```")) {
        buf.push(lines[i] ?? "");
        i++;
      }
      i++; // closing fence
      blocks.push({ kind: "code", text: buf.join("\n") });
      continue;
    }
    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({ kind: "h", level: heading[1]!.length, text: heading[2] ?? "" });
      i++;
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(/^\s*[-*]\s+/, ""));
        i++;
      }
      blocks.push({ kind: "ul", items });
      continue;
    }
    const buf: string[] = [];
    while (
      i < lines.length &&
      (lines[i] ?? "").trim() !== "" &&
      !/^\s*[-*]\s+/.test(lines[i] ?? "") &&
      !/^#{1,3}\s+/.test(lines[i] ?? "") &&
      !(lines[i] ?? "").trimStart().startsWith("```")
    ) {
      buf.push(lines[i] ?? "");
      i++;
    }
    blocks.push({ kind: "p", lines: buf });
  }
  return blocks;
}

export function Markdown({
  text,
  counterArrows,
  className,
}: {
  text: string;
  counterArrows?: boolean;
  className?: string;
}) {
  const blocks = parseBlocks(text);
  return (
    <div className={className ? `prose ${className}` : "prose"}>
      {blocks.map((b, i) => {
        switch (b.kind) {
          case "h": {
            const Tag = (`h${b.level}` as "h1" | "h2" | "h3");
            return <Tag key={i}>{renderInline(b.text, counterArrows)}</Tag>;
          }
          case "ul":
            return (
              <ul key={i}>
                {b.items.map((item, j) => (
                  <li key={j}>{renderInline(item, counterArrows)}</li>
                ))}
              </ul>
            );
          case "code":
            return (
              <pre key={i}>
                <code>{b.text}</code>
              </pre>
            );
          default:
            // single newlines are hard breaks (chat-style), not soft wraps
            return (
              <p key={i}>
                {b.lines.map((line, j) => (
                  <Fragment key={j}>
                    {j > 0 && <br />}
                    {renderInline(line, counterArrows)}
                  </Fragment>
                ))}
              </p>
            );
        }
      })}
    </div>
  );
}
