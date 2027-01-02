export type MuseReplyBlock = {
  id: string;
  label: string;
  markdown: string;
  plainText: string;
  wide: boolean;
};

const FENCE_RE = /^\s*(`{3,}|~{3,})(.*)$/;
const LINK_DEFINITION_RE = /^ {0,3}\[[^\]\n]+\]:\s*\S/m;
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

/** The whole reply as one block, for a chat that shows each answer in one bubble. */
export function wholeAssistantReplyBlock(markdown: string): MuseReplyBlock[] {
  const text = markdown.replace(/\r\n?/g, "\n").trim();
  return text
    ? [{
        id: "reply",
        label: "this answer",
        markdown: text,
        // A stream can change every frame. Format for copy only when an action needs it.
        get plainText() { return stripMarkdownForClipboard(text); },
        wide: isWideBlock(text),
      }]
    : [];
}

/**
 * Splits a reply into message blocks without changing what the markdown means.
 * A list stays whole across blank lines, a heading keeps what follows it, a
 * colon lead-in keeps its list, and a reply that defines links or footnotes is never split.
 */
export function splitAssistantReplyBlocks(markdown: string): MuseReplyBlock[] {
  const normalized = markdown.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return [];

  const chunks: string[] = [];
  let current: string[] = [];
  let fence: string | null = null;
  const flush = () => {
    if (current.length > 0) chunks.push(current.join("\n").trimEnd());
    current = [];
  };
  for (const line of normalized.split("\n")) {
    const match = line.match(FENCE_RE);
    if (match) {
      const marker = match[1]!;
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length && !match[2]!.trim()) fence = null;
    }
    if (!fence && line.trim() === "") flush();
    else current.push(line);
  }
  flush();

  const merged: string[] = [];
  let inList = false;
  let lead: "heading" | "colon" | null = null;
  for (const chunk of LINK_DEFINITION_RE.test(normalized) ? [normalized] : chunks) {
    const list = isListBlock(chunk);
    const attached: boolean = lead === "heading" || (lead === "colon" && list) || (inList && (list || /^\s/.test(chunk)));
    if (attached) merged[merged.length - 1] += `\n\n${chunk}`;
    else merged.push(chunk);
    inList = list || (attached && inList);
    lead = isHeadingOnlyBlock(chunk) ? "heading" : isLeadInParagraph(chunk) ? "colon" : null;
  }

  return merged.map((blockMarkdown, index) => ({
    id: `block-${index + 1}`,
    label: `section ${index + 1}`,
    markdown: blockMarkdown,
    plainText: stripMarkdownForClipboard(blockMarkdown),
    wide: isWideBlock(blockMarkdown),
  }));
}
