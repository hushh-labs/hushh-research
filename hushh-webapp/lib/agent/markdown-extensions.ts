/**
 * Pure remark plugins and safe preprocessors for AgentMarkdown:
 * 1. Callouts / admonitions (`> [!NOTE]`, `> [!TIP]`, `> [!IMPORTANT]`, `> [!WARNING]`, `> [!CAUTION]`)
 * 2. Currency-safe inline (`$...$`) and display (`$$...$$`) math AST parsing
 * 3. Soft line breaks (single `\n` in paragraphs/list items, and a literal `<br>`, -> `<br />`)
 * 4. Safe collapsible section splitter (`:::details Title ... :::` and allowlisted `<details><summary>...</summary>...</details>`)
 */

type MdastNode = {
  type: string;
  value?: string;
  children?: MdastNode[];
  data?: {
    hName?: string;
    hProperties?: Record<string, string | number | boolean | string[]>;
  };
};

export type CalloutKind = "note" | "tip" | "important" | "warning" | "caution";

const CALLOUT_PREFIX_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]*\n|[ \t]+|$)/i;

/**
 * Remark plugin: converts GitHub-style `> [!NOTE]` / `[!TIP]` / `[!IMPORTANT]` /
 * `[!WARNING]` / `[!CAUTION]` blockquotes into typed callout metadata without
 * allowing arbitrary raw HTML.
 */
export function remarkCalloutAdmonitions() {
  return (tree: MdastNode) => {
    visitCallouts(tree);
  };
}

function visitCallouts(node: MdastNode): void {
  if (!node.children) return;
  for (const child of node.children) {
    if (child.type === "blockquote" && child.children && child.children.length > 0) {
      const first = child.children[0]!;
      if (first.type === "paragraph" && first.children && first.children.length > 0) {
        const firstInline = first.children[0]!;
        if (firstInline.type === "text" && typeof firstInline.value === "string") {
          const match = CALLOUT_PREFIX_RE.exec(firstInline.value);
          if (match) {
            const kind = match[1]!.toLowerCase() as CalloutKind;
            child.data = {
              ...child.data,
              hProperties: {
                ...(child.data?.hProperties ?? {}),
                dataCallout: kind,
              },
            };
            const remainder = firstInline.value.slice(match[0]!.length);
            if (remainder) {
              firstInline.value = remainder;
            } else {
              first.children.shift();
              // Drop a leading hard break right after `[!NOTE]\n`.
              if (first.children[0]?.type === "break") {
                first.children.shift();
              }
              if (first.children.length === 0) {
                child.children.shift();
              }
            }
          }
        }
      }
    }
    visitCallouts(child);
  }
}

/* ── Currency-safe Math parsing ───────────────────────────────────────── */

const SKIP_MATH_PARENTS = new Set([
  "code",
  "inlineCode",
  "link",
  "linkReference",
  "html",
  "definition",
  "agentMath",
]);

const PLAIN_CURRENCY_RE = /^\d[\d,]*(?:\.\d+)?$/;
const PROSE_WORD_RUN_RE = /\b(?:and|or|the|is|are|for|to|from|with|per|round|trip|one-stop|through|of|as|at|on|in|by)\b/i;
const MATH_SIGNAL_RE = /[\\^_=+\-*/<>(){}[\]|]|(?:[A-Za-z](?:[0-9]|[_^]))|(?:^[A-Za-z]$)/;

/**
 * Determine whether text between single `$...$` delimiters is genuinely math
 * and NOT prose between two currency amounts (e.g. `$842.60 ... $796.10`).
 */
export function isSafeInlineMathExpression(candidate: string): boolean {
  if (!candidate) return false;
  // Leading or trailing whitespace violates Pandoc/GFM inline math rules.
  if (/^\s|\s$/.test(candidate)) return false;
  // Never span across line breaks in inline math.
  if (candidate.includes("\n")) return false;
  // Pure currency number like `$842.60$` or `$1,000$` is not math.
  if (PLAIN_CURRENCY_RE.test(candidate)) return false;
  // Prose spanning between two prices (`842.60 round trip, and United is `) is not math.
  if (PROSE_WORD_RUN_RE.test(candidate) && !candidate.includes("\\text") && !candidate.includes("\\mathrm")) {
    return false;
  }
  // Starts with a plain decimal currency figure followed by a space (e.g. `842.60 vs `).
  if (/^\d[\d,]*(?:\.\d+)?\s+[A-Za-z]{2,}/.test(candidate) && !candidate.includes("\\")) {
    return false;
  }
  // Must carry at least one real math signal (LaTeX command, operator, sub/superscript, or single variable).
  return MATH_SIGNAL_RE.test(candidate);
}

