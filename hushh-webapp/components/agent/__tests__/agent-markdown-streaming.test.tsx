import { render, screen } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { AgentMarkdown } from "@/components/agent/agent-markdown";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push() {}, replace() {}, prefetch() {} }),
  usePathname: () => "/one",
  useSearchParams: () => new URLSearchParams(),
}));

/** One answer per format, each replayed one character at a time. */
const ANSWERS: Record<string, string> = {
  bold: "Here is **the main point** and more.",
  boldItalic: "Now ***very strong*** text.",
  italicStar: "An *italic word* here.",
  italicUnderscore: "An _italic word_ here.",
  strike: "This is ~~old text~~ gone.",
  code: "Run `npm test` now.",
  doubleTickCode: "Use ``a ` b`` here.",
  boldCode: "**Use `npm test` now** ok.",
  link: "See [the docs](https://example.com/a_b?x=1) now.",
  image: "See ![chart](https://example.com/a.png) now.",
  autolink: "Go to https://example.com/a_b_c now.",
  heading: "# Title\n\nText\n\n## Second\n\nMore\n\n### Third **bold**\n\nEnd",
  hr: "Above\n\n---\n\nBelow",
  bullets: "Intro:\n\n- **First** item\n- Second item\n  - Nested _one_\n  - Nested two\n- Third",
  bulletsStar: "Intro:\n\n* **First** item\n* Second item\n    * Nested",
  ordered: "1. One\n2. Two\n   - Nested\n   - More\n3. Three",
  tasks: "- [ ] Open item\n- [x] Done item\n- [ ] Third",
  quote: "> Quoted **bold** text\n> second line\n\nAfter",
  callNote: "> [!NOTE]\n> This is a note with **bold**.\n\nAfter",
  callWarn: "> [!WARNING] Inline warning text\n\nAfter",
  callTip: "Before\n\n> [!TIP]\n> - one\n> - two\n",
  callImportant: "> [!IMPORTANT]\n> Text",
  table: "Intro\n\n| Name | Price | Change |\n|:---|:---:|---:|\n| **Apple** | $19 | `+2%` |\n| Long _name_ here | $842.60 | [src](https://e.com) |\n\nAfter",
  tableShort: "| A | B |\n|-|-|\n| 1 | 2 |\n",
  tableEscaped: "| A | B |\n|---|---|\n| a \\| b | 2 |\n",
  tableInList: "- Item\n\n  | A | B |\n  |---|---|\n  | 1 | 2 |\n",
  fence: "Run:\n\n```bash\nnpm test -- --a | grep x\n# **not bold**\n```\n\nDone",
  fenceTilde: "~~~python\nx = 1\n~~~\n\nDone",
  fenceNoLang: "```\nplain\n```\nafter",
  fenceInList: "1. Step\n\n   ```bash\n   npm i\n   ```\n\n2. Next",
  fenceInDetails: ":::details Logs\n```bash\nnpm i\n```\n:::\n\nAfter",
  details: ":::details Full log\nLine **one**\n\n- a\n- b\n:::\n\nAfter",
  detailsHtml: "<details>\n<summary>Full log</summary>\n\nLine **one**\n\n</details>\n\nAfter",
  detailsHtmlInline: "<details><summary>Full log</summary>Body text</details>\n\nAfter",
  detailsHtmlSameLine: "<details><summary>Full log</summary>\n\nBody **text**\n\n</details>\n\nAfter",
  mathBlock: "Given:\n\n$$\nx = \\frac{a}{b}\n$$\n\nDone",
  mathInline: "So $\\alpha + 1$ and $x^2$ hold.",
  currency: "Fares: $842.60 round trip, and United is $796.10 today.",
  mermaid: "```mermaid\ngraph TD; A-->B\n```\n\nDone",
  introList: "Here:\n- one\n- two **b**\n\nThen text\n1. a\n2. b",
  quoteFence: "> Run:\n>\n> ```bash\n> npm i\n> ```\n\nAfter",
  bulletFence: "- Step\n    ```js\n    a()\n    ```\n- Next",
  tableLink: "| App | Do |\n| --- | --- |\n| **Mail** and *more* | [Open in Gmail](https://mail.google.com/x) |\n| `a` | one<br>two |\n",
  boldLink: "Then **[Open it](https://e.com)** now",
  linkList: "- [Docs](https://e.com): text\n- **Lead:** body",
  headingBold: "## **Bold head**\ntext",
  negative: "Temp is -5 today\n\n-5 again\n\n2026 is next",
};

/** Markdown or HTML syntax a reader should never see. */
const RAW_SYNTAX =
  /\s[*~]$|\[(?!0)|\*\*|\*(?=\w)|__|~~|`|\|\s*:?-|^\s*\||:::|<\/?[a-z]*|\]\(|\$\$|!\[|#{1,6} |\\\w+/m;

function blockKind(element: Element): string {
  const callout = element.getAttribute("data-agent-callout");
  if (callout) return `callout:${callout}`;
  if (element.hasAttribute("data-agent-code-block")) return "code";
  if (element.hasAttribute("data-agent-table-scroll")) return "table";
  return element.tagName.toLowerCase();
}

function read(text: string, isStreaming: boolean) {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(<AgentMarkdown text={text} isStreaming={isStreaming} />);
  const root = host.querySelector('[data-slot="markdown"]')!;
  const blocks = [...root.children].map(blockKind);
  // Each render gets its own footnote id prefix.
  const html = root.innerHTML.replace(/am-[a-zA-Z0-9]*-/g, "am-");
  root.querySelectorAll("code, pre, [data-agent-math-rendered]").forEach((code) => code.remove());
  root.querySelectorAll("p, li, td, th, h2, h3, h4").forEach((block) => block.append("\n"));
  return { blocks, html, prose: root.textContent ?? "" };
}

describe("AgentMarkdown while an answer is being written", () => {
  it.each(Object.entries(ANSWERS))("%s never shows raw syntax or changes shape", (_name, text) => {
    let previous: string[] = [];
    for (let end = 1; end <= text.length; end += 1) {
      const frame = read(text.slice(0, end), true);
      const at = JSON.stringify(text.slice(0, end));
      expect(RAW_SYNTAX.exec(frame.prose)?.[0], at).toBeUndefined();
      expect(frame.blocks.slice(0, previous.length), at).toEqual(previous);
      previous = frame.blocks;
    }
    // Finishing the turn must not repaint the answer.
    expect(read(text, true).html).toBe(read(text, false).html);
  }, 20_000);

  it("offers Copy only once the code block is complete", () => {
    const open = "Run:\n\n```bash\nnpm test";
    const { rerender } = render(<AgentMarkdown text={open} isStreaming />);
    expect(screen.getByRole("button", { name: "Copy code" })).toBeDisabled();
    rerender(<AgentMarkdown text={`${open}\n\`\`\`\n`} isStreaming />);
    expect(screen.getByRole("button", { name: "Copy code" })).toBeEnabled();
  });

  it("breaks a line at <br> and leaves every other tag as text", () => {
    const { container } = render(
      <AgentMarkdown text={"| A |\n|---|\n| one<br>two |\n\nType <script>alert(1)</script> or `<br>`"} />,
    );
    expect(container.querySelector("td br")).not.toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(container).toHaveTextContent("<script>alert(1)</script>");
    expect(container.querySelector("p code")).toHaveTextContent("<br>");
  });
});
