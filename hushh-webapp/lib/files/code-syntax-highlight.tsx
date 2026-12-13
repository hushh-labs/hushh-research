// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

"use client";

import type { ReactNode } from "react";

type TokenKind = "plain" | "comment" | "string" | "keyword" | "number" | "property";

const KEYWORDS = new Set([
  "as", "async", "await", "break", "case", "catch", "class", "const", "continue",
  "def", "default", "delete", "do", "elif", "else", "enum", "export", "extends",
  "false", "finally", "fn", "for", "from", "fun", "func", "function", "if",
  "impl", "import", "in", "interface", "is", "let", "match", "new", "nil",
  "none", "None", "null", "package", "private", "pub", "public", "raise",
  "return", "select", "SELECT", "FROM", "WHERE", "JOIN", "ORDER", "GROUP",
  "INSERT", "UPDATE", "DELETE", "CREATE", "TABLE", "static", "struct", "super",
  "switch", "this", "throw", "true", "True", "False", "try", "type", "typeof",
  "val", "var", "void", "while", "with", "yield",
]);

const TOKEN_CLASSES: Record<TokenKind, string> = {
  plain: "",
  comment: "text-muted-foreground/80 italic",
  string: "text-emerald-600 dark:text-emerald-400",
  keyword: "text-violet-600 dark:text-violet-400 font-medium",
  number: "text-amber-600 dark:text-amber-400",
  property: "text-sky-600 dark:text-sky-400",
};

const LINE_TOKEN_REGEX =
  /(\/\/.*$|#.*$|--\s.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b(?=\s*:)|\b[A-Za-z_][A-Za-z0-9_]*\b)/gm;

function classifyToken(token: string, nextChar: string): TokenKind {
  if (token.startsWith("//") || token.startsWith("#") || token.startsWith("-- ")) {
    return "comment";
  }
  if (
    (token.startsWith('"') && token.endsWith('"')) ||
    (token.startsWith("'") && token.endsWith("'")) ||
    (token.startsWith("`") && token.endsWith("`"))
  ) {
    return nextChar === ":" ? "property" : "string";
  }
  if (/^\d/.test(token)) return "number";
  if (KEYWORDS.has(token)) return "keyword";
  if (nextChar === ":") return "property";
  return "plain";
}

/** Zero-dependency React syntax highlighter (safe React spans, zero XSS). */
export function highlightCodeLine(line: string, lineKey: string): ReactNode[] {
  if (!line) return [" "];
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  LINE_TOKEN_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  let tokenIdx = 0;
  while ((match = LINE_TOKEN_REGEX.exec(line)) !== null) {
    const start = match.index;
    const text = match[0];
    if (start > lastIndex) {
      nodes.push(line.slice(lastIndex, start));
    }
    const nextChar = line.slice(start + text.length).trimStart()[0] ?? "";
    const kind = classifyToken(text, nextChar);
    if (kind === "plain") {
      nodes.push(text);
    } else {
      nodes.push(
        <span key={`${lineKey}:${tokenIdx}`} className={TOKEN_CLASSES[kind]}>
          {text}
        </span>,
      );
    }
    tokenIdx += 1;
    lastIndex = start + text.length;
  }
  if (lastIndex < line.length) {
    nodes.push(line.slice(lastIndex));
  }
  return nodes;
}
