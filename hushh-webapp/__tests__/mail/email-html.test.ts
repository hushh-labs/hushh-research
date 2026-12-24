import { describe, expect, it } from "vitest";
import cases from "../../../consent-protocol/tests/fixtures/gmail_owner_html_cases.json";
import { deliverableEmailHtml, emailHtmlToText } from "@/lib/mail/email-html";
import { richEmailHtmlFromMarkdown } from "@/components/agent/email-rich-text";

describe("deliverableEmailHtml", () => {
  it.each(cases)("$name", ({ html, delivered, text }) => {
    expect(deliverableEmailHtml(html)).toBe(delivered);
    expect(deliverableEmailHtml(delivered)).toBe(delivered);
    expect(emailHtmlToText(html)).toBe(text);
  });

  it("keeps every block and style One writes", () => {
    const html = richEmailHtmlFromMarkdown("# T\n\n- a\n- b\n\n> q\n\n:::center\nmid\n:::\n\n**b** and _i_");
    expect(deliverableEmailHtml(html)).toBe(html);
  });
});
