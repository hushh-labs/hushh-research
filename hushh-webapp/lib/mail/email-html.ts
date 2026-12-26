/** Inline because Gmail cannot see the app's stylesheet. The delivery cleaner keeps only these. */
export const EMAIL_BLOCK_STYLES = {
  h1: "margin:0 0 18px;font-size:24px;line-height:1.25",
  h2: "margin:0 0 14px;font-size:20px;line-height:1.3",
  h3: "margin:0 0 12px;font-size:16px;line-height:1.4",
  list: "margin:0 0 16px;padding-left:24px",
  listItem: "margin:0 0 8px",
  paragraph: "margin:0 0 16px;line-height:1.6",
  quote: "margin:0 0 16px;padding-left:16px;color:#5f6368",
} as const;

const STYLE_BY_TAG: Record<string, string> = {
  h1: EMAIL_BLOCK_STYLES.h1,
  h2: EMAIL_BLOCK_STYLES.h2,
  h3: EMAIL_BLOCK_STYLES.h3,
  ul: EMAIL_BLOCK_STYLES.list,
  ol: EMAIL_BLOCK_STYLES.list,
  li: EMAIL_BLOCK_STYLES.listItem,
  p: EMAIL_BLOCK_STYLES.paragraph,
  blockquote: EMAIL_BLOCK_STYLES.quote,
};
const INLINE_TAGS: Record<string, string> = { b: "strong", strong: "strong", i: "em", em: "em", u: "u" };
const DISCARDED = "script,style,iframe,object,embed,form,svg,math";
const BLOCKS = "p,div,h1,h2,h3,ul,ol,blockquote";
const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#x27;" };

const escapeText = (value: string) => value.replace(/[&<>"']/g, (character) => ESCAPES[character]!);

function deliverableHref(raw: string | null): string | null {
  const href = (raw ?? "").trim();
  return /^(https?:\/\/[^/?#\s]|mailto:[^?#\s])/i.test(href) && !/[\r\n]/.test(href) && URL.canParse(href)
    ? href
    : null;
}

function deliverable(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return escapeText(node.textContent ?? "");
  if (node.nodeType !== Node.ELEMENT_NODE) return "";
  const element = node as Element;
  if (element.matches(DISCARDED)) return "";
  const inner = Array.from(element.childNodes, deliverable).join("");
  const name = element.tagName.toLowerCase();
  if (name === "br") return "<br>";
  if (name === "a") {
    const href = deliverableHref(element.getAttribute("href"));
    return href ? `<a href="${escapeText(href)}">${inner}</a>` : inner;
  }
  const inline = INLINE_TAGS[name];
  if (inline) return `<${inline}>${inner}</${inline}>`;
  // Browsers write a typed line as a div. Unwrapped, its words would join the line above.
  const tag = name === "div" && !element.querySelector(BLOCKS) ? "p" : name;
  const blockStyle = STYLE_BY_TAG[tag];
  if (!blockStyle) return inner;
  const written = element.getAttribute("style");
  if (!written) return `<${tag}>${inner}</${tag}>`;
  const alignment = tag === "p" ? /text-align:\s*(left|center|right)/i.exec(written)?.[1] : undefined;
  return `<${tag} style="${blockStyle}${alignment ? `;text-align:${alignment.toLowerCase()}` : ""}">${inner}</${tag}>`;
}

/**
 * Email HTML exactly as `sanitize_gmail_owner_html` returns it, so the prepared message can be
 * compared character for character with the reviewed one. Both sides are checked against
 * consent-protocol/tests/fixtures/gmail_owner_html_cases.json.
 */
export function deliverableEmailHtml(html: string): string {
  const { body } = new DOMParser().parseFromString(html, "text/html");
  return Array.from(body.childNodes, deliverable).join("").trim();
}

/** The words of an email's HTML, one line per line and a blank line between paragraphs. */
export function emailHtmlToText(html: string): string {
  const { body } = new DOMParser().parseFromString(deliverableEmailHtml(html), "text/html");
  body.querySelectorAll("br").forEach((node) => node.replaceWith("\n"));
  body.querySelectorAll("li").forEach((node) => {
    const position = Array.from(node.parentElement?.children ?? []).indexOf(node) + 1;
    node.prepend(node.parentElement?.tagName === "OL" ? `${position}. ` : "- ");
    node.append("\n");
  });
  body.querySelectorAll("p,h1,h2,h3,ul,ol,blockquote").forEach((node) => {
    // A pasted list item often wraps its words in a paragraph; its bullet stays on the same line.
    const listed = node.closest("li") !== null;
    node.before(!listed ? "\n\n" : node.tagName === "P" ? "" : "\n");
    node.after(listed ? "\n" : "\n\n");
  });
  return (body.textContent ?? "").replace(/\u00a0/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}
