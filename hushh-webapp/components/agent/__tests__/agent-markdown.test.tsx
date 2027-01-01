import { within, act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

import { AgentMarkdown } from "@/components/agent/agent-markdown";

describe("AgentMarkdown", () => {
  it("formats streamed answer headings and emphasis instead of showing Markdown syntax", () => {
    render(<AgentMarkdown text={"## Connected apps\n\n**Gmail** is connected."} />);

    expect(screen.getByRole("heading", { name: "Connected apps" })).toBeInTheDocument();
    expect(screen.getByText("Gmail").tagName).toBe("STRONG");
    expect(screen.queryByText(/\*\*Gmail\*\*/)).not.toBeInTheDocument();
  });

  it("shows a table as labelled rows only in a box too small for it", () => {
    const table = (cells: string[]) =>
      `| ${cells.map((_, i) => `Name ${i + 1}`).join(" | ")} |\n|${" --- |".repeat(cells.length)}\n| ${cells.join(" | ")} |`;
    const stackOf = (cells: string[]) => {
      const view = render(<AgentMarkdown text={table(cells)} />);
      const stack = within(view.container).getByRole("region", { name: "Table" }).dataset.stack;
      view.unmount();
      return stack;
    };
    expect(stackOf(["Gold plan", "$1,240.00"])).toBeUndefined();
    expect(stackOf(["TAP Air Portugal", "1 stop only", "$842.60"])).toBe("phone");
    expect(stackOf(["Dec 20, 2026", "Pure Gold", "Receipt for the pure gold plan", "Open in Gmail"])).toBe("narrow");
    expect(stackOf(["Dec 20, 2026", "owner.with.a.long.name@example.test", "notifications@long-company-name.example", "Receipt", "Open in Gmail"])).toBe("always");
  });

  it("renders wide tables on the Muse message block surface and keeps empty cells empty", () => {
    const losers = [
      "| Ticker | Market Value | Cost Basis | Unrealized Loss | Loss % | Breakeven Needed | Price Basis | Suggested Action |",
      "| --- | ---: | ---: | ---: | ---: | ---: | --- | --- |",
      "| PFE | $39,502.50 | $42,750.00 | -$3,247.50 | -7.6% | +8.22% | Live/latest quote | Hold / Watch |",
      "| POTX | $3,720.00 | $8,120.00 | -$4,400.00 | -54.19% | +118.28% | | Hold / Watch |",
    ].join("\n");

    const { container } = render(<AgentMarkdown text={losers} />);
    const region = within(container).getByRole("region", { name: "Table" });
    expect(region.dataset.stack).toBe("always");
    expect(region.className).toContain("rounded-[6px_18px_18px_18px]");
    expect(region.className).not.toContain("border-t-[color:var(--app-accent)]");
    expect(region.parentElement?.className).toContain("grid-cols-[minmax(0,32rem)]");

    const secondRowCells = [...container.querySelectorAll("tbody tr")[1]!.querySelectorAll("td")];
    expect(secondRowCells[0]!.querySelector(".agent-md-cell-value")?.textContent).toBe("POTX");
    expect(secondRowCells[6]!.innerHTML).toBe("");
  });

  it("names every value, and lets an address wrap only between its words", () => {
    render(<AgentMarkdown text={"| Sender | Link |\n| --- | --- |\n| first.last@example.test | [Open in Gmail](https://mail.example.test/1) |"} />);
    const [sender, link] = screen.getAllByRole("cell");
    expect([sender!.dataset.label, link!.dataset.label]).toEqual(["Sender", "Link"]);
    expect(sender!.querySelector("a")!.innerHTML).toBe("first.<wbr>last<wbr>@example.test");
    expect(screen.getAllByRole("columnheader").map((header) => header.textContent)).toEqual(["Sender", "Link"]);
  });

  it("gives each answer its own source ids, so a citation never jumps to another answer's sources", () => {
    const answer = "Nonstop fares start at $842[^1].\n\n[^1]: [TAP fares](https://www.flytap.com/)";
    render(
      <>
        <AgentMarkdown text={answer} />
        <AgentMarkdown text={answer} />
      </>,
    );
    const citations = screen.getAllByRole("link", { name: "Source 1" });
    expect(citations).toHaveLength(2);
    const [first, second] = citations.map((link) => link.getAttribute("href")!);
    expect(first).not.toBe(second);
    for (const href of [first, second]) {
      expect(document.querySelectorAll(`[id="${href.slice(1)}"]`)).toHaveLength(1);
    }
    expect(screen.getAllByRole("list", { name: "Sources" })).toHaveLength(2);
    // The "back to reference" arrows are dropped; the numbered citation already links here.
    expect(document.querySelector("[data-footnote-backref]")).toBeNull();
  });

  it("copies a code block's exact text and confirms it", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    render(<AgentMarkdown text={"```bash\ncurl -sS https://example.com/a?b=1 -o out.csv\n```"} />);
    expect(screen.getByRole("region", { name: "Bash code" })).toHaveAttribute("tabindex", "0");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    });
    expect(writeText).toHaveBeenCalledWith("curl -sS https://example.com/a?b=1 -o out.csv");
    expect(screen.getByRole("button", { name: "Code copied" })).toBeInTheDocument();
  });
  it("keeps one plain space around bold words, inline code, links and punctuation", () => {
    const { container } = render(
      <AgentMarkdown
        text={
          "The invite for\u2003\u00a0**Ana** at **5:29 AM** is ready" +
          " ( `works_once` , Google Meet). Your calendar ( [mail@example.com](mailto:mail@example.com) ) is\u200b \u200b**read-only** ."
        }
      />,
    );
    expect(container.textContent).toBe(
      "The invite for Ana at 5:29 AM is ready (works_once, Google Meet). Your calendar (mail@example.com) is read-only.",
    );
  });

  it("leaves code and ordinary spacing exactly as written", () => {
    const { container } = render(
      <AgentMarkdown text={"Run `a  ( b )` then (see below), and keep **this** as is.\n\n```\nx  =  ( 1 )\n```"} />,
    );
    expect(container.querySelector("p code")?.textContent).toBe("a  ( b )");
    expect(container.querySelector("p")?.textContent).toBe("Run a  ( b ) then (see below), and keep this as is.");
    expect(container.querySelector("pre code")?.textContent).toBe("x  =  ( 1 )");
  });

  it("gives ordered lists wide enough left padding (pl-7) so two-digit markers never clip", () => {
    const items = Array.from({ length: 12 }, (_, idx) => `${idx + 1}. Step ${idx + 1}`).join("\n");
    const { container } = render(<AgentMarkdown text={items} />);
    const ol = container.querySelector("ol");
    expect(ol).not.toBeNull();
    expect(ol).toHaveClass("pl-7");
    expect(ol).not.toHaveClass("pl-5");
    expect(container.querySelectorAll("ol > li")).toHaveLength(12);
  });

  it("renders H1-H6 hierarchy, explicit table alignment, inline styles, and soft line breaks", () => {
    const md = [
      "# Heading 1",
      "## Heading 2",
      "### Heading 3",
      "#### Heading 4",
      "##### Heading 5",
      "###### Heading 6",
      "",
      "Line one",
      "Line two with *italic*, **bold**, ***both***, and ~~removed~~.",
      "",
      "| Metric | Status | Target |",
      "|:---|:---:|---:|",
      "| Latency | 12 | 24 |",
    ].join("\n");

    const { container } = render(<AgentMarkdown text={md} />);
    for (let level = 1; level <= 6; level += 1) {
      const heading = screen.getByRole("heading", {
        name: `Heading ${level}`,
        level: Math.min(level + 1, 6),
      });
      expect(heading).toHaveAttribute("data-md-heading-level", String(level));
      expect(heading).toHaveAttribute("dir", "auto");
    }
    expect(container.querySelector("p br")).not.toBeNull();
    expect(container.querySelector("del")?.textContent).toBe("removed");
    const cells = [...container.querySelectorAll("tbody td")];
    expect(cells[0]).toHaveStyle({ textAlign: "left" });
    expect(cells[1]).toHaveStyle({ textAlign: "center" });
    expect(cells[2]).toHaveStyle({ textAlign: "right" });
  });

  it("removes temporary emphasis when the same text settles", () => {
    const text = "__unfinished";
    const { container, rerender } = render(<AgentMarkdown text={text} isStreaming />);
    expect(container.querySelector("strong")?.textContent).toBe("unfinished");
    rerender(<AgentMarkdown text={text} />);
    expect(container.querySelector("strong")).toBeNull();
    expect(container.textContent).toBe(text);
  });

  it("never makes a partial destination clickable during a stream", () => {
    const { container, rerender } = render(<AgentMarkdown text="[docs](https://example.org" isStreaming />);
    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).toBe("docs");
    rerender(<AgentMarkdown text="[docs](https://example.org)" />);
    expect(container.querySelector("a")?.hostname).toBe("example.org");
  });

  it("renders callouts, collapsible details safely, currency without math misparse, and streaming mermaid placeholder", () => {
    const md = [
      "> [!NOTE]",
      "> Synced from your private vault.",
      "",
      "> [!WARNING]",
      "> Fares change frequently.",
      "",
      "Nonstop is **$842.60** and one-stop is $796.10, while energy is $E = mc^2$.",
      "",
      ":::details Diagnostic log",
      "Status: **OK**",
      ":::",
      "",
      "```mermaid",
      "graph TD",
      "  A[Start] --> B[Finish]",
    ].join("\n");

    const { container } = render(<AgentMarkdown text={md} isStreaming />);
    expect(container.querySelector('[data-agent-callout="note"]')).not.toBeNull();
    expect(container.querySelector('[data-agent-callout="warning"]')).not.toBeNull();
    expect(container.textContent).toContain("$842.60");
    expect(container.textContent).toContain("$796.10");
    expect(container.querySelectorAll('[data-agent-math-rendered="inline"]')).toHaveLength(1);
    expect(container.querySelector("details[data-agent-details] summary")?.textContent).toBe(
      "Diagnostic log",
    );
    expect(container.querySelector('[data-agent-mermaid-state="streaming"]')).not.toBeNull();
    expect(container.querySelector("[data-agent-mermaid-placeholder]")).not.toBeNull();
  });
});
