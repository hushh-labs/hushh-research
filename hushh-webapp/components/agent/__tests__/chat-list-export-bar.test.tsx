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
  isExportExplicitlyRequested,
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

describe("extractStructuredChatExport & CSV hardening", () => {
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

  it("extracts a 6+ item structured list with title, slug, and item/details columns", () => {
    const result = extractStructuredChatExport(SIX_ITEM_LIST);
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

  it("extracts a 3+ row Markdown table with headers and normalized cells", () => {
    const result = extractStructuredChatExport(THREE_ROW_TABLE);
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

    rerender(<ChatListExportBar text={THREE_ROW_TABLE} />);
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
          timestamp: "10:00",
          status: "done",
        }}
      />,
    );
    const exportBar = screen.getByTestId("chat-list-export-bar");
    expect(exportBar).toHaveAttribute("data-export-kind", "list");
    expect(screen.getByTestId("agent-message-response-actions")).toHaveAttribute(
      "data-below-cards",
      "true",
    );
  });

  it("hides export bar on scope answers and when previousUserPrompt did not ask to export (BUG-005)", () => {
    expect(isExportExplicitlyRequested("Where can you help me?")).toBe(false);
    expect(isExportExplicitlyRequested("Find my PDF receipts")).toBe(false);
    expect(isExportExplicitlyRequested("Export this list as PDF")).toBe(true);
    expect(isExportExplicitlyRequested("Give me a CSV sheet of these")).toBe(true);
    expect(isExportExplicitlyRequested("Download as CSV")).toBe(true);

    const scopeAnswer = `I am One, your personal assistant. Everything below is included in your subscription.

Here is where I can help:
1. Mail: read, search, and draft replies.
2. Calendar: check your schedule and find free time.
3. Tasks: add, review, and finish tasks.
4. Notes: capture notes and find them later.
5. Files: store and search your private files.
6. Goals: break a goal into steps and track progress.`;

    expect(extractStructuredChatExport(scopeAnswer)).toBeNull();

    const { rerender } = render(
      <AgentBubble
        message={{
          id: "list-no-export",
          role: "assistant",
          text: SIX_ITEM_LIST,
          timestamp: "10:00",
          status: "done",
        }}
        previousUserPrompt="Where can you help me?"
      />,
    );
    expect(screen.queryByTestId("chat-list-export-bar")).toBeNull();

    rerender(
      <AgentBubble
        message={{
          id: "list-explicit-export",
          role: "assistant",
          text: SIX_ITEM_LIST,
          timestamp: "10:00",
          status: "done",
        }}
        previousUserPrompt="Export this as a CSV sheet"
      />,
    );
    expect(screen.getByTestId("chat-list-export-bar")).toBeInTheDocument();
  });
});
