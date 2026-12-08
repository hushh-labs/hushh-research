import { describe, expect, it } from "vitest";

import { emailTextParts, linkLabel } from "@/lib/mail/email-links";

const HDFC =
  "https://pehchaan-dr.hdfc.bank.in:443/kycengine/ekyc?jid=uQNa8EWuOIX0iKC1MHzJGA7/01jcXLbmjHTV1hThBy9A9f7mU3JZS03RMR5K/POweI9u7ezDF9Le1r4SMfgYYIjCxmjnvzKHFfyTJ69fG26bK7vv3AS7Ru8JSrRlyhUUq6TBOkPc8+RPHiloI5sJC6RlhBTVG2exFn6xGQ2l78h8QYQASeCnI1pi5xE2ZqrhHW97aRKevgxd33pTk4PXChiCuQ5c0EM9VTitq74C2PrHQ18bdj6/Aa8R5Us7FKG+Tf3BhOO7ez9TWSz5y4B3/F8DnW2OSYIp6rNTICOrQbLvpaXt3gRuCsnEFzNMyza9CDaP6kABoW+pVbaPvtxPZGhfU5GakqcKVE9U6doQnhCCBAieJjbuvDk6hswidaYMH6tKOw3REZstVR58AmUE52N1XS8yj7Fk3vXLTXvT4SI=";

const links = (text: string) => emailTextParts(text).filter((part) => part.kind === "link");

describe("the label of a link", () => {
  it("is the site and the page, without the scheme, www, port or tracking query", () => {
    expect(linkLabel(HDFC)).toBe("pehchaan-dr.hdfc.bank.in/kycengine/ekyc");
    expect(linkLabel("https://www.thefirstlabs.live/careers/fed-2026")).toBe("thefirstlabs.live/careers/fed-2026");
    expect(linkLabel("https://example.test/")).toBe("example.test");
  });

  it("keeps a short query and drops one that would make the label long", () => {
    expect(linkLabel("https://example.test/go?code=FED-26")).toBe("example.test/go?code=FED-26");
    expect(linkLabel("https://thefirstlabs.live/assessment?code=FED-2026")).toBe("thefirstlabs.live/assessment");
  });

  it("ends a long page in an ellipsis instead of running on", () => {
    const label = linkLabel("https://track.example.test/click/very/long/path/that/never/ends/and/ends");
    expect(label.length).toBeLessThanOrEqual(40);
    expect(label.endsWith("…")).toBe(true);
  });
});

describe("the links in an email", () => {
  it("finds a bare link, keeps the full address and leaves the words around it alone", () => {
    const text = `Click on the link below to proceed:\n\n${HDFC}\n\nWarm regards,`;
    const parts = emailTextParts(text);
    expect(parts.map((part) => part.kind)).toEqual(["text", "link", "text"]);
    const link = parts[1];
    expect(link.kind === "link" && link.href).toBe(new URL(HDFC).href);
    expect(parts.map((part) => (part.kind === "text" ? part.text : "")).join("")).toBe(
      "Click on the link below to proceed:\n\n\n\nWarm regards,",
    );
  });

  it("does not take the full stop, comma or bracket after a link as part of it", () => {
    expect(links("See https://example.test/a. Then https://example.test/b, and (https://example.test/c).").map((part) => part.kind === "link" && part.href)).toEqual([
      "https://example.test/a",
      "https://example.test/b",
      "https://example.test/c",
    ]);
  });

  it("reads a labelled link and an angle link, and adds https to a bare www address", () => {
    const found = links("[Read it](https://news.example.test/e?q=1) <https://pay.example.test/r> www.example.test/offer");
    expect(found.map((part) => part.kind === "link" && [part.label, part.href])).toEqual([
      ["Read it", "https://news.example.test/e?q=1"],
      ["pay.example.test/r", "https://pay.example.test/r"],
      ["example.test/offer", "https://www.example.test/offer"],
    ]);
  });

  it("makes a mail address a link and never another scheme", () => {
    expect(links("[Write to us](mailto:help@example.test)").map((part) => part.kind === "link" && part.href)).toEqual(["mailto:help@example.test"]);
    expect(links("javascript:alert(1) and [x](javascript:alert(1)) and data:text/html,hi")).toEqual([]);
  });

  it("gives a link the exact place it holds in the text, so a quote can be marked around it", () => {
    const text = `Pay at ${HDFC} today`;
    const link = emailTextParts(text).find((part) => part.kind === "link")!;
    expect(text.slice(link.start, link.end)).toBe(HDFC);
  });
});
