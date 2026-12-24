/**
 * Whole-word search for the Personal wiki screen: "car" finds "my car",
 * never "career". Several words must all appear somewhere in the same file.
 */
const WORD_RE = /[\p{L}\p{N}\p{M}]+/gu;
const MAX_LINE = 160;
const FILLER = new Set(["a", "an", "the", "is", "are", "was", "and", "of", "to", "in", "on", "at", "my", "i"]);

export type WordSearchSegment = { text: string; hit: boolean };

export function searchWords(value: string): string[] {
  return [...new Set(value.normalize("NFC").toLowerCase().match(WORD_RE) ?? [])];
}

export function meaningfulWords(text: string): string[] {
  return searchWords(text).filter((word) => !FILLER.has(word));
}

export function containsEveryWord(text: string, words: readonly string[]): boolean {
  if (words.length === 0) return true;
  const present = new Set(searchWords(text));
  return words.every((word) => present.has(word));
}

/** Splits a line so the matched words can be drawn highlighted. */
export function highlightWords(line: string, words: readonly string[]): WordSearchSegment[] {
  const wanted = new Set(words);
  const segments: WordSearchSegment[] = [];
  const push = (text: string, hit: boolean) => {
    if (!text) return;
    const last = segments.at(-1);
    if (last && last.hit === hit) last.text += text;
    else segments.push({ text, hit });
  };
  const source = line.normalize("NFC");
  let cursor = 0;
  for (const match of source.matchAll(WORD_RE)) {
    push(source.slice(cursor, match.index), false);
    push(match[0], wanted.has(match[0].toLowerCase()));
    cursor = match.index + match[0].length;
  }
  push(source.slice(cursor), false);
  return segments;
}

function clip(line: string, words: readonly string[]): string {
  if (line.length <= MAX_LINE) return line;
  let at = 0;
  for (const segment of highlightWords(line, words)) {
    if (segment.hit) break;
    at += segment.text.length;
  }
  const start = Math.max(0, Math.min(at - 60, line.length - MAX_LINE));
  const end = start + MAX_LINE;
  return `${start > 0 ? "…" : ""}${line.slice(start, end)}${end < line.length ? "…" : ""}`;
}

/** The line holding the most searched words; the earliest one wins a tie. */
export function bestMatchingLine(text: string, words: readonly string[]): string | null {
  let best: { line: string; score: number } | null = null;
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = raw.replace(/^\s*(?:[-*+]|#{1,6}|>)\s+/, "").replace(/[*_`]{1,3}/g, "").trim();
    if (!line) continue;
    const present = new Set(searchWords(line));
    const score = words.filter((word) => present.has(word)).length;
    if (score > (best?.score ?? 0)) best = { line, score };
  }
  return best ? clip(best.line, words) : null;
}
