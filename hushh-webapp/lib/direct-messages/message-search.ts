import { DIRECT_MESSAGE_MAX_LENGTH } from "@/lib/direct-messages/limits";

/** Keep repetitive text bounded on phones. Result counts and navigation remain message-level. */
export const MESSAGE_SEARCH_HIGHLIGHT_LIMIT = 32;

type Range = { start: number; end: number };

/** Long Unicode regex literals can overflow the engine stack even after escaping.
 * Find a bounded prefix, then check adjacent chunks at their original UTF-16 offsets. */
function* literalMatches(text: string, query: string): Generator<Range> {
  if (query.length > DIRECT_MESSAGE_MAX_LENGTH) return;
  const chunks = query.trim().match(/.{1,128}/gsu) ?? [];
  const [prefix, ...suffix] = chunks.map((chunk, i) =>
    new RegExp(chunk.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), i === 0 ? "giu" : "iyu"),
  );
  if (!prefix) return;
  let hit: RegExpExecArray | null;
  while ((hit = prefix.exec(text))) {
    let end = prefix.lastIndex;
    const matched = suffix.every(part => {
      part.lastIndex = end;
      if (!part.test(text)) return false;
      end = part.lastIndex;
      return true;
    });
    if (matched) {
      yield { start: hit.index, end };
      prefix.lastIndex = end;
    } else {
      // A later match can start inside this prefix. Advance one code point.
      prefix.lastIndex = hit.index + (text.codePointAt(hit.index)! > 0xffff ? 2 : 1);
    }
  }
}

export function messageSearchHasMatch(text: string, query: string): boolean {
  return !literalMatches(text, query).next().done;
}

export function messageSearchRanges(text: string, query: string): Range[] {
  const ranges: Range[] = [];
  for (const hit of literalMatches(text, query)) {
    ranges.push(hit);
    if (ranges.length === MESSAGE_SEARCH_HIGHLIGHT_LIMIT) break;
  }
  return ranges;
}
