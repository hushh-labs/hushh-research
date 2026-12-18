/** Same rule as the agent's scanner: first line with the query or all its words. */
const MAX_LINE = 160;

function words(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(" ")
    .filter(Boolean);
}

export function matchedLine(text: string, query: string): string | null {
  const needle = query.trim().toLowerCase();
  const tokens = words(needle);
  if (!needle || !tokens.length) return null;
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const lowered = line.toLowerCase();
    let at = lowered.indexOf(needle);
    if (at < 0) {
      if (!tokens.every((token) => lowered.includes(token))) continue;
      at = lowered.indexOf(tokens[0]!);
    }
    if (line.length <= MAX_LINE) return line;
    const start = Math.max(0, Math.min(at - 60, line.length - MAX_LINE));
    const prefix = start > 0 ? "…" : "";
    const suffix = start + MAX_LINE < line.length ? "…" : "";
    return `${prefix}${line.slice(start, start + MAX_LINE)}${suffix}`;
  }
  return null;
}
