/**
 * Splits an email's readable text into what the sender wrote and the history quoted under it, the
 * way a mail app folds "On Thu, 6 Nov, Akshat wrote:" and the "> " lines beneath it.
 *
 * The cut is conservative. A reply written between the quoted lines (an inline reply) is never hidden:
 * history is split off only when everything after the first marker is quoted history, so nothing the
 * sender wrote can end up behind the fold.
 */

export type SplitEmail = {
  /** What the sender wrote. Never empty: a text that is only history is not split. */
  fresh: string;
  /** The quoted history, with its "> " marks taken off, or null when there is none. */
  quoted: string | null;
};

const ATTRIBUTION_START = /^\s*(?:On|Le|Am|El|Il|Op)\s.{3,200}$/i;
const ATTRIBUTION_END = /(?:wrote|écrit|schrieb|escribió|ha scritto|schreef)\s*:\s*$/i;
const ORIGINAL = /^\s*-{2,}\s*(?:Original Message|Forwarded message|Forwarded Message)\s*-{2,}\s*$/i;
const RULE = /^\s*_{10,}\s*$/;
const OUTLOOK_FROM = /^\s*From:\s+\S.*$/i;
const OUTLOOK_NEXT = /^\s*(?:Sent|Date|To|Subject|Cc):\s/i;
const QUOTE_MARK = /^\s*>/;

function isQuoteLine(line: string): boolean {
  return QUOTE_MARK.test(line);
}

/** True when this line, alone or with the next one, is an attribution such as "On Thu, X wrote:". */
function attributionLength(lines: string[], index: number): number {
  const first = lines[index] ?? "";
  if (!ATTRIBUTION_START.test(first)) return 0;
  if (ATTRIBUTION_END.test(first)) return 1;
  const second = lines[index + 1];
  if (second !== undefined && ATTRIBUTION_END.test(`${first} ${second}`) && second.length < 120) return 2;
  return 0;
}

function outlookHeaderAt(lines: string[], index: number): boolean {
  if (!OUTLOOK_FROM.test(lines[index] ?? "")) return false;
  let found = 0;
  for (let next = index + 1; next < Math.min(lines.length, index + 6); next += 1) {
    if (OUTLOOK_NEXT.test(lines[next] ?? "")) found += 1;
  }
  return found >= 2;
}

function stripMarks(lines: string[]): string {
  return lines
    .map((line) => line.replace(/^(?:\s*>)+ ?/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** The share of non-empty lines from `from` on that are quoted. */
function quotedShare(lines: string[], from: number): number {
  const rest = lines.slice(from).filter((line) => line.trim() !== "");
  if (!rest.length) return 0;
  return rest.filter(isQuoteLine).length / rest.length;
}

export function splitQuotedHistory(text: string): SplitEmail {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    let cut = -1;
    let skip = 0;

    const attribution = attributionLength(lines, index);
    if (attribution > 0) {
      // "On <date>, <name> wrote:" starts history only when what follows is quoted lines.
      const after = index + attribution;
      if (quotedShare(lines, after) >= 0.8 && lines.slice(after).some(isQuoteLine)) {
        cut = index;
        skip = attribution;
      }
    } else if (ORIGINAL.test(line) || RULE.test(line) || outlookHeaderAt(lines, index)) {
      // A forwarded or Outlook-style header: everything below it is the earlier message.
      cut = index;
      skip = ORIGINAL.test(line) || RULE.test(line) ? 1 : 0;
    } else if (isQuoteLine(line) && quotedShare(lines, index) === 1) {
      // A quoted block with no attribution line, with nothing of the sender's own after it.
      cut = index;
    }

    if (cut < 0) continue;
    const fresh = lines.slice(0, cut).join("\n").replace(/\n{3,}/g, "\n\n").trim();
    if (!fresh) return { fresh: text.trim(), quoted: null };
    const quoted = stripMarks(lines.slice(cut + skip));
    return quoted ? { fresh, quoted } : { fresh, quoted: null };
  }
  return { fresh: text.trim(), quoted: null };
}

/** A mail this long is shown as a short summary first, with the whole mail one tap away. */
export const LONG_MAIL_CHARS = 900;
export const LONG_MAIL_LINES = 16;

export function isLongMail(fresh: string): boolean {
  return fresh.length > LONG_MAIL_CHARS || fresh.split("\n").length > LONG_MAIL_LINES;
}
