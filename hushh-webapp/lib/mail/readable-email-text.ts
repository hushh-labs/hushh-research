/**
 * An email as a person reads it. Newsletters and receipts are mostly tracking links, and showing
 * them whole buries the words. A link that carries a label keeps the label, a link on a line of its
 * own is dropped, and any other link shows only the site it goes to. Nothing else is changed, and
 * the original text is what the sender wrote: this is only how it is shown.
 */
const MARKDOWN_LINK = /\[([^\]\n]{1,300})\]\((?:https?:\/\/|mailto:)[^)\s]+\)/g;
const ANGLE_LINK = /<(https?:\/\/[^>\s]+)>/g;
const BARE_LINK = /https?:\/\/[^\s<>[\]()]+/g;
const TRAILING_PUNCTUATION = /[.,;:!?]+$/;

function site(link: string): string {
  try {
    return new URL(link.replace(TRAILING_PUNCTUATION, "")).hostname.replace(/^www\./, "");
  } catch {
    return "link";
  }
}

export function readableEmailText(text: string): string {
  const lines: string[] = [];
  for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
    const labelled = raw.replace(MARKDOWN_LINK, "$1");
    const bare = labelled.trim().replace(ANGLE_LINK, "$1");
    // A line that is only a link says nothing the label above it does not.
    if (/^https?:\/\/\S+$/.test(bare)) continue;
    lines.push(
      labelled
        .replace(ANGLE_LINK, (_match, link: string) => site(link))
        .replace(BARE_LINK, (link) => site(link) + (link.match(TRAILING_PUNCTUATION)?.[0] ?? ""))
        .replace(/[ \t]+$/g, ""),
    );
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