interface InlineMathMatch {
  start: number;
  end: number;
  expr: string;
  display: boolean;
}

export function findMathExpressions(text: string): InlineMathMatch[] {
  const matches: InlineMathMatch[] = [];
  if (!text.includes("$")) return matches;

  let i = 0;
  while (i < text.length) {
    if (text[i] === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }

    if (text[i] !== "$") {
      i += 1;
      continue;
    }

    // Inline display math `$$...$$`
    if (text[i + 1] === "$") {
      let close = i + 2;
      while (close < text.length - 1) {
        if (text[close] === "\\" && close + 1 < text.length) {
          close += 2;
          continue;
        }
        if (text[close] === "$" && text[close + 1] === "$") {
          const expr = text.slice(i + 2, close).trim();
          if (expr) {
            matches.push({ start: i, end: close + 2, expr, display: true });
          }
          i = close + 2;
          break;
        }
        close += 1;
      }
      if (close >= text.length - 1) {
        i += 2;
      }
      continue;
    }

    // Inline single `$...$`
    const prev = i > 0 ? text[i - 1]! : "";
    const next = text[i + 1] ?? "";
    // Opening `$` cannot be preceded by alphanumeric or `$`, nor followed by space.
    if ((prev && /[A-Za-z0-9$]/.test(prev)) || !next || /\s/.test(next)) {
      i += 1;
      continue;
    }

    let foundClose = -1;
    for (let j = i + 1; j < text.length; j += 1) {
      if (text[j] === "\\" && j + 1 < text.length) {
        j += 1;
        continue;
      }
      if (text[j] === "\n") break;
      if (text[j] === "$") {
        // Double `$$` is not a single-dollar closer.
        if (text[j + 1] === "$") break;
        const beforeClose = text[j - 1] ?? "";
        const afterClose = text[j + 1] ?? "";
        // Closing `$` cannot be preceded by space or followed by a digit (currency!).
        if (!/\s/.test(beforeClose) && (!afterClose || !/\d/.test(afterClose))) {
          foundClose = j;
        }
        break;
      }
    }

    if (foundClose !== -1) {
      const candidate = text.slice(i + 1, foundClose);
      if (isSafeInlineMathExpression(candidate)) {
        matches.push({ start: i, end: foundClose + 1, expr: candidate, display: false });
        i = foundClose + 1;
        continue;
      }
    }

    i += 1;
  }

  return matches;
}

function transformMathInNode(parent: MdastNode): void {
  if (!parent.children) return;
  const nextChildren: MdastNode[] = [];

  for (const child of parent.children) {
    // Block-level `$$...$$` paragraph -> dedicated block math container.
    if (
      child.type === "paragraph" &&
      child.children &&
      child.children.length === 1 &&
      child.children[0]!.type === "text" &&
      typeof child.children[0]!.value === "string"
    ) {
      const trimmed = child.children[0]!.value.trim();
      if (trimmed.startsWith("$$") && trimmed.endsWith("$$") && trimmed.length > 4) {
        const inner = trimmed.slice(2, -2).trim();
        if (inner && !inner.includes("$$")) {
          nextChildren.push({
            type: "agentMath",
            value: inner,
            data: {
              hName: "div",
              hProperties: {
                dataAgentMath: "block",
                dataMathExpr: inner,
              },
            },
          });
          continue;
        }
      }
    }

    if (child.type === "text" && typeof child.value === "string" && child.value.includes("$")) {
      const matches = findMathExpressions(child.value);
      if (matches.length === 0) {
        nextChildren.push(child);
        continue;
      }
      let cursor = 0;
      for (const match of matches) {
        if (match.start > cursor) {
          nextChildren.push({ type: "text", value: child.value.slice(cursor, match.start) });
        }
        nextChildren.push({
          type: "agentMath",
          value: match.expr,
          data: {
            hName: match.display ? "div" : "span",
            hProperties: {
              dataAgentMath: match.display ? "block" : "inline",
              dataMathExpr: match.expr,
            },
          },
        });
        cursor = match.end;
      }
      if (cursor < child.value.length) {
        nextChildren.push({ type: "text", value: child.value.slice(cursor) });
      }
      continue;
    }

    if (!SKIP_MATH_PARENTS.has(child.type)) {
      transformMathInNode(child);
    }
    nextChildren.push(child);
  }

  parent.children = nextChildren;
}

/** Remark plugin: parses display `$$...$$` and currency-safe inline `$...$` math. */
export function remarkSafeMath() {
  return (tree: MdastNode) => {
    transformMathInNode(tree);
  };
}

/* ── Soft line breaks ─────────────────────────────────────────────────── */

