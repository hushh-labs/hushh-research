import { act, fireEvent, render, screen } from "@testing-library/react";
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

  it("keeps a wide answer table readable in its own horizontal scroller", () => {
    render(<AgentMarkdown text={"| Holding | Quantity | Price | Value |\n| --- | ---: | ---: | ---: |\n| Example | 120 | $32 | $3,840 |"} />);
    const scroller = screen.getByRole("region", { name: "Table" });
    expect(scroller).toHaveClass("overflow-x-auto", "max-w-full");
    expect(scroller.querySelector("table")).toHaveClass("min-w-max");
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
});
