import { describe, expect, it } from "vitest";

import { getUnclosedFenceInfo, stabilizeStreamingMarkdown } from "@/lib/agent/streaming-markdown";

describe("stabilizeStreamingMarkdown", () => {
  it("returns completed markdown untouched", () => {
    const completed = [
      "## Flights to Lisbon",
      "",
      "The cheapest nonstop is TAP at **$842.60** round trip, and United is $796.10.",
      "",
      "Compare them: https://example.com/a_b_c?foo=1&bar=2",
      "",
      "```ts",
      "const total = 1 + 2;",
      "```",
    ].join("\n");

    expect(stabilizeStreamingMarkdown(completed)).toBe(completed);
    expect(getUnclosedFenceInfo(completed)).toBeNull();
  });

  it("closes unclosed bold, italic, bold+italic, strikethrough, and inline code", () => {
    expect(stabilizeStreamingMarkdown("Hello **streaming bold")).toBe("Hello **streaming bold**");
    expect(stabilizeStreamingMarkdown("Hello *streaming italic")).toBe("Hello *streaming italic*");
    expect(stabilizeStreamingMarkdown("Hello ***streaming both")).toBe("Hello ***streaming both***");
    expect(stabilizeStreamingMarkdown("Hello ~~old price")).toBe("Hello ~~old price~~");
    expect(stabilizeStreamingMarkdown("Run `npm run typecheck")).toBe("Run `npm run typecheck`");
    expect(stabilizeStreamingMarkdown("Streaming **live update with `inline_code")).toBe(
      "Streaming **live update with `inline_code`**",
    );
    // Dangling empty markers are trimmed instead of flashing raw markers.
    expect(stabilizeStreamingMarkdown("Hello **")).toBe("Hello");
    expect(stabilizeStreamingMarkdown("Run `")).toBe("Run");
  });

  it("shows the label until the entire destination and title arrive", () => {
    const prefix = "See [first](/first) and ";
    const label = "[**second**]";
    const destination = '(https://example.org/a_(b)/c\\)d "title ) here")';
    for (let n = 1; n < destination.length; n += 1) {
      expect(stabilizeStreamingMarkdown(prefix + label + destination.slice(0, n))).toBe(
        prefix + "**second**",
      );
    }
    const complete = prefix + label + destination;
    expect(stabilizeStreamingMarkdown(complete)).toBe(complete);
    expect(stabilizeStreamingMarkdown("_See [a [nested] label](/_path")).toBe("_See a [nested] label_");
    expect(stabilizeStreamingMarkdown("![photo](https://example.org")).toBe("photo");
  });

  it("balances underscore emphasis in nesting order", () => {
    expect(stabilizeStreamingMarkdown("_italic")).toBe("_italic_");
    expect(stabilizeStreamingMarkdown("__bold")).toBe("__bold__");
    expect(stabilizeStreamingMarkdown("__bold_")).toBe("__bold__");
    expect(stabilizeStreamingMarkdown("_italic ")).toBe("_italic_");
    expect(stabilizeStreamingMarkdown("___both")).toBe("___both___");
    expect(stabilizeStreamingMarkdown("**outer _inner")).toBe("**outer _inner_**");
    expect(stabilizeStreamingMarkdown("Hello __")).toBe("Hello");
    expect(stabilizeStreamingMarkdown("[link](/_path) _next")).toBe("[link](/_path) _next_");
  });

  it.each([
    "a_b foo__bar café_été value_ __init__",
    "__bold__ and _italic_ and ___both___",
    "___",
    "https://example.org/_path",
    "\\_escaped \\[literal](url",
    "[literal\\](url",
    "[_private](/docs)",
    "[label](<path)here>) and [next](/_path)",
    "`_value [x](url`",
    "```\n_value [x](url\n```",
    "$\\text{_value [x](url}$",
    "$$\n_value [x](url\n$$",
  ])("preserves literal or complete syntax in %s", (text) => {
    expect(stabilizeStreamingMarkdown(text)).toBe(text);
  });

  it("never misparses list bullets, multiplication, URLs, or currency as unclosed syntax", () => {
    expect(stabilizeStreamingMarkdown("* First bullet item")).toBe("* First bullet item");
    expect(stabilizeStreamingMarkdown("Total is 2 * 3 * 4")).toBe("Total is 2 * 3 * 4");
    expect(stabilizeStreamingMarkdown("Paid $842.60 today")).toBe("Paid $842.60 today");
    expect(stabilizeStreamingMarkdown("See https://example.com/a*b~c")).toBe(
      "See https://example.com/a*b~c",
    );
  });

  it("closes unclosed fenced code blocks while preserving language tags and reporting unclosed info", () => {
    const partial = "```ts\nconst total = plans.reduce((sum, plan) =>";
    expect(stabilizeStreamingMarkdown(partial)).toBe(
      "```ts\nconst total = plans.reduce((sum, plan) =>\n```",
    );
    expect(getUnclosedFenceInfo(partial)).toEqual({
      lang: "ts",
      content: "const total = plans.reduce((sum, plan) =>",
    });

    const partialMermaid = "```mermaid\ngraph TD\n  A[Start] --> B[Next]";
    expect(stabilizeStreamingMarkdown(partialMermaid)).toBe(
      "```mermaid\ngraph TD\n  A[Start] --> B[Next]\n```",
    );
    expect(getUnclosedFenceInfo(partialMermaid)).toEqual({
      lang: "mermaid",
      content: "graph TD\n  A[Start] --> B[Next]",
    });
  });

  it("holds unfinished math back until it closes, and lets go when it was never math", () => {
    expect(stabilizeStreamingMarkdown("Formula:\n\n$$\n\\sum_{i=1}^{n} x_i").trimEnd()).toBe("Formula:");
    expect(stabilizeStreamingMarkdown("So $\\frac{a")).toBe("So");
    const closed = "Formula:\n\n$$\n\\sum_{i=1}^{n} x_i\n$$";
    expect(stabilizeStreamingMarkdown(closed)).toBe(closed);
    // A stray opener must never swallow the rest of the answer.
    const stray = "$$ is a symbol\n\nThe rest of the answer";
    expect(stabilizeStreamingMarkdown(stray)).toBe(stray);
    const strayInline = "Path $\\temp here\nand the next line";
    expect(stabilizeStreamingMarkdown(strayInline)).toBe(strayInline);
  });

  it("completes half-streamed GFM table rows and partial separators", () => {
    const partialRow = [
      "| Plan | Monthly | Annual |",
      "|---|---:|---:|",
      "| Basic | $9 | $90 |",
      "| Pro | $19",
    ].join("\n");

    expect(stabilizeStreamingMarkdown(partialRow)).toBe(
      [
        "| Plan | Monthly | Annual |",
        "|---|---:|---:|",
        "| Basic | $9 | $90 |",
        "| Pro | $19 |  |",
      ].join("\n"),
    );

    const partialSep = "| Plan | Monthly | Annual |\n|---|--";
    expect(stabilizeStreamingMarkdown(partialSep)).toBe(
      "| Plan | Monthly | Annual |\n| --- | --- | --- |",
    );
  });

  it("closes unclosed collapsible details blocks", () => {
    const partialDetails = ":::details Debug trace\nLine 1\nLine 2";
    expect(stabilizeStreamingMarkdown(partialDetails)).toBe(
      ":::details Debug trace\nLine 1\nLine 2\n:::",
    );
  });

  it.each([
    ["a list marker", "Intro:\n\n-"],
    ["a numbered marker", "Intro:\n\n1."],
    ["a heading marker", "Intro:\n\n##"],
    ["a task box", "Intro:\n\n- [ ]"],
    ["a callout name", "Intro:\n\n> [!WARN"],
    ["a section opener", "Intro:\n\n:::det"],
    ["an HTML section opener", "Intro:\n\n<details>\n<summ"],
    ["a fence language", "Intro:\n\n```ba"],
    ["dashes under a paragraph", "Intro:\n--"],
  ])("holds back %s until it is settled", (_name, partial) => {
    expect(stabilizeStreamingMarkdown(partial).trimEnd()).toBe("Intro:");
  });

  it("shows a table from its first header cell and keeps escaped pipes in their cell", () => {
    expect(stabilizeStreamingMarkdown("| Na")).toBe("| Na |\n| --- |");
    expect(stabilizeStreamingMarkdown("| Name | Pri")).toBe("| Name | Pri |\n| --- | --- |");
    expect(stabilizeStreamingMarkdown("| A | B |\n|---|---|\n| a \\| b | **2")).toBe(
      "| A | B |\n|---|---|\n| a \\| b | **2** |",
    );
  });

  it("closes a fence inside the list item or quote that opened it", () => {
    expect(stabilizeStreamingMarkdown("1. Step\n\n   ```bash\n   npm i")).toBe(
      "1. Step\n\n   ```bash\n   npm i\n   ```",
    );
    expect(stabilizeStreamingMarkdown("> ```bash\n> npm i")).toBe("> ```bash\n> npm i\n> ```");
    expect(getUnclosedFenceInfo("1. Step\n\n   ```bash\n   npm i")).toEqual({
      lang: "bash",
      content: "npm i",
    });
  });
});
