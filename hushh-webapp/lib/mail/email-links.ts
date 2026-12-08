/**
 * The links inside an email, as a person should see them. A sender's link is often a long tracking
 * address; shown whole it wraps letter by letter and cannot be read or tapped. Each link becomes one
 * short, readable label that goes to the full address, and nothing else in the text is changed.
 * Only web and mail addresses become links: any other scheme stays plain text.
 */
export type EmailTextPart =
  | { kind: "text"; text: string; start: number; end: number }
  | { kind: "link"; label: string; href: string; host: string; start: number; end: number };

/** A readable label stays under this many characters, then ends in an ellipsis. */
const LABEL_LIMIT = 40;

const LINK =
  /\[([^\]\n]{1,300})\]\(((?:https?:\/\/|mailto:)[^)\s]+)\)|<((?:https?:\/\/|mailto:)[^>\s]+)>|(https?:\/\/[^\s<>"'[\]]+|\bwww\.[^\s<>"'[\]]+)/gi;
const CLOSING = ".,;:!?'\"";

function trimmed(url: string): string {
  let end = url.length;
  for (;;) {
    const last = url[end - 1];
    if (last && CLOSING.includes(last)) end -= 1;
    else if (last === ")" && countOf(url, end, ")") > countOf(url, end, "(")) end -= 1;
    else break;
  }
  return url.slice(0, end);
}

function countOf(text: string, end: number, char: string): number {
  let count = 0;
  for (let index = 0; index < end; index += 1) if (text[index] === char) count += 1;
  return count;
}

function parse(address: string): URL | null {
  try {
    const url = new URL(/^www\./i.test(address) ? `https://${address}` : address);
    if (url.protocol !== "http:" && url.protocol !== "https:" && url.protocol !== "mailto:") return null;
    if (url.protocol !== "mailto:" && !url.hostname.includes(".")) return null;
    return url;
  } catch {
    return null;
  }
}

/** `host/path` without the scheme, `www.` or tracking query, ended with an ellipsis when long. */
export function linkLabel(address: string): string {
  const url = parse(address);
  if (!url) return address;
  if (url.protocol === "mailto:") return decodeURIComponent(url.pathname) || address;
  const host = url.hostname.replace(/^www\./, "");
  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
  let shown = host + safeDecode(path);
  const withQuery = shown + safeDecode(url.search);
  if (url.search && withQuery.length <= LABEL_LIMIT) shown = withQuery;
  return shown.length > LABEL_LIMIT ? `${shown.slice(0, LABEL_LIMIT - 1).replace(/[/.\-_?=&]+$/, "")}…` : shown;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** The text split into plain runs and links, in order, with where each one sits in the text. */
export function emailTextParts(text: string): EmailTextPart[] {
  const parts: EmailTextPart[] = [];
  let from = 0;
  const push = (start: number, end: number, link?: { label: string; address: string }) => {
    if (end <= start && !link) return;
    if (!link) {
      parts.push({ kind: "text", text: text.slice(start, end), start, end });
      return;
    }
    const url = parse(link.address);
    if (!url) {
      parts.push({ kind: "text", text: text.slice(start, end), start, end });
      return;
    }
    parts.push({
      kind: "link",
      label: link.label,
      href: url.href,
      host: url.protocol === "mailto:" ? "" : url.hostname.replace(/^www\./, ""),
      start,
      end,
    });
  };
  for (const match of text.matchAll(LINK)) {
    const start = match.index ?? 0;
    if (start < from) continue;
    let end = start + match[0].length;
    let link: { label: string; address: string };
    if (match[2]) {
      // A label that is itself an address gets the same short form as any other address.
      const label = (match[1] ?? "").trim();
      link = { label: /^(?:https?:\/\/|www\.)/i.test(label) ? linkLabel(label) : label, address: match[2] };
    } else if (match[3]) {
      link = { label: linkLabel(match[3]), address: match[3] };
    } else {
      const address = trimmed(match[4] ?? "");
      end = start + address.length;
      link = { label: linkLabel(address), address };
    }
    if (!parse(link.address)) continue;
    push(from, start);
    push(start, end, link);
    from = end;
  }
  push(from, text.length);
  return parts;
}
