export type MuseReplyBlock = {
  id: string;
  label: string;
  markdown: string;
  plainText: string;
  wide: boolean;
};

const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+[.)])\s+/;
const HEADING_RE = /^\s*#{1,6}\s+/;
const TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;

function stripMarkdownForClipboard(markdown: string): string {
  return markdown
    .replace(/^\s*#{1,6}\s+/gm, "")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
    .trim();
}

function isListBlock(block: string): boolean {
  const lines = block.split("\n").filter((line) => line.trim().length > 0);
  return lines.length > 0 && LIST_ITEM_RE.test(lines[0]!);
}

function isHeadingOnlyBlock(block: string): boolean {
  const lines = block.split("\n").filter((line) => line.trim().length > 0);
  return lines.length === 1 && HEADING_RE.test(lines[0]!);
}

function isLeadInParagraph(block: string): boolean {
  const trimmed = block.trim();
  if (!trimmed || trimmed.includes("\n")) return false;
  if (HEADING_RE.test(trimmed) || LIST_ITEM_RE.test(trimmed)) return false;
  return trimmed.endsWith(":");
}

function isWideBlock(block: string): boolean {
  const lines = block.split("\n");
  if (lines.some((line) => FENCE_RE.test(line))) return true;
  if (lines.some((line) => TABLE_SEPARATOR_RE.test(line))) return true;
  return false;
}

/**
 * Splits a settled markdown reply into discrete Muse-style message blocks
 * while keeping fenced code blocks, tables, headings, and colon lead-ins
 * attached to their following lists.
 */
export function splitAssistantReplyBlocks(markdown: string): MuseReplyBlock[] {
  const normalized = markdown.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return [];

  const rawChunks: string[] = [];
  const current: string[] = [];
  let activeFence: string | null = null;

  for (const line of normalized.split("\n")) {
    const fenceMatch = line.match(FENCE_RE);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (!activeFence) {
        activeFence = marker;
      } else if (activeFence === marker) {
        activeFence = null;
      }
      current.push(line);
      continue;
    }

    if (!activeFence && line.trim() === "") {
      if (current.length > 0) {
        rawChunks.push(current.join("\n").trim());
        current.length = 0;
      }
      continue;
    }

    current.push(line);
  }

  if (current.length > 0) {
    rawChunks.push(current.join("\n").trim());
  }

  const merged: string[] = [];
  for (let i = 0; i < rawChunks.length; i += 1) {
    const chunk = rawChunks[i]!;
    const next = rawChunks[i + 1];
    if (next && (isHeadingOnlyBlock(chunk) || (isLeadInParagraph(chunk) && isListBlock(next)))) {
      merged.push(`${chunk}\n\n${next}`);
      i += 1;
      continue;
    }
    merged.push(chunk);
  }

  return merged.map((blockMarkdown, index) => ({
    id: `block-${index + 1}`,
    label: `section ${index + 1}`,
    markdown: blockMarkdown,
    plainText: stripMarkdownForClipboard(blockMarkdown),
    wide: isWideBlock(blockMarkdown),
  }));
}
