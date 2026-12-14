import { DIRECT_MESSAGE_MAX_LENGTH } from "@/lib/direct-messages/limits";

/** Keep repetitive text bounded on phones; result counts and navigation remain message-level. */
export const MESSAGE_SEARCH_HIGHLIGHT_LIMIT = 32;

function literalSearchPattern(query: string): RegExp | null {
  if (query.length > DIRECT_MESSAGE_MAX_LENGTH) return null;
  const literal = query.trim();
  return literal ? new RegExp(literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu") : null;
}

/** Indexing needs only the first hit, never an array of every occurrence. */
export function messageSearchHasMatch(text: string, query: string): boolean {
  return literalSearchPattern(query)?.test(text) ?? false;
}

/** Literal ranges in original text. Remaining occurrences stay unchanged plain text after the render budget. */
export function messageSearchRanges(text: string, query: string): { start: number; end: number }[] {
  const pattern = literalSearchPattern(query);
  if (!pattern) return [];
  const ranges: { start: number; end: number }[] = [];
  let match: RegExpExecArray | null;
  while (ranges.length < MESSAGE_SEARCH_HIGHLIGHT_LIMIT && (match = pattern.exec(text)) !== null) {
    ranges.push({ start: match.index, end: match.index + match[0].length });
  }
  return ranges;
}
