/** Reorder only the matches already returned by Files. */
type Line = { readonly text: string };
type Hit = {
  readonly page: { readonly slug: string; readonly title: string };
  readonly lines: readonly Line[];
};
type Summary = { readonly title: string; readonly tldr?: string | null };

const normalize = (s: string) => s.normalize("NFC").toLowerCase();
const tokens = (s: string) => normalize(s).match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
export const suggestionLimit = 5;
export function visibleHits<T>(rows: T[], expanded: boolean): T[] {
  return expanded ? rows : rows.slice(0, suggestionLimit);
}

// Discrete precedence keeps ties in source order and avoids using page dates
// as a proxy for the truth of individual statements.
function scorer(query: string) {
  const words = tokens(query);
  const required = [...new Set(words)];
  const phrase = words.join(" ");
  const cache = new Map<string, number>();
  const compute = (raw: string) => {
    if (!required.length) return 0;
    const terms = tokens(raw);
    const text = terms.join(" ");
    if (text === phrase) return 6;
    if ((" " + text + " ").includes(" " + phrase + " ")) return 5;
    const bag = new Set(terms);
    if (required.every(w => bag.has(w))) return 4;
    if (text.includes(phrase)) return 3;
    if (required.every(w => text.includes(w))) return 2;
    return required.some(w => bag.has(w)) ? 1 : 0;
  };
  return (raw: string) => {
    const cached = cache.get(raw);
    if (cached !== undefined) return cached;
    const value = compute(raw);
    if (cache.size < 128) cache.set(raw, value);
    return value;
  };
}

function prioritize<T>(rows: { value: T; score: number }[]): T[] {
  // A unique strong winner may consume one slot. Ties, weak matches and
  // ambiguous evidence retain the original order, including its first five.
  let best = 0;
  let winner = -1;
  for (const [i, row] of rows.entries()) {
    if (row.score > best) {
      winner = i;
      best = row.score;
    } else if (row.score === best) {
      winner = -1;
    }
  }
  // Scores are doubled to break ties in favour of titles. Require all full words.
  if (winner > 0 && best >= 8) {
    const promoted = rows.splice(winner, 1)[0]!;
    rows.unshift(promoted);
  }
  return rows.map(r => r.value);
}

/** Older overview mode. Keep the original summary objects, even for ties. */
export function rankOverview<T extends Summary>(hits: readonly T[], query: string): T[] {
  const score = scorer(query);
  return prioritize(hits.map(value => ({
    value, score: Math.max(2 * score(value.title) + 1, 2 * score(value.tldr ?? "")),
  })));
}

/** V2 Files view only. No extra preview when only the metadata matched. */
export function rankMemoryHits(hits: readonly Hit[], query: string) {
  const score = scorer(query);
  return prioritize(hits.map(({ page, lines }) => {
    let best = -1;
    let preview = "";
    for (const line of lines) {
      const quality = score(line.text);
      if (quality > best) {
        preview = line.text.trim();
        best = quality;
      }
    }
    return {
      value: { pageId: page.slug, title: page.title, tldr: preview },
      score: Math.max(2 * score(page.title) + 1, 2 * best),
    };
  }));
}
