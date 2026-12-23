/**
 * Streaming Markdown syntax balancer for One's chat answers.
 *
 * Keeps partially streamed turns visually calm: an open fenced code block,
 * display math block, collapsible section, half-written GFM table row, incomplete link, or
 * unclosed inline formatting (`**bold`, `*italic`, `~~strike`, `` `code ``)
 * is closed deterministically on the fly without mutating completed content
 * or misparsing currency (`$842.60`, `$19`) as math.
 */

export interface UnclosedFenceInfo {
  lang: string;
  content: string;
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/;
const DETAILS_OPEN_RE = /^ {0,3}:::details(?:\s+(.+?))?\s*$/;
const DETAILS_CLOSE_RE = /^ {0,3}:::\s*$/;
const TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const PARTIAL_SEPARATOR_RE = /^\s*\|[\s|:-]*-[\s|:-]*$/;
const HORIZONTAL_RULE_RE = /^\s*(?:[-*_]\s*){3,}$/;
const LIST_BULLET_PREFIX_RE = /^(\s*(?:[-*+]|\d+[.)])\s+)/;

function isClosingFence(line: string, markerChar: string, minLength: number): boolean {
  const trimmed = line.replace(/^ {0,3}/, "").replace(/[ \t]+$/, "");
  if (trimmed.length < minLength) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== markerChar) return false;
  }
  return true;
}

function countTableColumns(row: string): number {
  const trimmed = row.trim();
  const stripped = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  if (!stripped.trim()) return 0;
  return stripped.split("|").length;
}

function normalizeTableRowCells(row: string, expectedColumns: number): string {
  const trimmed = row.trim();
  if (!trimmed.startsWith("|")) return row;
  // Already cleanly closed with a pipe and matching column count.
  const withoutLeading = trimmed.slice(1);
  const endsWithPipe = withoutLeading.endsWith("|");
  const rawCells = (endsWithPipe ? withoutLeading.slice(0, -1) : withoutLeading).split("|");
  if (endsWithPipe && rawCells.length >= expectedColumns) return row;
  const cells = rawCells.map((cell) => cell.trim());
  while (cells.length < expectedColumns) {
    cells.push("");
  }
  const indent = row.match(/^\s*/)?.[0] ?? "";
  return `${indent}| ${cells.join(" | ")} |`;
}

function completePartialSeparator(line: string, expectedColumns: number): string {
  const trimmed = line.trim();
  const withoutEdges = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  const rawCols = withoutEdges.split("|").map((part) => {
    const clean = part.trim();
    if (/^:?-{3,}:?$/.test(clean)) return clean;
    if (clean.startsWith(":") && clean.endsWith(":") && clean.length >= 2) return ":---:";
    if (clean.startsWith(":")) return ":---";
    if (clean.endsWith(":")) return "---:";
    return "---";
  });
  while (rawCols.length < expectedColumns) {
    rawCols.push("---");
  }
  const indent = line.match(/^\s*/)?.[0] ?? "";
  return `${indent}| ${rawCols.slice(0, expectedColumns).join(" | ")} |`;
}

/**
 * Inspect raw (pre-stabilized) markdown and return info if the document ends
 * inside an unclosed fenced code block. Used so Mermaid diagrams wait in a
 * quiet neutral placeholder until their closing fence arrives.
 */
export function getUnclosedFenceInfo(rawText: string): UnclosedFenceInfo | null {
  if (!rawText) return null;
  const lines = rawText.split("\n");
  let openFence: { markerChar: string; length: number; lang: string; contentLines: string[] } | null =
    null;

  for (const line of lines) {
    if (openFence) {
      if (isClosingFence(line, openFence.markerChar, openFence.length)) {
        openFence = null;
      } else {
        openFence.contentLines.push(line);
      }
      continue;
    }
    const match = FENCE_OPEN_RE.exec(line);
    if (match) {
      const fence = match[1]!;
      const info = (match[2] ?? "").trim();
      // Backtick info strings cannot contain backticks in CommonMark.
      if (fence[0] === "`" && info.includes("`")) continue;
      const lang = (info.split(/\s+/)[0] ?? "").toLowerCase();
      openFence = {
        markerChar: fence[0]!,
        length: fence.length,
        lang,
        contentLines: [],
      };
    }
  }

  if (!openFence) return null;
  return {
    lang: openFence.lang,
    content: openFence.contentLines.join("\n"),
  };
}

type InlineToken = "**" | "*" | "~~" | "__" | "_";

