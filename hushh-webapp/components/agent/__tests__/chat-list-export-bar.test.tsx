// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const { downloadFileBlobMock } = vi.hoisted(() => ({
  downloadFileBlobMock: vi.fn().mockResolvedValue(true),
}));

vi.mock("@/lib/utils/native-download", () => ({
  downloadFileBlob: downloadFileBlobMock,
}));

import {
  ChatListExportBar,
  buildCsvFromStructuredExport,
  escapeCsvCell,
  extractStructuredChatExport,
} from "@/components/agent/workspace/chat-list-export-bar";
import { AgentBubble } from "@/components/agent/workspace/agent-bubble";

const SIX_ITEM_LIST = `## Loops to close

1. **Investor deck**: Send updated Q4 metrics to Sarah before 5 PM
2. **Design review**: Approve mobile tab spacing with Maya
3. **Cloud Run billing**: Verify UAT concurrency cap stays under budget
4. **Legal NDA**: Countersign partner mutual NDA in DocuSign
5. **Hiring loop**: Submit final scorecard for staff mobile engineer
6. **Customer follow-up**: Reply to Acme treasury onboarding thread`;

const THREE_ROW_TABLE = `### Weekly Mail Summary

| Sender | Topic | Status |
| --- | --- | --- |
| Sarah | Q4 Metrics | Needs reply |
| Maya | Mobile Polish | Ready |
| Legal | Partner NDA | Waiting |`;

const CAPABILITY_LIST = `Here is how I can help you today:

- **Mail**: Draft, search and summarize your email
- **Calendar**: Find open times and prepare invites
- **Location**: Share where you are for a while
- **Goals**: Turn a goal into steps
- **Files**: Search and organize your Drive
- **Money**: Check balances and bills`;

const CAPABILITY_TABLE = `| Area | What I can do |
| --- | --- |
| Mail | Draft and search your email |
| Calendar | Find open times |
| Goals | Turn a goal into steps |
| Files | Search your Drive |`;

const table = (columns: number, rows: number) => [
  Array.from({ length: columns }, (_, at) => `Column ${at + 1}`),
  Array.from({ length: columns }, () => "---"),
  ...Array.from({ length: rows }, (_, row) => Array.from({ length: columns }, (_, at) => `${row + 1}.${at + 1}`)),
].map((cells) => `| ${cells.join(" | ")} |`).join("\n");

const EXPENSE_TABLE = `| Item | Amount |
| --- | --- |
| Hotel | $420.00 |
| Taxi | $38.50 |
| Dinner | $61.20 |`;

describe("extractStructuredChatExport & CSV hardening", () => {
  it.each([
    ["a list of what One can do", CAPABILITY_LIST],
    ["a two column table of plain words", CAPABILITY_TABLE],
    ["a list of six tasks", SIX_ITEM_LIST],
    ["three columns about a few guests", THREE_ROW_TABLE],
    ["a few figures", EXPENSE_TABLE],
    ["nine rows", table(3, 9)],
    ["a long table of two columns", table(2, 12)],
  ])("never offers a file for %s on its own", (_, reply) => {
    expect(extractStructuredChatExport(reply)).toBeNull();
    expect(extractStructuredChatExport(reply, { fileRequested: true })).not.toBeNull();
  });

  it("offers a file for a long table only when it is the whole answer", () => {
    expect(extractStructuredChatExport(table(3, 10))?.rows).toHaveLength(10);
    expect(extractStructuredChatExport(table(3, 10), { besideCard: true })).toBeNull();
    expect(extractStructuredChatExport(table(3, 10), { besideCard: true, fileRequested: true })?.rows).toHaveLength(10);
  });

  it("turns even a short list or table into a file once the person asked for one", () => {
    expect(extractStructuredChatExport("- Milk\n- Bread and eggs", { fileRequested: true })?.itemCount).toBe(2);
    expect(extractStructuredChatExport("| Item | Amount |\n| --- | --- |\n| Hotel | $420 |", { fileRequested: true })
      ?.rows).toHaveLength(1);
    expect(extractStructuredChatExport("I can put that in a file.", { fileRequested: true })).toBeNull();
  });

  it("returns null for short replies, 5-item lists, 2-row tables, and fenced code", () => {
    expect(extractStructuredChatExport("Sounds good, I will follow up shortly.")).toBeNull();

    const fiveItems = [
      "- Item one details",
      "- Item two details",
      "- Item three details",
      "- Item four details",
      "- Item five details",
    ].join("\n");
    expect(extractStructuredChatExport(fiveItems)).toBeNull();

    const twoRowTable = [
      "| Name | Role |",
      "| --- | --- |",
      "| Alice | Lead |",
      "| Bob | Engineer |",
    ].join("\n");
    expect(extractStructuredChatExport(twoRowTable)).toBeNull();

    const fencedOnly = [
      "Here is a snippet:",
      "```markdown",
      SIX_ITEM_LIST,
      "```",
    ].join("\n");
    expect(extractStructuredChatExport(fencedOnly)).toBeNull();
  });

  it("extracts a requested list with title, slug, and item/details columns", () => {
    const result = extractStructuredChatExport(SIX_ITEM_LIST, { fileRequested: true });
    expect(result).not.toBeNull();
    expect(result?.kind).toBe("list");
    expect(result?.title).toBe("Loops to close");
    expect(result?.slug).toBe("loops-to-close");
    expect(result?.itemCount).toBe(6);
    expect(result?.headers).toEqual(["#", "Item", "Details"]);
    expect(result?.rows[0]).toEqual([
      "1",
      "Investor deck",
      "Send updated Q4 metrics to Sarah before 5 PM",
    ]);
  });

  it("extracts a requested Markdown table with headers and normalized cells", () => {
    const result = extractStructuredChatExport(THREE_ROW_TABLE, { fileRequested: true });
    expect(result).not.toBeNull();
    expect(result?.kind).toBe("table");
    expect(result?.title).toBe("Weekly Mail Summary");
    expect(result?.slug).toBe("weekly-mail-summary");
    expect(result?.itemCount).toBe(3);
    expect(result?.headers).toEqual(["Sender", "Topic", "Status"]);
    expect(result?.rows).toHaveLength(3);
  });

  it("escapes RFC-4180 delimiters and hardens formula-injection prefixes (=, +, -, @)", () => {
    expect(escapeCsvCell("=SUM(A1:A5)")).toBe("'=SUM(A1:A5)");
    expect(escapeCsvCell("+1+2")).toBe("'+1+2");
    expect(escapeCsvCell("-cmd|' /C calc'!A0")).toBe("'-cmd|' /C calc'!A0");
    expect(escapeCsvCell("@HYPERLINK(\"http://evil\")")).toBe('"\'@HYPERLINK(""http://evil"")"');
    expect(escapeCsvCell("  =2+2")).toBe("'  =2+2");
    expect(escapeCsvCell('Value, with "quotes"')).toBe('"Value, with ""quotes"""');

    const csv = buildCsvFromStructuredExport({
      kind: "table",
      title: "Risk Check",
      slug: "risk-check",
      headers: ["Formula", "Notes"],
      rows: [
        ["=1+1", 'Quoted "note", with comma'],
        ["+2+2", "Normal cell"],
        ["@SUM(1)", "-negative"],
      ],
      itemCount: 3,
    });

    const lines = csv.split("\r\n");
    expect(lines[0]).toBe("Formula,Notes");
    expect(lines[1]).toBe('\'=1+1,"Quoted ""note"", with comma"');
    expect(lines[2]).toBe("'+2+2,Normal cell");
    expect(lines[3]).toBe("'@SUM(1),'-negative");
  });
});

