import { expect, it } from "vitest";

import { emailPage, isTracker } from "@/lib/mail/email-page";

const page = (html: string, quoted = true) => {
  const made = emailPage(html, quoted);
  return made && new DOMParser().parseFromString(made.document, "text/html");
};

it("leaves an email that is only words to the app's own text view", () => {
  expect(emailPage('<div dir="ltr">Hi Sam,<br>See <a href="https://example.test">this</a>.</div>', true)).toBeNull();
  expect(emailPage("<p>Thanks</p><img src='https://t.test/o.gif' width='1' height='1'>", true)).toBeNull();
});

it("keeps the sender's formatting, pictures and styles", () => {
  const doc = page('<style>td{color:red}</style><table bgcolor="#036"><tr><td><img src="http://a.test/logo.png" alt="Logo"></td></tr></table>')!;
  expect(doc.querySelector("table")!.getAttribute("bgcolor")).toBe("#036");
  expect(doc.documentElement.outerHTML).toContain("td{color:red}");
  expect(doc.querySelector("img")!.getAttribute("data-picture")).toBe("https://a.test/logo.png");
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
  expect(Array.from(doc.querySelectorAll("img"), (image) => image.getAttribute("data-picture"))).toEqual(["https://a.test/line"]);
  expect(doc.body.textContent).toContain("Our logo");
});

it("knows a hidden picture however its sender hides it", () => {
  const hidden = ['width="1"', 'height="0"', 'style="width:1px"', 'style="opacity:0"', 'style="opacity: 0.0; width:20px"', 'width="1" height="1" style="width:auto"', 'width="1" style="height:1px"', 'style="display:none!important"', 'style="visibility:hidden"', 'width="600" style="width:1px"'];
  const shown = ['', 'width="600"', 'width="600" height="1"', 'width="1" height="40"', 'style="opacity:0.5"', 'style="width:100%;height:1px"', 'style="max-width:1px"', 'style="line-height:0" width="600"', 'width="1" style="width:600px"', 'width="0" style="width:100%;max-width:600px"', 'style="width:0;min-width:100%"', 'style="opacity:0;opacity:1"'];
  const kept = (how: string) => page(`<b>Hi</b><img src="https://t.test/1" ${how}>`)!.querySelector("img") !== null;
  expect(hidden.filter(kept)).toEqual([]);
  expect(shown.filter((how) => !kept(how))).toEqual([]);
  const box = document.createElement("div");
  box.setAttribute("style", "height:0;padding-bottom:50%");
  expect(isTracker(box)).toBe(false);
});

it("folds the history the sender's mail app marked", () => {
  const html = '<b>New</b><div class="gmail_quote">On Thu, Sam wrote:<blockquote>Old</blockquote></div>';
  expect(emailPage(html, false)!.quotes).toBe(true);
  expect(page(html, false)!.body.textContent).not.toContain("Old");
  expect(page(html, true)!.body.textContent).toContain("Old");
});

it("leaves nothing in the email that could reach the sender", () => {
  const doc = page(`<picture><source srcset="https://a.test/s"><img src="//a.test/a b.png?u=1" srcset="https://a.test/2x 2x"></picture>
    <img src="data:image/png;base64,AA" data-picture="https://a.test/named"><table background="https://a.test/back"><tr><td>Hi</td></tr></table>`)!;
  expect(doc.head.firstElementChild!.getAttribute("content")).toContain("img-src data:;");
  expect(Array.from(doc.querySelectorAll("[data-picture]"), (node) => node.getAttribute("data-picture"))).toEqual(["https://a.test/a%20b.png?u=1"]);
  expect(doc.querySelector("table")!.style.backgroundImage).toContain("https://a.test/back");
  expect(doc.querySelector("source,[srcset],[background],img[src^=http]")).toBeNull();
});