// Ignore escaped parentheses and those inside angle destinations or quoted titles.
function linkEnd(line: string, start: number): number {
  let depth = 1;
  let until = "";
  for (let i = start + 1; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === "\\") {
      i += 1;
    } else if (until) {
      if (ch === until) until = "";
    } else if (ch === "<" && (i === start + 1 || /\s/.test(line[i - 1]!))) {
      until = ">";
    } else if ((ch === '"' || ch === "'") && /\s/.test(line[i - 1]!)) {
      until = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Balance unclosed inline formatting in a single trailing prose block
 * (outside code fences and display math). Skips URLs, escaped characters,
 * already-closed inline code spans, and list bullets.
 */
function balanceTrailingInlineSyntax(block: string): string {
  if (!block || HORIZONTAL_RULE_RE.test(block.trim())) return block;

  // Track inline code spans and emphasis/strikethrough delimiters.
  const stack: Array<{ token: InlineToken; index: number }> = [];
  const labels: Array<{ index: number; depth: number }> = [];
  let result = block;
  let inCodeTicks = 0;
  let codeStartIndex = -1;
  let inLatexMath = false;

  const lines = block.split("\n");
  let offset = 0;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx]!;
    let i = 0;

    // Skip leading list marker so `* item` is never treated as italic.
    const bulletMatch = LIST_BULLET_PREFIX_RE.exec(line);
    if (bulletMatch) {
      i = bulletMatch[1]!.length;
    }

    while (i < line.length) {
      const ch = line[i]!;

      // Backslash escapes (outside inline code).
      if (inCodeTicks === 0 && ch === "\\" && i + 1 < line.length) {
        i += 2;
        continue;
      }

      // Skip autolinked URLs so underscores/tildes/stars inside URLs are untouched.
      if (inCodeTicks === 0 && (line.startsWith("https://", i) || line.startsWith("http://", i) || line.startsWith("www.", i))) {
        while (i < line.length && !/\s/.test(line[i]!)) {
          if (labels.length && line[i] === "]") break;
          i += 1;
        }
        continue;
      }

      // Inline code backticks.
      if (ch === "`") {
        let run = 1;
        while (i + run < line.length && line[i + run] === "`") run += 1;
        if (inCodeTicks === 0) {
          inCodeTicks = run;
          codeStartIndex = offset + i;
        } else if (run === inCodeTicks) {
          inCodeTicks = 0;
          codeStartIndex = -1;
        }
        i += run;
        continue;
      }

      if (inCodeTicks > 0) {
        i += 1;
        continue;
      }

      // Conservative inline LaTeX math detection (`$\cmd...` only — never currency like `$19`).
      if (ch === "$" && line[i + 1] !== "$") {
        const prev = i > 0 ? line[i - 1]! : "";
        const next = line[i + 1] ?? "";
        if (!inLatexMath) {
          if ((!prev || /[\s([{]/.test(prev)) && next === "\\") {
            inLatexMath = true;
          }
        } else if (!/\s/.test(prev) && (!next || !/\d/.test(next))) {
          inLatexMath = false;
        }
        i += 1;
        continue;
      }

      if (inLatexMath) {
        i += 1;
        continue;
      }

      if (ch === "[") {
        labels.push({ index: offset + i, depth: stack.length });
      } else if (ch === "]") {
        const label = labels.pop();
        if (label !== undefined && line[i + 1] === "(") {
          const end = linkEnd(line, i + 1);
          if (end < 0) {
            // Keep only the visible label. Never activate a truncated URL.
            if (lineIdx === lines.length - 1) {
              const start = block[label.index - 1] === "!" ? label.index - 1 : label.index;
              result = block.slice(0, start) + block.slice(label.index + 1, offset + i);
            }
            break;
          }
          // Delimiters inside a completed label cannot extend past the link.
          if (stack.length > label.depth) stack.length = label.depth;
          i = end + 1;
          continue;
        }
      }

      // Underscores cannot open or close inside a word (including snake_case).
      if (ch === "_") {
        let run = 1;
        while (line[i + run] === "_") run += 1;
        const prev = line[i - 1] ?? "";
        const next = line[i + run] ?? "";
        const boundary = /[\s\p{P}\p{S}]/u;
        const canClose = !!prev && !/\s/.test(prev) && (!next || boundary.test(next));
        const canOpen = (!prev || boundary.test(prev)) && (!next || !/\s/.test(next));
        let remaining = run;
        while (canClose && remaining > 0) {
          const top = stack[stack.length - 1]?.token;
          if ((top !== "_" && top !== "__") || top.length > remaining) break;
          stack.pop();
          remaining -= top.length;
        }
        const atEnd = offset + i + run === block.length;
        if (atEnd && canClose && remaining === 1 && stack[stack.length - 1]?.token === "__") {
          // The first half of a closing double underscore has arrived.
          result += "_";
          stack.pop();
        } else if (canOpen && remaining === run && run <= 3) {
          if (run >= 2) stack.push({ token: "__", index: offset + i });
          if (run % 2) stack.push({ token: "_", index: offset + i + run - 1 });
        }
        i += run;
        continue;
      }

      // Strikethrough `~~`
      if (ch === "~" && line[i + 1] === "~") {
        const top = stack[stack.length - 1];
        if (top && top.token === "~~") {
          stack.pop();
        } else {
          stack.push({ token: "~~", index: offset + i });
        }
        i += 2;
        continue;
      }

      // Bold `**` or bold+italic `***`
      if (ch === "*") {
        let run = 1;
        while (i + run < line.length && line[i + run] === "*") run += 1;
        const prev = i > 0 ? line[i - 1]! : "";
        const next = i + run < line.length ? line[i + run]! : "";

        if (run >= 3) {
          // Treat `***` as bold + italic pair.
          const hasBold = stack.some((item) => item.token === "**");
          const hasItalic = stack.some((item) => item.token === "*");
          if (hasBold && hasItalic) {
            for (let k = stack.length - 1; k >= 0; k -= 1) {
              if (stack[k]!.token === "*" || stack[k]!.token === "**") {
                stack.splice(k, 1);
              }
            }
          } else {
            stack.push({ token: "**", index: offset + i });
            stack.push({ token: "*", index: offset + i + 2 });
          }
          i += 3;
          continue;
        }

        if (run === 2) {
          const idx = findLastToken(stack, "**");
          if (idx !== -1) {
            stack.splice(idx, 1);
          } else {
            stack.push({ token: "**", index: offset + i });
          }
          i += 2;
          continue;
        }

        // Single `*`: ignore bare multiplication `2 * 3` (spaces on both sides).
        const spaceBefore = !prev || /\s/.test(prev);
        const spaceAfter = !next || /\s/.test(next);
        if (spaceBefore && spaceAfter) {
          i += 1;
          continue;
        }
        const idx = findLastToken(stack, "*");
        if (idx !== -1 && !spaceBefore) {
          stack.splice(idx, 1);
        } else if (!spaceAfter) {
          stack.push({ token: "*", index: offset + i });
        }
        i += 1;
        continue;
      }

      i += 1;
    }

    offset += line.length + 1;
  }

  // If still inside inline code, close or trim dangling backticks first, then
  // fall through so any outer open emphasis (`**`, `*`, `~~`) also closes cleanly.
  if (inCodeTicks > 0) {
    const afterOpener = result.slice(codeStartIndex + inCodeTicks);
    if (!afterOpener.trim()) {
      result = result.slice(0, codeStartIndex).trimEnd();
    } else {
      result = `${result}${"`".repeat(inCodeTicks)}`;
    }
  }

  // If still inside an explicit LaTeX `$\...` span, close it cleanly.
  if (inLatexMath) {
    result = `${result}$`;
  }

  if (stack.length === 0) return result;

  // Close open delimiters in LIFO order; strip any dangling opener that has no text yet.
  for (let s = stack.length - 1; s >= 0; s -= 1) {
    const { token, index } = stack[s]!;
    const trailing = result.slice(index + token.length);
    if (!trailing.trim()) {
      result = (result.slice(0, index) + trailing).trimEnd();
    } else {
      // Markdown requires an underscore closer to touch the preceding text.
      if (token === "_" || token === "__") result = result.trimEnd();
      result += token;
    }
  }

  return result;
}

function findLastToken(stack: Array<{ token: InlineToken; index: number }>, target: InlineToken): number {
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    if (stack[i]!.token === target) return i;
  }
  return -1;
}

/**
 * Pure, deterministic streaming Markdown stabilizer.
 *
 * Preserves completed documents untouched while cleanly balancing unclosed
 * fenced code blocks, display math blocks, collapsible blocks, half-streamed
 * GFM table rows, and trailing inline formatting.
 */
export function stabilizeStreamingMarkdown(text: string): string {
  if (!text || !text.trim()) return text;

  const lines = text.split("\n");
  const out: string[] = [];

  let openFence: { markerChar: string; length: number } | null = null;
  let inDisplayMath = false;
  let openDetailsCount = 0;
  let openHtmlDetailsCount = 0;
  let activeTableCols = 0;
  let lastBlockBoundaryLine = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (openFence) {
      out.push(line);
      if (isClosingFence(line, openFence.markerChar, openFence.length)) {
        openFence = null;
        lastBlockBoundaryLine = out.length;
      }
      continue;
    }

    if (inDisplayMath) {
      out.push(line);
      if (trimmed === "$$" || (trimmed.endsWith("$$") && trimmed.length >= 2)) {
        inDisplayMath = false;
        lastBlockBoundaryLine = out.length;
      }
      continue;
    }

    // Check for opening code fence.
    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const fence = fenceMatch[1]!;
      const info = (fenceMatch[2] ?? "").trim();
      if (!(fence[0] === "`" && info.includes("`"))) {
        activeTableCols = 0;
        openFence = { markerChar: fence[0]!, length: fence.length };
        out.push(line);
        continue;
      }
    }

    // Check for display math block opener (`$$`).
    if (trimmed === "$$") {
      activeTableCols = 0;
      inDisplayMath = true;
      out.push(line);
      continue;
    }
    if (trimmed.startsWith("$$")) {
      activeTableCols = 0;
      const closedOnSameLine = trimmed.length > 4 && trimmed.endsWith("$$");
      if (!closedOnSameLine) {
        inDisplayMath = true;
      }
      out.push(line);
      if (closedOnSameLine) lastBlockBoundaryLine = out.length;
      continue;
    }

    // Track `:::details` collapsible blocks.
    if (DETAILS_OPEN_RE.test(line)) {
      activeTableCols = 0;
      openDetailsCount += 1;
      out.push(line);
      lastBlockBoundaryLine = out.length;
      continue;
    }
    if (openDetailsCount > 0 && DETAILS_CLOSE_RE.test(line)) {
      activeTableCols = 0;
      openDetailsCount -= 1;
      out.push(line);
      lastBlockBoundaryLine = out.length;
      continue;
    }

    // Track safe `<details>` blocks.
    if (/^ {0,3}<details(?:\s+open)?\s*>/i.test(line)) {
      openHtmlDetailsCount += 1;
    }
    if (openHtmlDetailsCount > 0 && /<\/details>\s*$/i.test(line)) {
      openHtmlDetailsCount -= 1;
    }

    // Track GFM tables and balance half-streamed separator or trailing body rows.
    if (trimmed === "") {
      activeTableCols = 0;
      out.push(line);
      lastBlockBoundaryLine = out.length;
      continue;
    }

    if (activeTableCols > 0) {
      if (trimmed.includes("|")) {
        out.push(normalizeTableRowCells(line, activeTableCols));
        continue;
      }
      activeTableCols = 0;
    } else if (out.length > 0) {
      const prevLine = out[out.length - 1]!;
      const prevTrimmed = prevLine.trim();
      if (prevTrimmed.includes("|")) {
        const headerCols = countTableColumns(prevLine);
        if (headerCols >= 2 && TABLE_SEPARATOR_RE.test(line) && countTableColumns(line) >= headerCols) {
          activeTableCols = headerCols;
          out.push(line);
          continue;
        }
        if (headerCols >= 2 && i === lines.length - 1 && (PARTIAL_SEPARATOR_RE.test(line) || TABLE_SEPARATOR_RE.test(line))) {
          activeTableCols = headerCols;
          out.push(completePartialSeparator(line, headerCols));
          continue;
        }
      }
    }

    out.push(line);
  }

  // If EOF occurred inside an open code fence, close it cleanly without touching interior code.
  if (openFence) {
    const closing = openFence.markerChar.repeat(openFence.length);
    const body = out.join("\n");
    const suffix = body.endsWith("\n") ? closing : `\n${closing}`;
    return body + suffix + (openDetailsCount > 0 ? "\n:::" : "");
  }

  // If EOF occurred inside an open display math block, close it cleanly.
  if (inDisplayMath) {
    const body = out.join("\n");
    const suffix = body.endsWith("\n") ? "$$" : "\n$$";
    return body + suffix + (openDetailsCount > 0 ? "\n:::" : "");
  }

  // Balance inline syntax ONLY on the trailing prose block (when not ending in a table).
  if (activeTableCols === 0 && lastBlockBoundaryLine < out.length) {
    const trailingBlock = out.slice(lastBlockBoundaryLine).join("\n");
    const balanced = balanceTrailingInlineSyntax(trailingBlock);
    if (balanced !== trailingBlock) {
      out.splice(lastBlockBoundaryLine, out.length - lastBlockBoundaryLine, ...balanced.split("\n"));
    }
  }

  // Close any unclosed collapsible blocks cleanly at EOF.
  for (let d = 0; d < openDetailsCount; d += 1) {
    out.push(":::");
  }
  for (let d = 0; d < openHtmlDetailsCount; d += 1) {
    out.push("</details>");
  }

  return out.join("\n");
}
