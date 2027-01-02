import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const files = vi.hoisted(() => ({ document: vi.fn(), saved: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/lib/services/mail-followups-service", () => ({ MailFollowupsService: { document: files.document } }));
vi.mock("@/lib/utils/native-download", () => ({ downloadFileBlob: files.saved }));
vi.mock("@/components/gmail/mail-email-dialog", () => ({
  MailEmailDialog: ({ source, footer, onClose }: { source: string; footer?: React.ReactNode; onClose: () => void }) =>
    <div role="dialog" aria-label={source}>{footer}<button type="button" onClick={onClose}>Close</button></div>,
}));

import { AgentMarkdown } from "@/components/agent/agent-markdown";
import { AgentTurnStreamPanel } from "@/components/agent/agent-turn-stream-panel";
import { MailRowsProvider, mailRowsOf } from "@/components/agent/mail-answer-rows";
import { parseAgentToolResultExperience } from "@/lib/agent/agui-structured-experiences";
import { parseMailRows } from "@/lib/agent/mail-rows";

const place = (number: number, more = {}) => ({
  number, source: `ms1.${"s".repeat(18)}${number}`, account: "a1", connection: "c1", address: "me@example.com", ...more,
});
const PDF = { index: 1, name: "Visit.pdf", size: 2048, type: "application/pdf" };
const ANSWER = [
  "Two emails match, and [the visit](#one-mail-read-2) is confirmed.",
  "",
  "- **Shop** · [Your order](#one-mail-read-1), Dec 21, 2026",
  "- **Harbor Vet** · [Biscuit's visit](#one-mail-read-2), Dec 22, 2026 [Draft reply](#one-mail-reply-2)",
].join("\n");

function answer(text = ANSWER, rows: object[] | undefined = [place(1, { files: [] }), place(2, { files: [PDF] })], act: ((prompt: string) => void) | undefined = vi.fn()) {
  render(<MailRowsProvider rows={parseMailRows(rows)} onChatAction={act}><AgentMarkdown text={text} onChatAction={act} /></MailRowsProvider>);
  return act;
}

beforeEach(() => vi.clearAllMocks());

describe("emails listed in an answer", () => {
  it("open over the chat, reply through One, and never leave for Gmail", async () => {
    const act = answer();
    const row = document.querySelector<HTMLElement>('[data-mail-row="2"]')!;
    expect(document.querySelectorAll("[data-mail-row]")).toHaveLength(2); // The mention in the sentence is not a third row.
    fireEvent.click(within(row).getByRole("button", { name: "Open email 2" }));
    fireEvent.click(await screen.findByRole("button", { name: "Draft a reply" }));
    expect(act).toHaveBeenCalledExactlyOnceWith("Draft a reply to email #2.");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(within(row).getByRole("button", { name: "Reply to email 2" }));
    expect(act).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("Draft reply")).not.toBeInTheDocument(); // One Reply for each email.
    expect(document.querySelector('a[href*="mail.google.com"]')).toBeNull();
  });

  it("previews verified draft text locally only while that exact message is current", () => {
    const act = vi.fn();
    const preview = "I can send the figures Friday.";
    const view = (source: number) => (
      <MailRowsProvider rows={parseMailRows([
        place(source, { number: 1, can_reply: true, draft: preview }),
        place(2, { can_reply: false, draft: "Never expose" }),
      ])} onChatAction={act}>
        <AgentMarkdown text={ANSWER} onChatAction={act} />
      </MailRowsProvider>
    );
    const { rerender } = render(view(1));
    fireEvent.click(screen.getByRole("button", { name: "Preview draft for email 1" }));
    expect(screen.getByText(preview)).toBeVisible();
    expect(screen.queryByRole("button", { name: /email 2/i })?.textContent).toBe("Open");
    expect(screen.queryByText("Never expose")).toBeNull();
    expect(act).not.toHaveBeenCalled();
    rerender(view(3));
    expect(screen.queryByText(preview)).toBeNull();
  });

  it("open from the subject and from a mention, whichever the owner taps", async () => {
    answer();
    fireEvent.click(screen.getByRole("link", { name: "the visit" }));
    expect(await screen.findByRole("dialog")).toHaveAccessibleName(place(2).source);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByRole("link", { name: "Your order" }));
    expect(await screen.findByRole("dialog")).toHaveAccessibleName(place(1).source);
  });

  it("show each file with its size and save it from the chat", async () => {
    files.document.mockResolvedValue({ content: btoa("pdf") });
    answer();
    const list = await screen.findByRole("list", { name: "Files" });
    expect(list).toHaveTextContent("Visit.pdf");
    fireEvent.click(within(list).getByRole("button", { name: "Download Visit.pdf" }));
    await waitFor(() => expect(files.saved).toHaveBeenCalledOnce());
    const [box, source, name, , index] = files.document.mock.calls[0]!;
    expect([box.connection, source, name, index]).toEqual(["c1", place(2).source, "Visit.pdf", 1]);
  });

  it("still ask One when the answer is read back without its emails", () => {
    const act = answer(ANSWER, []);
    fireEvent.click(screen.getByRole("button", { name: "Open email 1" }));
    expect(act).toHaveBeenCalledWith("Read email #1 in full.");
  });

  it("offer nothing in an older answer that can no longer act", () => {
    render(<MailRowsProvider><AgentMarkdown text={ANSWER} /></MailRowsProvider>);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("are only lines about one email", () => {
    answer("[Your order](#one-mail-read-1) and [the visit](#one-mail-read-2) both came today.\n\nSee **this** [order](#one-mail-read-1).");
    expect(document.querySelector("[data-mail-row]")).toBeNull();
  });
});

describe("where the emails of an answer come from", () => {
  const result = (rows: unknown) => ({
    status: "ok", response: "x", mail_rows: rows,
    structured: { schema_version: "specialist_read.v1", connector: "mail", status: "ok", sources: [{ source_ref: "mail:1", kind: "metadata", label: "Mail" }], truncated: false, metadata_only: true },
    live_sources: [{ ordinal: 1, source_ref: "mail:1", sender: "Shop", subject: "Your order", received_at: null, attachments: [] }],
  });

  it("is the tool's own result, and a broken row costs only itself", () => {
    const experience = parseAgentToolResultExperience("gmail_search_mail", result([place(1), { ...place(2), source: "https://evil.example" }, place(3, { files: "x" })]))!;
    expect(mailRowsOf([{ experience }])?.map((row) => row.number)).toEqual([1, 3]);
    expect(mailRowsOf([{ experience: parseAgentToolResultExperience("gmail_search_mail", result("nothing"))! }])).toBeUndefined();
  });

  it("is listed once: by the answer when it lists them, else by the sources", () => {
    const experience = parseAgentToolResultExperience("gmail_search_mail", result([place(1)]))!;
    const panel = (text: string, isStreaming = false) => (
      <MailRowsProvider rows={mailRowsOf([{ experience }])}>
        <AgentTurnStreamPanel streamEvents={[]} responseText={text} isStreaming={isStreaming} structuredExperience={experience} response={<AgentMarkdown text={text} />} />
      </MailRowsProvider>
    );
    const { rerender } = render(panel("- **Shop** · [Your order](#one-mail-read-1)"));
    expect(screen.queryByRole("list", { name: "Mail sources" })).not.toBeInTheDocument();
    rerender(panel("I found one email.", true));
    expect(screen.queryByRole("list", { name: "Mail sources" })).not.toBeInTheDocument();
    rerender(panel("I found one email."));
    const sources = screen.getByRole("list", { name: "Mail sources" });
    expect(within(sources).getByRole("button", { name: "Open email 1" })).toBeVisible();
  });
});
