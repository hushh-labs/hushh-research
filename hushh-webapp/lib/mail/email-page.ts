/**
 * An email as its sender formatted it, made into a page for the sandboxed frame in
 * `mail-email-frame.tsx`. The frame runs no scripts and its content policy lets it fetch nothing,
 * or HTTPS pictures once the owner asks for them; what is removed here is a second lock, not the only one.
 */

const DISCARDED =
  "script,noscript,template,iframe,frame,frameset,object,embed,applet,base,meta,link,title,audio,video,svg,math,input,button,select,textarea";
const QUOTED = ".gmail_quote,.gmail_quote_container,blockquote[type=cite]";
/** What makes an email more than words. Without any of it, the app's own text view reads better. */
const FORMATTED = "table,img,style,b,strong,i,em,u,h1,h2,h3,h4,h5,h6,ul,ol,hr,[bgcolor],[style*=background],[style*=font-weight]";

/** A picture in the sender's styles. Fonts and style sheets are never fetched, so they do not count. */
const STYLED_PICTURE = /url\(\s*(['"]|&quot;)?\s*(https:)?\/\//i;
const NOT_PICTURES = /@import[^;]*;|@font-face\s*\{[^}]*\}/gi;

const head = (pictures: boolean) => [
  `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src ${pictures ? "https: " : ""}data:; form-action 'none'; base-uri 'none'">`,
  '<meta name="referrer" content="no-referrer">',
  // The sender's own styles come later and win, except for the height the frame is measured by.
  "<style>html,body{height:auto!important;min-height:0!important}",
  "body{margin:12px;background:#fff;color:#1f1f1f;font:14px/1.5 Arial,Helvetica,sans-serif;overflow-wrap:break-word}</style>",
].join("");

export type EmailPage = {
  /** The whole document for the frame's `srcdoc`. */
  document: string;
  /** Whether the sender's mail app marked the history it quoted, so it can be folded. */
  quotes: boolean;
  /** Whether it has pictures on the sender's server. Fetching one can tell the sender it was opened. */
  pictures: boolean;
};

/** A picture nobody can see only tells the sender that the email was opened. */
function isTracker(image: Element): boolean {
  const small = (value: string | null) => value !== null && /^\s*[01](px)?\s*$/.test(value);
  const style = image.getAttribute("style") ?? "";
  return (
    (small(image.getAttribute("width")) && small(image.getAttribute("height"))) ||
    /display\s*:\s*none|visibility\s*:\s*hidden/i.test(style) ||
    (/(^|[;\s])width\s*:\s*[01](px)?\s*(;|!|$)/i.test(style) && /(^|[;\s])height\s*:\s*[01](px)?\s*(;|!|$)/i.test(style))
  );
}

/** The page for one email, or null when it is only words. `show` adds the history it quotes, or its pictures. */
export function emailPage(html: string, show: { quoted: boolean; pictures: boolean }): EmailPage | null {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  const { body } = parsed;
  parsed.querySelectorAll(DISCARDED).forEach((node) => node.remove());
  const quotes = body.querySelector(QUOTED) !== null;
  if (!show.quoted) body.querySelectorAll(QUOTED).forEach((node) => node.remove());

  body.querySelectorAll("img").forEach((image) => {
    if (isTracker(image)) return image.remove();
    const source = (image.getAttribute("src") ?? "").trim().replace(/^(http:)?\/\//i, "https://");
    if (/^(https:\/\/|data:image\/)/i.test(source)) return image.setAttribute("src", source);
    // ponytail: a picture inside the email (cid:) shows its description; it is still in the file list. Read it from Gmail if people miss it.
    image.replaceWith(image.getAttribute("alt") ?? "");
  });
  if (!body.querySelector(FORMATTED) && !parsed.head.querySelector("style")) return null;

  parsed.querySelectorAll("*").forEach((node) => {
    for (const { name } of Array.from(node.attributes)) if (/^on/i.test(name)) node.removeAttribute(name);
  });
  body.querySelectorAll("a,area").forEach((link) => {
    const href = (link.getAttribute("href") ?? "").trim().replace(/^\/\//, "https://");
    if (/^(https?:\/\/|mailto:|tel:)/i.test(href)) link.setAttribute("href", href);
    else link.removeAttribute("href");
    link.setAttribute("target", "_blank");
    link.setAttribute("rel", "noopener noreferrer");
  });
  const remote = Array.from(body.querySelectorAll('img[src^="https:" i],[srcset],[background]'));
  const pictures = remote.length > 0 || STYLED_PICTURE.test(parsed.documentElement.outerHTML.replace(NOT_PICTURES, ""));
  // The policy already blocks them; this shows their descriptions in place of broken pictures.
  if (!show.pictures) remote.forEach((node) => {
    if (node.matches("img")) node.replaceWith(node.getAttribute("alt") ?? "");
    else ["srcset", "background"].forEach((name) => node.removeAttribute(name));
  });
  parsed.head.insertAdjacentHTML("afterbegin", head(show.pictures));
  return { document: `<!DOCTYPE html>${parsed.documentElement.outerHTML}`, quotes, pictures };
}
