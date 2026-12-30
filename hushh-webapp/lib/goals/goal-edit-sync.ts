/**
 * Pure helper for carrying a single numeric target correction from an edited
 * goal title (e.g. "Read 20 pages every evening" -> "Read 15 pages every evening")
 * into the goal's outcome text and linked pending step titles.
 */

const NUMBER_TOKEN_RE = /^\d+(?:[.,]\d+)*$/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface TitleNumberCorrection {
  from: string;
  to: string;
  unit: string | null;
}

export function detectTitleNumberCorrection(
  previousTitle: string,
  nextTitle: string,
): TitleNumberCorrection | null {
  const prevTokens = previousTitle.trim().split(/\s+/).filter(Boolean);
  const nextTokens = nextTitle.trim().split(/\s+/).filter(Boolean);
  if (prevTokens.length === 0 || prevTokens.length !== nextTokens.length) {
    return null;
  }

  let diffIndex = -1;
  for (let i = 0; i < prevTokens.length; i += 1) {
    if (prevTokens[i] !== nextTokens[i]) {
      if (diffIndex !== -1) return null;
      diffIndex = i;
    }
  }

  if (diffIndex === -1) return null;
  const from = prevTokens[diffIndex] ?? "";
  const to = nextTokens[diffIndex] ?? "";
  if (!NUMBER_TOKEN_RE.test(from) || !NUMBER_TOKEN_RE.test(to) || from === to) {
    return null;
  }

const NON_UNIT_STOPWORDS = new Set([
  "a", "an", "and", "at", "after", "before", "by", "every", "for", "from",
  "in", "into", "of", "on", "or", "per", "since", "the", "through", "to",
  "until", "with", "within",
]);

  const nextWord = prevTokens[diffIndex + 1];
  const unit =
    nextWord &&
    /^[a-zA-Z%]+$/.test(nextWord) &&
    nextWord === nextTokens[diffIndex + 1] &&
    !NON_UNIT_STOPWORDS.has(nextWord.toLowerCase())
      ? nextWord
      : null;

  return { from, to, unit };
}

export function propagateGoalTitleEdit(
  previousTitle: string,
  nextTitle: string,
  text: string,
): string {
  if (!text.trim()) return text;
  const correction = detectTitleNumberCorrection(previousTitle, nextTitle);
  if (!correction || !correction.unit) return text;

  const escapedFrom = escapeRegExp(correction.from);
  const escapedUnit = escapeRegExp(correction.unit);
  const withUnitRe = new RegExp(`\\b${escapedFrom}(\\s+${escapedUnit})\\b`, "gi");
  return text.replace(withUnitRe, `${correction.to}$1`);
}
