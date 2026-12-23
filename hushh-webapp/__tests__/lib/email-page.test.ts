import { expect, it } from "vitest";

import { emailPage } from "@/lib/mail/email-page";

const page = (html: string, quoted = true, pictures = true) => {
  const made = emailPage(html, { quoted, pictures });
  return made && new DOMParser().parseFromString(made.document, "text/html");
};

it("leaves an email that is only words to the app's own text view", () => {
  expect(emailPage('<div dir="ltr">Hi Sam,<br>See <a href="https://example.test">this</a>.</div>', { quoted: true, pictures: true })).toBeNull();
  expect(emailPage("<p>Thanks</p><img src='https://t.test/o.gif' width='1' height='1'>", { quoted: true, pictures: true })).toBeNull();
});

it("keeps the sender's formatting, pictures and styles", () => {
  const doc = page('<style>td{color:red}</style><table bgcolor="#036"><tr><td><img src="http://a.test/logo.png" alt="Logo"></td></tr></table>')!;
  expect(doc.querySelector("table")!.getAttribute("bgcolor")).toBe("#036");
  expect(doc.documentElement.outerHTML).toContain("td{color:red}");
  expect(doc.querySelector("img")!.getAttribute("src")).toBe("https://a.test/logo.png");
});

it("puts its content policy before anything the sender wrote, and takes out whatever could act", () => {
  const doc = page(`<head><meta http-equiv="refresh" content="0;url=https://evil.test"><base href="https://evil.test"><style>p{}</style></head>
    <body onload="x()"><script>x()</script><iframe src="https://evil.test"></iframe><form action="https://evil.test"><input name="password"></form>
    <b onclick="x()">Hi</b><a href="javascript:x()">one</a><a href=" https://ok.test " target="_top">two</a><a href="//ok.test/x">three</a></body>`)!;
  expect(doc.head.firstElementChild!.getAttribute("content")).toContain("default-src 'none'");
  expect(doc.querySelector("script,iframe,input,base,meta[http-equiv=refresh],[onload],[onclick]")).toBeNull();
  const [one, two, three] = Array.from(doc.querySelectorAll("a"));
  expect(one!.hasAttribute("href")).toBe(false);
  expect(three!.getAttribute("href")).toBe("https://ok.test/x");
  expect(two!.getAttribute("target")).toBe("_blank");
  expect(two!.getAttribute("rel")).toBe("noopener noreferrer");
});

it("drops pictures nobody can see, and shows the description of one it cannot fetch", () => {
  const doc = page(`<b>Hi</b><img src="https://t.test/1" width="1" height="1"><img src="https://t.test/2" style="display:none">
    <img src="https://t.test/3" style="width:1px;height:1px"><img src="cid:logo" alt="Our logo"><img src="https://a.test/line" width="600" height="1" style="max-width:100%">`)!;
  expect(Array.from(doc.querySelectorAll("img"), (image) => image.getAttribute("src"))).toEqual(["https://a.test/line"]);
  expect(doc.body.textContent).toContain("Our logo");
});

it("folds the history the sender's mail app marked", () => {
  const html = '<b>New</b><div class="gmail_quote">On Thu, Sam wrote:<blockquote>Old</blockquote></div>';
  expect(emailPage(html, { quoted: false, pictures: false })!.quotes).toBe(true);
  expect(page(html, false)!.body.textContent).not.toContain("Old");
  expect(page(html, true)!.body.textContent).toContain("Old");
});

it("fetches nothing until the pictures are asked for", () => {
  const html = `<style>@media all{td{background:url(https://a.test/style)}}</style><table background="https://a.test/attribute"><tr><td style="background:url('https://a.test/inline')">
    <picture><source srcset="https://a.test/source"><img src="https://a.test/logo" srcset="https://a.test/logo2 2x" alt="Logo"></picture><img src="data:image/gif;base64,R0" alt=""></td></tr></table>`;
  const policy = (doc: Document) => doc.head.firstElementChild!.getAttribute("content");
  const off = page(html, true, false)!;
  expect(policy(off)).toContain("img-src data:;");
  expect(off.querySelector("[srcset],[background],img[src^=https]")).toBeNull();
  expect(off.body.textContent).toContain("Logo");
  expect(off.querySelectorAll("img")).toHaveLength(1);
  expect(policy(page(html)!)).toContain("img-src https: data:;");
});

it("knows which emails have pictures to ask for", () => {
  const pictures = (html: string) => emailPage(html, { quoted: true, pictures: false })!.pictures;
  expect(pictures('<b>Hi</b><img src="//a.test/logo">')).toBe(true);
  expect(pictures(`<p style="background:url('https://a.test/x')">Hi</p>`)).toBe(true);
  expect(pictures("<style>p{background:url(https://a.test/x)}</style>Hi")).toBe(true);
  expect(pictures('<b>Hi</b><img src="cid:a"><img src="data:image/gif;base64,R0"><img src="https://t.test/1" width="1" height="1">')).toBe(false);
  expect(pictures("<style>@import url(https://f.test/a);@font-face{src:url(https://f.test/b)}</style>Hi")).toBe(false);
});
