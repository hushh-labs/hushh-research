import { describe, expect, it } from "vitest";

import {
  findMathExpressions,
  isSafeInlineMathExpression,
  splitMarkdownCollapsibles,
} from "@/lib/agent/markdown-extensions";

describe("markdown-extensions", () => {
  it("never misparses currency pairs as inline math", () => {
    const flightLine =
      "The cheapest nonstop is TAP at $842.60 round trip, and United's one-stop through Newark is $796.10.";
    expect(findMathExpressions(flightLine)).toEqual([]);
    expect(findMathExpressions("Between $10 and $20 per month.")).toEqual([]);
    expect(findMathExpressions("Paid $1,200.50 ($600.25 each).")).toEqual([]);
    expect(isSafeInlineMathExpression("842.60")).toBe(false);
    expect(isSafeInlineMathExpression("842.60 round trip, and United is ")).toBe(false);
  });

  it("detects valid inline and display math expressions", () => {
    const inline = findMathExpressions("Energy is $E = mc^2$ and drift is $\\mu = 0.08$.");
    expect(inline).toHaveLength(2);
    expect(inline[0]).toMatchObject({ expr: "E = mc^2", display: false });
    expect(inline[1]).toMatchObject({ expr: "\\mu = 0.08", display: false });

    const block = findMathExpressions("$$\\sum_{i=1}^{n} w_i r_i$$");
    expect(block).toHaveLength(1);
    expect(block[0]).toMatchObject({ expr: "\\sum_{i=1}^{n} w_i r_i", display: true });
  });

  it("splits :::details and allowlisted <details> blocks safely while ignoring fenced code", () => {
    const md = [
      "Intro paragraph.",
      "",
      ":::details Build logs",
      "- Step 1",
      "- Step 2",
      ":::",
      "",
      "<details><summary>Trace <script>alert(1)</script></summary>",
      "Safe **markdown** body.",
      "</details>",
      "",
      "```markdown",
      ":::details Inside code fence",
      "Not split",
      ":::",
      "```",
    ].join("\n");

    const segments = splitMarkdownCollapsibles(md);
    expect(segments).toHaveLength(4);
    expect(segments[0]).toEqual({ type: "markdown", content: "Intro paragraph." });
    expect(segments[1]).toEqual({
      type: "details",
      summary: "Build logs",
      body: "- Step 1\n- Step 2",
      defaultOpen: false,
    });
    expect(segments[2]).toEqual({
      type: "details",
      summary: "Trace alert(1)",
      body: "Safe **markdown** body.",
      defaultOpen: false,
    });
    expect(segments[3]?.type).toBe("markdown");
    expect(segments[3]?.type === "markdown" && segments[3].content).toContain(":::details Inside code fence");
  });
});