const SOFT_BREAK_CONTAINERS = new Set(["paragraph", "listItem", "blockquote"]);
const HTML_LINE_BREAK_RE = /^<br\s*\/?>$/i;
const SKIP_SOFT_BREAKS = new Set([
  "code",
  "inlineCode",
  "table",
  "tableRow",
  "tableCell",
  "html",
  "definition",
  "footnoteDefinition",
  "agentMath",
]);

function applySoftLineBreaks(parent: MdastNode, inBreakContext: boolean): void {
  if (!parent.children) return;
  const allowHere = inBreakContext || SOFT_BREAK_CONTAINERS.has(parent.type);
  const nextChildren: MdastNode[] = [];

  for (const child of parent.children) {
    if (allowHere && child.type === "text" && typeof child.value === "string" && child.value.includes("\n")) {
      const parts = child.value.split("\n");
      parts.forEach((part, idx) => {
        if (part.length > 0) {
          nextChildren.push({ type: "text", value: part });
        }
        if (idx < parts.length - 1) {
          nextChildren.push({ type: "break" });
        }
      });
      continue;
    }

    if (!SKIP_SOFT_BREAKS.has(child.type)) {
      applySoftLineBreaks(child, allowHere);
    }
    nextChildren.push(child);
  }

  parent.children = nextChildren;
}

/** `<br>` is the only way to break a line inside a table cell. No other tag is read. */
function applyHtmlLineBreaks(node: MdastNode): void {
  for (const child of node.children ?? []) {
    if (child.type === "html" && HTML_LINE_BREAK_RE.test(child.value?.trim() ?? "")) {
      child.type = "break";
      delete child.value;
    }
    applyHtmlLineBreaks(child);
  }
}

/**
 * Remark plugin: converts single `\n` inside paragraphs and list items into
 * `<br />` without affecting code blocks, tables, or footnotes. A literal
 * `<br>` becomes a line break everywhere except code.
 */
export function remarkSoftLineBreaks() {
  return (tree: MdastNode) => {
    applyHtmlLineBreaks(tree);
    applySoftLineBreaks(tree, false);
  };
}

/* ── Safe collapsible sections (`:::details` & allowlisted `<details>`) ── */

export type MarkdownSegment =
  | { type: "markdown"; content: string }
  | { type: "details"; summary: string; body: string; defaultOpen: boolean };

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/;
const DETAILS_FENCE_OPEN_RE = /^ {0,3}:::details(?:\s+(open)\s+)?(?:\s*(.+?))?\s*$/;
const DETAILS_FENCE_CLOSE_RE = /^ {0,3}:::\s*$/;
const HTML_DETAILS_OPEN_RE = /^ {0,3}<details(\s+open)?\s*>\s*$/i;
const HTML_DETAILS_INLINE_RE =
  /^ {0,3}<details(\s+open)?\s*>\s*<summary>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>\s*$/i;
const HTML_DETAILS_OPEN_WITH_SUMMARY_RE =
  /^ {0,3}<details(\s+open)?\s*>\s*<summary>([\s\S]*?)<\/summary>\s*(.*)$/i;
const HTML_SUMMARY_LINE_RE = /^ {0,3}<summary>([\s\S]*?)<\/summary>\s*$/i;
const HTML_DETAILS_CLOSE_RE = /^ {0,3}<\/details>\s*$/i;

function sanitizeSummaryText(raw: string): string {
  // Strip any HTML tags so summary text is strictly safe plain text.
  return raw.replace(/<[^>]*>/g, "").trim() || "Details";
}

function isFenceClose(line: string, markerChar: string, minLength: number): boolean {
  const trimmed = line.replace(/^ {0,3}/, "").replace(/[ \t]+$/, "");
  if (trimmed.length < minLength) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== markerChar) return false;
  }
  return true;
}

/**
 * Splits top-level collapsible sections (`:::details Summary ... :::` and safe
 * allowlisted `<details><summary>...</summary>...</details>`) into structured
 * segments without ever enabling raw arbitrary HTML rendering.
 */
