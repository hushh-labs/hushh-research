/** Check concrete dates, never guess a date from free-form intent or locale. */
function possible(year: number, month: number, day: number) {
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return year > 0 && month >= 1 && month <= 12 && day >= 1 &&
    day <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
}

const months = "january february march april may june july august september october november december".split(" ");
const names = months.map(m => m.length === 3 ? m : m.slice(0, 3) + "(?:" + m.slice(3) + ")?").join("|");
const day = "(\\d{1,2})(?:st|nd|rd|th)?";
const named = new RegExp("\\b(?:(" + names + ")\\.?\\s+" + day + "|" + day +
  "\\s+(?:of\\s+)?(" + names + ")\\.?)(?:,?\\s+(\\d{4}))?\\b", "gi");

// Phone and reference numbers use the same digits and dashes. A date stands alone and has a real year.
const alone = (pattern: string) => new RegExp("(?<![\\w+]|\\d[-/ .])" + pattern + "(?!\\w|[-/.]\\d| \\d{3})", "g");
const yearFirst = alone("([12]\\d{3})[-/](\\d{1,2})[-/](\\d{1,2})");
const yearLast = alone("(\\d{1,2})[/-](\\d{1,2})[/-]([12]\\d{3})");

function impossible(line: string) {
  for (const [, y, m, d] of line.matchAll(yearFirst)) {
    if (!possible(Number(y), Number(m), Number(d))) return true;
  }
  for (const [, a, b, y] of line.matchAll(yearLast)) {
    if (Number(a) > 31 && Number(b) > 31) continue;
    if (!possible(Number(y), Number(a), Number(b)) && !possible(Number(y), Number(b), Number(a))) return true;
  }
  for (const match of line.matchAll(named)) {
    const [text, m, d, d2, m2, y] = match;
    // "In March 50 people joined" counts people. It names no day.
    if (!y && Number(d ?? d2) > 31 && /^\s+[a-z]/i.test(line.slice(match.index + text.length))) continue;
    const month = months.findIndex(name => name.startsWith((m ?? m2)!.toLowerCase())) + 1;
    // Feb 29 without a year is a valid recurring date.
    if (!possible(Number(y ?? 2000), month, Number(d ?? d2))) return true;
  }
  return false;
}

export const INVALID_MEMORY_DATE = "One couldn't save that change. Check the day, month and year and try again with a valid date.";

export function addsInvalidMemoryDate(previous: string, proposed: string) {
  const existing = new Set(previous.split("\n").map(line => line.trim()));
  let fenced = false;
  for (const raw of proposed.split("\n")) {
    const line = raw.trim();
    if (/^(?:```|~~~)/.test(line)) fenced = !fenced;
    else if (!fenced && line && !existing.has(line) && !/^(?:<!--|#|>)/.test(line) && impossible(line)) return true;
  }
  return false;
}
