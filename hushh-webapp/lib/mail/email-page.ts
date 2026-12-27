/**
 * An email as its sender formatted it, made into a page for the sandboxed frame in
 * `mail-email-frame.tsx`. The frame runs no scripts and its content policy lets it fetch nothing at
 * all: the owner's agent fetches the pictures, so the sender never sees the owner's device; what is removed here is a second lock, not the only one.
 */

const DISCARDED =
  "script,noscript,template,iframe,frame,frameset,object,embed,applet,base,meta,link,title,audio,video,svg,math,input,button,select,textarea";
const QUOTED = ".gmail_quote,.gmail_quote_container,blockquote[type=cite]";
/** What makes an email more than words. Without any of it, the app's own text view reads better. */
const FORMATTED = "table,img,style,b,strong,i,em,u,h1,h2,h3,h4,h5,h6,ul,ol,hr,[bgcolor],[style*=background],[style*=font-weight]";

const HEAD = [
  `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'">`,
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
};

/** The address of a picture on the sender's server, or null for anything else. */
export function remote(address: string | null | undefined): string | null {
  const url = (address ?? "").trim().replace(/^(http:)?\/\//i, "https://");
  if (!/^https:\/\//i.test(url) || !URL.canParse(url)) return null;
  const { href } = new URL(url);
  return href.length <= 4000 ? href : null;
}

/** A picture nobody can see only tells the sender that the email was opened. */
export function isTracker(image: Element): boolean {
  const { style } = image as HTMLElement;
  const dot = (value: string | null) => /^\s*[01](px)?\s*$/i.test(value ?? "");
  // As in a browser, the sender's style wins over the attribute.
  const side = (name: string) => {
    const styled = style.getPropertyValue(name);
    return styled && styled !== "auto" ? styled : image.getAttribute(name);
  };
  const [width, height] = [side("width"), side("height")];
  const grows = ["min-width", "min-height"].some((name) => /[1-9]/.test(style.getPropertyValue(name)) && !dot(style.getPropertyValue(name)));
  return (
    (dot(width) && dot(height)) ||
    // With one side named, a picture keeps its own shape: a dot. A box with a backdrop does not.
    (image.matches("img") && !grows && ((dot(width) && !height) || (dot(height) && !width))) ||
    style.display === "none" || style.visibility === "hidden" || (style.opacity !== "" && Number.parseFloat(style.opacity) === 0)
  );
}

/** The page for one email, or null when it is only words. `quoted` keeps the history it quotes. */
export function emailPage(html: string, quoted: boolean): EmailPage | null {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  const { body } = parsed;
  parsed.querySelectorAll(DISCARDED).forEach((node) => node.remove());
  const quotes = body.querySelector(QUOTED) !== null;
  if (!quoted) body.querySelectorAll(QUOTED).forEach((node) => node.remove());

  // Named by the sender, these would choose another picture than the one that is fetched.
  body.querySelectorAll("source").forEach((node) => node.remove());
  parsed.querySelectorAll("[data-picture]").forEach((node) => node.removeAttribute("data-picture"));
  parsed.querySelectorAll<HTMLElement>("[background]").forEach((node) => {
    const backdrop = remote(node.getAttribute("background"));
    if (backdrop && !node.style.backgroundImage) node.style.backgroundImage = `url("${backdrop}")`;
    node.removeAttribute("background");
  });
  body.querySelectorAll("img").forEach((image) => {
    if (isTracker(image)) return image.remove();
    image.removeAttribute("srcset");
    const source = remote(image.getAttribute("src"));
    if (source) {
      image.setAttribute("data-picture", source); // `mail-email-frame.tsx` fills it in.
      return image.removeAttribute("src");
    }
    if (/^\s*data:image\//i.test(image.getAttribute("src") ?? "")) return;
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
  parsed.head.insertAdjacentHTML("afterbegin", HEAD);
  return { document: `<!DOCTYPE html>${parsed.documentElement.outerHTML}`, quotes };
}