export function splitMarkdownCollapsibles(markdown: string): MarkdownSegment[] {
  if (!markdown.includes(":::details") && !/<details\b/i.test(markdown)) {
    return [{ type: "markdown", content: markdown }];
  }

  const lines = markdown.split("\n");
  const segments: MarkdownSegment[] = [];
  let mdBuffer: string[] = [];

  const flushMarkdown = () => {
    const content = mdBuffer.join("\n").trim();
    if (content) {
      segments.push({ type: "markdown", content });
    }
    mdBuffer = [];
  };

  let inCodeFence: { markerChar: string; length: number } | null = null;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    if (inCodeFence) {
      mdBuffer.push(line);
      if (isFenceClose(line, inCodeFence.markerChar, inCodeFence.length)) {
        inCodeFence = null;
      }
      i += 1;
      continue;
    }

    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      const fence = fenceMatch[1]!;
      const info = (fenceMatch[2] ?? "").trim();
      if (!(fence[0] === "`" && info.includes("`"))) {
        inCodeFence = { markerChar: fence[0]!, length: fence.length };
        mdBuffer.push(line);
        i += 1;
        continue;
      }
    }

    // 1) Fenced `:::details [Summary]` ... `:::`
    const detailsFence = DETAILS_FENCE_OPEN_RE.exec(line);
    if (detailsFence) {
      flushMarkdown();
      const defaultOpen = Boolean(detailsFence[1]);
      const summary = sanitizeSummaryText(detailsFence[2] ?? "Details");
      const bodyLines: string[] = [];
      let nestedFence: { markerChar: string; length: number } | null = null;
      i += 1;
      while (i < lines.length) {
        const inner = lines[i]!;
        if (nestedFence) {
          bodyLines.push(inner);
          if (isFenceClose(inner, nestedFence.markerChar, nestedFence.length)) {
            nestedFence = null;
          }
          i += 1;
          continue;
        }
        const innerFence = FENCE_RE.exec(inner);
        if (innerFence) {
          const f = innerFence[1]!;
          const info = (innerFence[2] ?? "").trim();
          if (!(f[0] === "`" && info.includes("`"))) {
            nestedFence = { markerChar: f[0]!, length: f.length };
            bodyLines.push(inner);
            i += 1;
            continue;
          }
        }
        if (DETAILS_FENCE_CLOSE_RE.test(inner)) {
          i += 1;
          break;
        }
        bodyLines.push(inner);
        i += 1;
      }
      segments.push({
        type: "details",
        summary,
        body: bodyLines.join("\n").trim(),
        defaultOpen,
      });
      continue;
    }

    // 2) Single-line allowlisted `<details><summary>...</summary>...</details>`
    const singleHtml = HTML_DETAILS_INLINE_RE.exec(line);
    if (singleHtml) {
      flushMarkdown();
      segments.push({
        type: "details",
        defaultOpen: Boolean(singleHtml[1]),
        summary: sanitizeSummaryText(singleHtml[2] ?? "Details"),
        body: (singleHtml[3] ?? "").trim(),
      });
      i += 1;
      continue;
    }

    // 3) Multi-line allowlisted `<details>` + `<summary>` ... `</details>`
    const openHtmlWithSummary = HTML_DETAILS_OPEN_WITH_SUMMARY_RE.exec(line);
    const openHtmlOnly = !openHtmlWithSummary ? HTML_DETAILS_OPEN_RE.exec(line) : null;
    if (openHtmlWithSummary || openHtmlOnly) {
      flushMarkdown();
      const defaultOpen = Boolean((openHtmlWithSummary ?? openHtmlOnly)![1]);
      let summary = openHtmlWithSummary ? sanitizeSummaryText(openHtmlWithSummary[2] ?? "Details") : "Details";
      const bodyLines: string[] = [];
      if (openHtmlWithSummary && openHtmlWithSummary[3]?.trim()) {
        bodyLines.push(openHtmlWithSummary[3]!);
      }
      let sawSummary = Boolean(openHtmlWithSummary);
      let nestedFence: { markerChar: string; length: number } | null = null;
      i += 1;
      while (i < lines.length) {
        const inner = lines[i]!;
        if (nestedFence) {
          bodyLines.push(inner);
          if (isFenceClose(inner, nestedFence.markerChar, nestedFence.length)) {
            nestedFence = null;
          }
          i += 1;
          continue;
        }
        const innerFence = FENCE_RE.exec(inner);
        if (innerFence) {
          const f = innerFence[1]!;
          const info = (innerFence[2] ?? "").trim();
          if (!(f[0] === "`" && info.includes("`"))) {
            nestedFence = { markerChar: f[0]!, length: f.length };
            bodyLines.push(inner);
            i += 1;
            continue;
          }
        }
        if (!sawSummary) {
          const sumMatch = HTML_SUMMARY_LINE_RE.exec(inner);
          if (sumMatch) {
            summary = sanitizeSummaryText(sumMatch[1] ?? "Details");
            sawSummary = true;
            i += 1;
            continue;
          }
        }
        if (HTML_DETAILS_CLOSE_RE.test(inner)) {
          i += 1;
          break;
        }
        bodyLines.push(inner);
        i += 1;
      }
      segments.push({
        type: "details",
        summary,
        body: bodyLines.join("\n").trim(),
        defaultOpen,
      });
      continue;
    }

    mdBuffer.push(line);
    i += 1;
  }

  flushMarkdown();
  return segments.length > 0 ? segments : [{ type: "markdown", content: markdown }];
}
