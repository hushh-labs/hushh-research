import { textWidth, type Weight } from './textWidth';

export interface TextPiece {
  text: string;
  /** Where the piece starts in its line, and how wide it is, at 14px. */
  start: number;
  width: number;
}

const kept = new Map<string, readonly TextPiece[]>();

/**
 * Cuts a line into pieces of two or three letters. A piece this short can turn as one and still
 * follows a curve to a fifth of a pixel. The letters stand exactly where they stand in the whole line.
 */
export function textPieces(text: string, weight: Weight, spacing: number, isMeasurable: boolean) {
  const name = `${weight}|${text}`;
  const known = kept.get(name);
  if (known) return known;

  const letters = Array.from(text);
  const pieces: TextPiece[] = [];
  let start = 0;
  let piece = '';
  for (let i = 0; i < letters.length; i += 1) {
    const letter = letters[i] ?? '';
    const end = textWidth(letters.slice(0, i + 1).join(''), weight) + spacing * (i + 1);
    // A piece never begins or ends with a space, because a drawing leaves those out.
    if (letter === ' ' && !piece) start = end;
    else piece += letter;
    if (!piece || letter === ' ') continue;
    if (end - start < 13 && i < letters.length - 1) continue;
    pieces.push({ text: piece, start, width: end - start });
    start = end;
    piece = '';
  }
  // Widths of another font are never kept.
  if (isMeasurable) kept.set(name, pieces);
  return pieces;
}
