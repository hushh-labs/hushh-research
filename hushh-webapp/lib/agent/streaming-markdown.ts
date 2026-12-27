/**
 * Streaming Markdown syntax balancer for One's chat answers.
 *
 * Keeps partially streamed turns visually calm: an open fenced code block,
 * display math block, collapsible section, half-written GFM table row, incomplete link, or
 * unclosed inline formatting (`**bold`, `*italic`, `~~strike`, `` `code ``)
 * is closed deterministically on the fly without mutating completed content
 * or misparsing currency (`$842.60`, `$19`) as math.
 *
 * A last line whose meaning is still undecided (`-`, `##`, `- [ ]`, `> [!NO`,
 * `:::det`, a code fence's language) is held back until the next characters
 * settle it, so an answer never shows raw syntax or changes shape. Unfinished
 * math waits for its closing marker: half an expression is a render error.
 */

export interface UnclosedFenceInfo {
  lang: string;
  content: string;
}

// The prefix covers fences inside quotes and list items.
const FENCE_OPEN_RE =
  /^((?:\s*(?:>|(?:[-*+]|\d{1,9}[.)])(?=\s)))*\s*)(`{3,}|~{3,})([^\n]*)$/;
const DETAILS_OPEN_RE = /^ {0,3}:::details(?:\s+(.+?))?\s*$/;
const DETAILS_CLOSE_RE = /^ {0,3}:::\s*$/;
const TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const PARTIAL_SEPARATOR_RE = /^\s*\|[\s|:-]*-[\s|:-]*$/;
const HORIZONTAL_RULE_RE = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
const LIST_BULLET_PREFIX_RE = /^(\s*(?:[-*+]|\d+[.)])\s+)/;
const QUOTE_PREFIX_RE = /^(?:\s*>)+/;
const MARKER_ONLY_RE =
  /^(?:[-*+]|\d{1,3}|\d{1,9}[.)]|#{1,6}|--|=+|_{1,2}|\*{2}|~{1,2}|:{1,3}|\$)$/;
const LIST_MARKERS_RE = /^(?:(?:[-*+]|\d{1,9}[.)])\s+)+/;
const PARTIAL_TASK_RE = /^(?:[-*+]|\d{1,9}[.)])\s+\[[ xX]?\]?$/;
const PARTIAL_CALLOUT_RE = /^\[(?:![a-z]*)?$/i;
const HTML_DETAILS_ONLY_RE = /^ {0,3}<details(?:\s+open)?\s*>\s*$/i;
const HTML_OPEN_SUMMARY_RE =
  /^( {0,3}(?:<details(?:\s+open)?\s*>\s*)?<summary>[^<]*)(?:<\/?[a-z]*)?$/i;
const HTML_DETAILS_TAGS = ["<details open>", "<details>", "</details>", "<summary>"];

interface OpenFence {
  prefix: string;
  markerChar: string;
  length: number;
  info: string;
}

function openFenceOf(line: string, inList: boolean): OpenFence | null {
  const match = FENCE_OPEN_RE.exec(line);
  if (!match) return null;
  const prefix = match[1]!;
  const fence = match[2]!;
  const info = match[3]!.trim();
  // Four or more spaces are a fence only inside a list item.
  if (!inList && /^\s{4,}$/.test(prefix)) return null;
  // Backtick info strings cannot contain backticks in CommonMark.
  if (fence[0] === "`" && info.includes("`")) return null;
  return { prefix, markerChar: fence[0]!, length: fence.length, info };
}

/** Whether a later indented line can still belong to a list item. */
function staysInList(line: string, inList: boolean): boolean {
  if (LIST_BULLET_PREFIX_RE.test(line)) return true;
  return inList && (!line.trim() || /^\s/.test(line));
}

function isClosingFence(line: string, fence: OpenFence): boolean {
  const nested = fence.prefix.length > 3 || /\S/.test(fence.prefix);
  const trimmed = line.replace(nested ? /^[\s>]*/ : /^ {0,3}/, "").trimEnd();
  if (trimmed.length < fence.length) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== fence.markerChar) return false;
  }
  return true;
}

/** A closing fence that stays inside the opener's quote or list item. */
function closingFenceFor(fence: OpenFence): string {
  return fence.prefix.replace(/[^\s>]/g, " ") + fence.markerChar.repeat(fence.length);
}

/** Cells of one table row, keeping an escaped `\|` inside its cell. */
function splitTableCells(row: string): string[] {
  const cells = [""];
  const body = row.trim().replace(/^\|/, "");
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] === "\\" && i + 1 < body.length) {
      cells[cells.length - 1] += body[i]! + body[i + 1]!;
      i += 1;
    } else if (body[i] === "|") {
      cells.push("");
    } else {
      cells[cells.length - 1] += body[i]!;
    }
  }
  return cells;
}

/**
 * True while the last line could still become something else. `previous` is the
 * line above it.
 */
function isUndecidedLine(line: string, previous: string): boolean {
  const quote = QUOTE_PREFIX_RE.exec(line)?.[0] ?? "";
  const body = line.slice(quote.length).trim();
  if (quote && !QUOTE_PREFIX_RE.test(previous)) {
    // A new quote may turn out to be a callout.
    if (!body || PARTIAL_CALLOUT_RE.test(body)) return true;
  }
  const text = body.replace(LIST_MARKERS_RE, "");
  if (MARKER_ONLY_RE.test(text) || PARTIAL_TASK_RE.test(body)) return true;
  // Under a paragraph, dashes would turn that paragraph into a heading.
  if (/^-+$/.test(body) && previous.slice(quote.length).trim()) return true;
  if (/^:::[a-z]*$/.test(body) && ":::details".startsWith(body)) return true;
  if (body.startsWith("<")) {
    const tag = body.replace(/^<details(?:\s+open)?\s*>\s*(?=<)/i, "").toLowerCase();
    if (HTML_DETAILS_TAGS.some((full) => tag !== "</details>" && full.startsWith(tag))) {
      return true;
    }
  }
  return false;
}

function countTableColumns(row: string): number {
  const cells = splitTableCells(row);
  if (cells.length > 1 && !cells[cells.length - 1]!.trim()) cells.pop();
  return cells.some((cell) => cell.trim()) ? cells.length : 0;
}

function normalizeTableRowCells(row: string, expectedColumns: number): string {
  const trimmed = row.trim();
  if (!trimmed.startsWith("|")) return row;
  // Already cleanly closed with a pipe and matching column count.
  const rawCells = splitTableCells(trimmed);
  const endsWithPipe = rawCells.length > 1 && !rawCells[rawCells.length - 1]!.trim();
  if (endsWithPipe) rawCells.pop();
  if (endsWithPipe && rawCells.length >= expectedColumns) return row;
  const cells = rawCells.map((cell) => cell.trim());
  if (!endsWithPipe) {
    // The cell still being written may hold open bold, code or a link.
    cells[cells.length - 1] = balanceTrailingInlineSyntax(cells[cells.length - 1]!);
  }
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
 * inside an unclosed fenced code block, so a diagram and the Copy button can
 * wait for the closing fence.
 */
export function getUnclosedFenceInfo(rawText: string): UnclosedFenceInfo | null {
  if (!rawText) return null;
  const lines = rawText.split("\n");
  let openFence: (OpenFence & { contentLines: string[] }) | null = null;
  let inList = false;

  for (const line of lines) {
    if (openFence) {
      if (isClosingFence(line, openFence)) {
        openFence = null;
      } else {
        // The renderer drops the container's own indent from each code line.
        const indent = openFence.prefix.length;
        openFence.contentLines.push(
          /^[\s>]*$/.test(line.slice(0, indent)) ? line.slice(indent) : line,
        );
      }
      continue;
    }
    const fence = openFenceOf(line, inList);
    if (fence) openFence = { ...fence, contentLines: [] };
    inList = staysInList(line, inList);
  }

  if (!openFence) return null;
  return {
    lang: (openFence.info.split(/\s+/)[0] ?? "").toLowerCase(),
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
  if (!block || HORIZONTAL_RULE_RE.test(block)) return block;

  // Track inline code spans and emphasis/strikethrough delimiters.
  const stack: Array<{ token: InlineToken; index: number }> = [];
  const labels: Array<{ index: number; depth: number; closed?: boolean }> = [];
  let result = block;
  let inCodeTicks = 0;
  let codeStartIndex = -1;
  let mathStartIndex = -1;
  let truncatedLink = false;

  const lines = block.split("\n");
  let offset = 0;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx]!;
    let i = 0;
    // Inline math never spans lines.
    mathStartIndex = -1;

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
        } else if (run < inCodeTicks && offset + i + run === block.length) {
          // Part of the closing run has arrived.
          result += "`".repeat(inCodeTicks - run);
          inCodeTicks = 0;
          codeStartIndex = -1;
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
        if (mathStartIndex < 0) {
          if ((!prev || /[\s([{]/.test(prev)) && next === "\\") {
            mathStartIndex = offset + i;
          }
        } else if (!/\s/.test(prev) && (!next || !/\d/.test(next))) {
          mathStartIndex = -1;
        }
        i += 1;
        continue;
      }

      if (mathStartIndex >= 0) {
        i += 1;
        continue;
      }

      if (ch === "[") {
        labels.push({ index: offset + i, depth: stack.length });
      } else if (ch === "]") {
        const label = labels.pop();
        if (label !== undefined && offset + i + 1 === block.length) {
          // Whether this is a link is known at the next character.
          labels.push({ ...label, closed: true });
        } else if (label !== undefined && line[i + 1] === "(") {
          const end = linkEnd(line, i + 1);
          if (end < 0) {
            // Keep only the visible label. Never activate a truncated URL.
            if (lineIdx === lines.length - 1) {
              const start = block[label.index - 1] === "!" ? label.index - 1 : label.index;
              result = block.slice(0, start) + block.slice(label.index + 1, offset + i);
              truncatedLink = true;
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
      if (
        ch === "~" &&
        offset + i + 1 === block.length &&
        stack[stack.length - 1]?.token === "~~" &&
        !/[\s~]/.test(line[i - 1] ?? " ")
      ) {
        // The first half of a closing `~~` has arrived.
        result += "~";
        stack.pop();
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
          // At the very end it is an opener whose word has not arrived.
          if (offset + i + 1 === block.length) result = result.slice(0, offset + i).trimEnd();
          i += 1;
          continue;
        }
        const idx = findLastToken(stack, "*");
        const boldIdx = findLastToken(stack, "**");
        if (idx !== -1 && !spaceBefore) {
          stack.splice(idx, 1);
        } else if (boldIdx !== -1 && !spaceBefore && offset + i + 1 === block.length) {
          // The first half of a closing `**` has arrived.
          result += "*";
          stack.splice(boldIdx, 1);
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

  // Drop an opener whose first word, or whose tag, is still on its way.
  if (inCodeTicks === 0) {
    const opener = /(?:!?\[|(?:^|\s)~|<(?:br?)?\s*\/?)$/i.exec(result);
    if (opener && !/\w\[$/.test(result) && result.endsWith(block.slice(-1))) {
      result = result.slice(0, opener.index);
      if (opener[0].endsWith("[")) labels.pop();
    }
  }

  // Unfinished inline math waits for its closing `$`.
  if (mathStartIndex >= 0) result = result.slice(0, mathStartIndex).trimEnd();

  // Close open delimiters in LIFO order; strip any dangling opener that has no text yet.
  for (let s = stack.length - 1; s >= 0; s -= 1) {
    const { token, index } = stack[s]!;
    const trailing = result.slice(index + token.length);
    if (!trailing.trim()) {
      result = (result.slice(0, index) + trailing).trimEnd();
    } else {
      // Markdown requires a closer to touch the text before it.
      result = result.trimEnd() + token;
    }
  }

  if (truncatedLink) return result;

  // A link or image label still being written shows its words, not its brackets.
  const lastLineStart = block.lastIndexOf("\n") + 1;
  for (const { index, closed } of labels.reverse()) {
    const text = block.slice(index + 1, closed ? -1 : undefined);
    if (index < lastLineStart || (!closed && text.includes("]"))) continue;
    if (text.startsWith("^")) {
      result = result.slice(0, index);
      continue;
    }
    // `[!NOTE]` names a callout.
    if (/^![a-z]+$/i.test(text)) continue;
    const image = block[index - 1] === "!";
    if (!image && /\w/.test(block[index - 1] ?? "")) continue;
    if (closed) result = result.slice(0, block.length - 1) + result.slice(block.length);
    result = result.slice(0, image ? index - 1 : index) + result.slice(index + 1);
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

  let openFence: OpenFence | null = null;
  let inList = false;
  let inDisplayMath = false;
  let displayMathStart = 0;
  let openDetailsCount = 0;
  let openHtmlDetailsCount = 0;
  let activeTableCols = 0;
  let lastBlockBoundaryLine = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (openFence) {
      out.push(line);
      if (isClosingFence(line, openFence)) {
        openFence = null;
        lastBlockBoundaryLine = out.length;
      }
      continue;
    }

    // A blank line ends a paragraph, so what looked like math was only text.
    if (inDisplayMath && trimmed === "" && i < lines.length - 1) inDisplayMath = false;
    if (inDisplayMath) {
      out.push(line);
      if (trimmed === "$$" || (trimmed.endsWith("$$") && trimmed.length >= 2)) {
        inDisplayMath = false;
        lastBlockBoundaryLine = out.length;
      }
      continue;
    }

    // Check for opening code fence.
    const isLastLine = i === lines.length - 1;
    const fence = openFenceOf(line, inList);
    inList = staysInList(line, inList);
    if (fence) {
      // The language is still being written until the line ends.
      if (isLastLine) break;
      activeTableCols = 0;
      openFence = fence;
      out.push(line);
      continue;
    }

    // Check for display math block opener (`$$`).
    if (trimmed === "$$") {
      activeTableCols = 0;
      inDisplayMath = true;
      displayMathStart = out.length;
      out.push(line);
      continue;
    }
    if (trimmed.startsWith("$$")) {
      activeTableCols = 0;
      const closedOnSameLine = trimmed.length > 4 && trimmed.endsWith("$$");
      if (!closedOnSameLine) {
        inDisplayMath = true;
        displayMathStart = out.length;
      }
      out.push(line);
      if (closedOnSameLine) lastBlockBoundaryLine = out.length;
      continue;
    }

    const previous = out[out.length - 1] ?? "";
    const underTableHeader = activeTableCols === 0 && countTableColumns(previous) >= 2 && previous.includes("|");
    if (
      isLastLine &&
      !(openDetailsCount > 0 && DETAILS_CLOSE_RE.test(line)) &&
      !(underTableHeader && TABLE_SEPARATOR_RE.test(line)) &&
      isUndecidedLine(line, previous)
    ) {
      break;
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
    const openSummary = isLastLine ? HTML_OPEN_SUMMARY_RE.exec(line) : null;
    if (openSummary) {
      out.push(`${openSummary[1]}</summary>`);
      lastBlockBoundaryLine = out.length;
      break;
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

    // A table shows as a table from its first header cell, before its separator.
    if (activeTableCols === 0 && trimmed.startsWith("|") && !previous.includes("|")) {
      const rest = lines.slice(i + 1);
      if (rest.length === 0 || (rest.length === 1 && /^\s*\|?[\s:]*$/.test(rest[0]!))) {
        const columns = countTableColumns(line);
        if (columns > 0) {
          const indent = line.match(/^\s*/)?.[0] ?? "";
          out.push(normalizeTableRowCells(line, columns), `${indent}|${" --- |".repeat(columns)}`);
          activeTableCols = columns;
        }
        break;
      }
    }

    if (activeTableCols > 0) {
      if (isLastLine && trimmed === "|") break;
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

    // Part of a closing `</details>` may have arrived.
    out.push(isLastLine && openHtmlDetailsCount > 0 ? line.replace(/<\/?[a-z]*$/i, "") : line);
  }

  // If EOF occurred inside an open code fence, close it cleanly without touching interior code.
  if (openFence) {
    const closing = closingFenceFor(openFence);
    const body = out.join("\n");
    const suffix = body.endsWith("\n") ? closing : `\n${closing}`;
    return body + suffix + (openDetailsCount > 0 ? "\n:::" : "");
  }

  // Unfinished display math waits for its closing `$$`.
  if (inDisplayMath) out.length = displayMathStart;

  // An HTML section waits for its title.
  for (;;) {
    let last = out.length - 1;
    while (last >= 0 && !out[last]!.trim()) last -= 1;
    if (last < 0 || !HTML_DETAILS_ONLY_RE.test(out[last]!)) break;
    out.length = last;
    openHtmlDetailsCount -= 1;
  }

  // Balance inline syntax ONLY on the trailing prose block (when not ending in a table).
  if (activeTableCols === 0 && lastBlockBoundaryLine < out.length) {
    const trailingBlock = out.slice(lastBlockBoundaryLine).join("\n");
    const balanced = balanceTrailingInlineSyntax(trailingBlock);
    if (balanced !== trailingBlock) {
      out.splice(lastBlockBoundaryLine, out.length - lastBlockBoundaryLine, ...balanced.split("\n"));
      // Removing an empty `**` can leave a bare list or heading marker behind.
      if (isUndecidedLine(out[out.length - 1]!, out[out.length - 2] ?? "")) out.pop();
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