describe("ChatListExportBar and AgentBubble integration", () => {
  afterEach(() => {
    cleanup();
    downloadFileBlobMock.mockClear();
  });

  it("renders nothing for short responses and renders PDF + Sheet buttons for qualifying lists and tables", async () => {
    const { rerender } = render(<ChatListExportBar text="All clear for today." />);
    expect(screen.queryByTestId("chat-list-export-bar")).toBeNull();

    rerender(<ChatListExportBar text={THREE_ROW_TABLE} fileRequested />);
    const tile = screen.getByTestId("chat-list-export-bar");
    expect(tile).toHaveAttribute("data-export-kind", "table");
    expect(screen.getByText("Weekly Mail Summary")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Download CSV sheet" }));
    await waitFor(() => {
      expect(downloadFileBlobMock).toHaveBeenCalledTimes(1);
    });
    const [csvBlob, csvName] = downloadFileBlobMock.mock.calls[0] as [Blob, string];
    expect(csvName).toBe("weekly-mail-summary.csv");
    expect(csvBlob.type).toContain("text/csv");

    fireEvent.click(screen.getByRole("button", { name: "Download PDF" }));
    await waitFor(() => {
      expect(downloadFileBlobMock).toHaveBeenCalledTimes(2);
    });
    const [pdfBlob, pdfName] = downloadFileBlobMock.mock.calls[1] as [Blob, string];
    expect(pdfName).toBe("weekly-mail-summary.pdf");
    expect(pdfBlob).toBeInstanceOf(Blob);
    expect(pdfBlob.size).toBeGreaterThan(200);
  });

  it("mounts export bar only for settled non-error assistant messages in AgentBubble", () => {
    const { rerender } = render(
      <AgentBubble
        message={{
          id: "stream-1",
          role: "assistant",
          text: SIX_ITEM_LIST,
          fileOffered: true,
          timestamp: "10:00",
          status: "streaming",
        }}
      />,
    );
    expect(screen.queryByTestId("chat-list-export-bar")).toBeNull();

    rerender(
      <AgentBubble
        message={{
          id: "err-1",
          role: "assistant",
          text: SIX_ITEM_LIST,
          fileOffered: true,
          timestamp: "10:00",
          status: "error",
        }}
      />,
    );
    expect(screen.queryByTestId("chat-list-export-bar")).toBeNull();

    rerender(
      <AgentBubble
        message={{
          id: "done-1",
          role: "assistant",
          text: SIX_ITEM_LIST,
          fileOffered: true,
          timestamp: "10:00",
          status: "done",
        }}
      />,
    );
    const exportBar = screen.getByTestId("chat-list-export-bar");
    expect(exportBar).toHaveAttribute("data-export-kind", "list");
    expect(exportBar).toHaveTextContent("6 items");
    expect(screen.getByTestId("agent-message-response-actions")).toHaveAttribute(
      "data-below-cards",
      "true",
    );
  });

  it("keeps an ordinary answer free of download buttons, whatever it lists", () => {
    render(
      <AgentBubble
        message={{ id: "help-1", role: "assistant", text: CAPABILITY_LIST, timestamp: "10:00", status: "done" }}
      />,
    );
    expect(screen.getByText(/Find open times/)).toBeInTheDocument();
    expect(screen.queryByTestId("chat-list-export-bar")).toBeNull();
  });

  it.each([[false, 1], [true, 0]])("with a card waiting on the owner: %s, shows %i bar for a long table", (waiting, bars) => {
    render(
      <AgentBubble
        message={{
          id: "long-1", role: "assistant", text: table(4, 12), timestamp: "10:00", status: "done",
          ...(waiting ? { actionCards: [{ kind: "goal", id: "goal-card-1", status: "waiting" }] as never } : {}),
        }}
      />,
    );
    expect(screen.queryAllByTestId("chat-list-export-bar")).toHaveLength(bars);
  });
});
