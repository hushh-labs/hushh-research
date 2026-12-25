import { createRoot } from "react-dom/client";

import { MailThread } from "@/components/gmail/mail-thread";
import mailStyles from "@/components/gmail/mail-workspace.module.css";
import { MailFollowupsService, type MailConversationPage } from "@/lib/services/mail-followups-service";

const box = { account: "a", connection: "slot-a", address: "sam@example.test" };
const long = "Please check the lease terms with the building team, then send the signed copy back before the move. ".repeat(6);
const email = (n: number, over: Partial<MailConversationPage["items"][number]> = {}) => ({
  source: `m${n}`, sender: n % 2 ? "Daniel Okafor" : "Sam Rivera", to: n % 2 ? "sam@example.test" : "daniel@example.test",
  received_at: `2026-11-${String(n).padStart(2, "0")}T10:00:00Z`, subject: "Re: Lease terms for the second floor",
  body: `${long}\n\nThanks,\n${n % 2 ? "Daniel" : "Sam"}`, body_truncated: false, files: [] as string[], ...over,
});
const newest = (n: number) => email(n, {
  files: ["Lease for the second floor, signed by both parties, final.pdf"],
  body: "Hi Sam,\n\nThe signed copy is attached. https://example.test/a/very/long/address/that/should/never/widen/the/page\n\nThanks,\nDaniel\n\nOn Thu, 6 Nov, Sam Rivera wrote:\n> Could you send the signed copy?",
});
/** The sender's server. Only the agent may ask it for anything. */
const sender = "https://img.fern.test";
const painted = (width: number, height: number, color: string) => {
  const canvas = Object.assign(document.createElement("canvas"), { width, height });
  const brush = canvas.getContext("2d")!;
  brush.fillStyle = color;
  brush.fillRect(0, 0, width, height);
  return canvas.toDataURL("image/png");
};
/** A newsletter as they are written: a table 600px wide, with colours, a button and a picture. */
const formatted = `<style>@media all{.hero{background-image:url('//img.fern.test/hero(1).png')}} .unused{background:url(${sender}/opened.png)}
  body{background:URL(${sender}/page.png)} ul{list-style-image:url(${sender}/bullet.png)} .button{background:#0b5c4a;color:#fff;padding:14px 40px;border-radius:6px;text-decoration:none}</style>
  <script>document.body.dataset.ran = "yes"</script>
  <table width="600" align="center" cellpadding="0" cellspacing="0" bgcolor="#e8f1ee"><tr><td><img src="${sender}/top.png?u=1" width="600" height="120" alt="Fern Coffee"></td></tr>
  <tr><td><img src="${sender}/tall.png" alt="A cup of coffee"><img src="${sender}/gone.png" alt="Not found"></td></tr>
  <tr><td class="hero" align="center" style="padding:32px;"><h1 id="title">Your card is ready</h1><p>${long}</p><a class="button" href="https://example.test/card">See your card</a></td></tr></table>`;
const pages: Record<string, MailConversationPage> = {
  "one email": { truncated: false, earlier: [], items: [newest(1)] },
  "formatted": { truncated: false, earlier: [], items: [email(1, { html: formatted })] },
  "formatted reply": { truncated: false, earlier: [], items: [email(1, {
    body: "New words\n\nOn Thu, 6 Nov, Sam wrote:\n> Old words",
    html: `<h1>New words</h1><div style="height:300px"></div><div class="gmail_quote">On Thu, 6 Nov, Sam wrote:<blockquote style="height:200px">Old words</blockquote></div>`,
  })] },
  "hostile": { truncated: false, earlier: [], items: [email(1, { html: `<style>@page{background-image:url(${sender}/print.png)}
    @page :first{background-image:url(${sender}/print.png)} @namespace q "http://www.w3.org/1999/xhtml"; q|div{background-image:url(${sender}/named.png)}
    ${"@media all{".repeat(5000)}p{color:red}${"}".repeat(5000)}</style>
    <img src="${sender}/top.png" alt="Fern Coffee">${`<div style="background-image:url(${sender}/huge.png)">Hi</div>`.repeat(400)}` })] },
  "sized by the window": { truncated: false, earlier: [], items: [email(1, { html: '<table style="height:100vh"><tr><td>Hi</td></tr></table>' })] },
  "short": { truncated: false, earlier: [], items: [email(1), email(2, { body: "", unreadable: true }), newest(3)] },
  "long": {
    truncated: true, items: [...Array.from({ length: 9 }, (_, i) => email(i + 6)), newest(15)],
    earlier: Array.from({ length: 5 }, (_, i) => {
      const { source, sender, received_at, subject } = email(i + 1);
      return { source, sender, received_at, subject, preview: long.slice(0, 180) };
    }),
  },
};
const asked = new URLSearchParams(location.search);
const state = asked.get("state") ?? "short";
const count = Number(asked.get("count")) || undefined;
const newestSource = pages[state]?.items.at(-1)?.source;
MailFollowupsService.conversation = async () => {
  // Held until the test has measured what is on screen.
  if (asked.has("held")) await new Promise<void>((resolve) => Object.assign(window, { finishLoading: resolve }));
  if (state === "loading") return new Promise(() => {});
  if (state === "failed") throw new Error("offline");
  return pages[state]!;
};
MailFollowupsService.open = async (_box, source) => {
  if (source === "m2") throw new Error("offline");
  return email(Number(source.slice(1)));
};

MailFollowupsService.images = async (urls, arrived) => {
  Object.assign(window, { askedFor: urls });
  setTimeout(() => arrived(Object.fromEntries(urls.filter((url) => !url.endsWith("gone.png")).map((url) => [url,
    url.includes("huge") ? `data:image/png;base64,${"A".repeat(4_000_000)}` : url.includes("opened") || url.includes("bullet") ? "" : url.includes("top") ? painted(600, 120, "#0b5c4a") : url.includes("tall") ? painted(300, 400, "#c98a3d") : painted(8, 8, "#f4ead9")]))), 300);
};

createRoot(document.getElementById("root")!).render(
  // The app scrolls inside its own root, never the page body.
  <div data-app-scroll-root style={{ height: "100dvh", overflowY: "auto" }}>
  <main className={mailStyles.typography} style={{ maxWidth: 760, margin: "0 auto", padding: 16 }}>
    <MailThread box={box} source={asked.has("held") ? newestSource! : "m1"} count={count} subject="Lease terms for the second floor" sender="Daniel Okafor"
      receivedAt="2026-11-01T10:00:00Z" marked={asked.has("held") || state === "one email" ? null : "m1"} onReply={() => undefined} />
  </main>
  </div>,
);
