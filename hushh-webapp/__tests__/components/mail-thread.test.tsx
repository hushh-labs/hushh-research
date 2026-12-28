import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

import { MailThread } from "@/components/gmail/mail-thread";
import { MailFollowupsService, type MailConversationPage } from "@/lib/services/mail-followups-service";

const sent = vi.hoisted(() => ({ tell: (_box: { connection: string }, _answering: string) => {} }));
vi.mock("@/lib/mail/mail-held-sends", () => ({ onReplySent: (tell: typeof sent.tell) => { sent.tell = tell; return () => undefined; } }));

const box = { account: "a", connection: "slot-a", address: "sam@example.test" };
const conversation = vi.spyOn(MailFollowupsService, "conversation");
const open = vi.spyOn(MailFollowupsService, "open");

const message = (source: string, over: Partial<MailConversationPage["items"][number]> = {}) => ({
  source, sender: `Sender ${source}`, to: "sam@example.test", received_at: "2026-11-20T10:00:00Z",
  subject: "Re: Lease terms", body: `Words of ${source}`, body_truncated: false, files: [], ...over,
});
const head = (source: string) => ({
  source, sender: `Sender ${source}`, received_at: "2026-11-01T10:00:00Z", subject: "Lease terms", preview: `First line of ${source}`,
});
const show = (page: MailConversationPage, props: Partial<Parameters<typeof MailThread>[0]> = {}) => {
  conversation.mockResolvedValue(page);
  return render(<MailThread box={box} source="m1" subject="Lease terms" {...props} />);
};
const toggle = (name: string) => screen.findByRole("button", { name: new RegExp(`^Sender ${name}`) });

beforeEach(() => { conversation.mockReset(); open.mockReset(); });

it("shows what the list knows at once, then the conversation oldest to newest with the newest open", async () => {
  let finish!: (page: MailConversationPage) => void;
  conversation.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  render(<MailThread box={box} source="m1" subject="Lease terms" sender="Sender m1" receivedAt="2026-11-20T10:00:00Z" />);
  expect(screen.getByRole("heading", { name: "Lease terms" })).toBeVisible();
  expect(screen.getByText("Sender m1")).toBeVisible();
  expect(screen.getByRole("status")).toHaveTextContent("Loading");

  finish({ truncated: false, earlier: [], items: [message("m1"), message("m2"), message("m3")] });
  await screen.findByText("3 emails");
  const rows = within(screen.getByRole("list", { name: "Emails in this conversation" })).getAllByRole("listitem");
  expect(rows.map((row) => row.textContent)).toEqual([
    expect.stringContaining("Sender m1"), expect.stringContaining("Sender m2"), expect.stringContaining("Sender m3"),
  ]);
  expect(await toggle("m3")).toHaveAttribute("aria-expanded", "true");
  expect(await toggle("m1")).toHaveAttribute("aria-expanded", "false");
  // A folded email still says how it starts; the subject is said once.
  expect(await toggle("m1")).toHaveTextContent("Words of m1");
  expect(screen.getAllByText(/Lease terms/)).toHaveLength(1);
});

it("shows the opened email's words before the conversation, and keeps them open and unchanged when it comes", async () => {
  let finish!: (page: MailConversationPage) => void;
  conversation.mockImplementation((_box, _source, _signal, first) => {
    first?.({ subject: "Lease terms", sender: "Sender m1", body: "The whole of m1", body_truncated: false, files: [] });
    return new Promise((resolve) => { finish = resolve; });
  });
  render(<MailThread box={box} source="m1" subject="Lease terms" sender="Sender m1" receivedAt="2026-11-20T10:00:00Z" count={2} />);
  expect(await screen.findByText("The whole of m1")).toBeVisible();
  finish({ truncated: false, earlier: [], items: [message("m1", { body: "The start of m1", body_truncated: true }), message("m2")] });
  expect(await toggle("m2")).toHaveAttribute("aria-expanded", "true");
  expect(await toggle("m1")).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText("The whole of m1")).toBeVisible();
  expect(open).not.toHaveBeenCalled();
});

it("adds a reply that came after the conversation was read ahead, and keeps what was open", async () => {
  let newer!: (page: MailConversationPage) => void;
  conversation.mockImplementation(async (_box, _source, _signal, _first, onNewer) => {
    newer = onNewer!;
    return { truncated: false, earlier: [], items: [message("m1")] };
  });
  open.mockResolvedValue({ subject: "Lease terms", sender: "Sender m2", body: "The whole of m2", body_truncated: false, files: [] });
  render(<MailThread box={box} source="m1" subject="Lease terms" />);
  expect(await screen.findByText("Words of m1")).toBeVisible();
  act(() => newer({ truncated: false, earlier: [], items: [message("m1"), message("m2", { body_truncated: true })] }));
  expect(await toggle("m2")).toHaveAttribute("aria-expanded", "true");
  expect(await toggle("m1")).toHaveAttribute("aria-expanded", "true");
  expect(await screen.findByText("The whole of m2")).toBeVisible();
});

it("reads an older email when the owner reaches for it, at most two at once", async () => {
  show({ truncated: true, earlier: ["e1", "e2", "e3"].map(head), items: [message("m1")] });
  open.mockReturnValue(new Promise(() => undefined));
  for (const name of ["e1", "e2", "e3", "m1"]) fireEvent.focus(await toggle(name));
  expect(open.mock.calls.map(([, from]) => from)).toEqual(["e1", "e2"]);
});

it("hides quoted text behind a button and marks the email it came from", async () => {
  show({ truncated: false, earlier: [], items: [
    message("m1"),
    message("m2", { body: "Yes, agreed.\n\nOn Thu, 6 Nov, Sam wrote:\n> Shall we sign?" }),
  ] }, { marked: "m1" });
  const quoted = await screen.findByRole("button", { name: "Show quoted text" });
  expect(screen.queryByText("Shall we sign?")).toBeNull();
  fireEvent.click(quoted);
  expect(screen.getByText("Shall we sign?")).toBeVisible();
  expect(await toggle("m1")).toHaveTextContent("The email this came from");
  expect(await toggle("m2")).not.toHaveTextContent("The email this came from");
});

it("folds the middle of a long conversation, and reads an older email only when it is reached or opened", async () => {
  show({
    truncated: true,
    earlier: ["e1", "e2", "e3", "e4"].map(head),
    items: ["m1", "m2", "m3", "m4"].map((name) => message(name)),
  }, { source: "m4" });
  open.mockRejectedValueOnce(new Error("offline"));
  fireEvent.click(await screen.findByRole("button", { name: "4 earlier emails" }));
  await waitFor(async () => expect(await toggle("e2")).toHaveFocus());
  // Focus lands on it, so its text is asked for, and no other's.
  expect(open).toHaveBeenCalledExactlyOnceWith(box, "e2", expect.anything());
  open.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ ...message("e2"), body: "The whole older email", files: ["Plan.pdf"] });
  fireEvent.click(await toggle("e2"));
  fireEvent.click(within(await screen.findByRole("alert")).getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("The whole older email")).toBeVisible();
  expect(screen.getByRole("button", { name: "Download Plan.pdf" })).toBeVisible();
  expect(open).toHaveBeenLastCalledWith(box, "e2", expect.anything());
});

it("never folds away the email that was opened or the one it came from", async () => {
  show({ truncated: false, earlier: [], items: ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8", "a9"].map((name) => message(name)) },
    { source: "a4", marked: "a4" });
  expect(await toggle("a4")).toBeVisible();
  expect(screen.getAllByRole("button", { name: /earlier emails?$/ }).map((button) => button.textContent)).toEqual(["2 earlier emails", "2 earlier emails"]);
});

it("reads the rest of an email that was cut short, and keeps the part when it cannot", async () => {
  open.mockRejectedValueOnce(new Error("offline"));
  show({ truncated: true, earlier: [], items: [message("m1", { body: "Only the start", body_truncated: true })] });
  expect(await screen.findByText("Showing part of this email.")).toBeVisible();
  expect(screen.getByText("Only the start")).toBeVisible();
  open.mockResolvedValueOnce({ ...message("m1"), body: "Only the start, and the rest" });
  fireEvent.click(screen.getByRole("button", { name: "Show the rest" }));
  expect(await screen.findByText("Only the start, and the rest")).toBeVisible();
  expect(screen.queryByText("Showing part of this email.")).toBeNull();
});

it("says in its place that one email cannot be read, and that another has no text", async () => {
  show({ truncated: false, earlier: [], items: [message("m1", { body: "" }), message("m2", { body: "", unreadable: true })] });
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t read this email.");
  fireEvent.click(await toggle("m1"));
  expect(screen.getByText("This email has no text.")).toBeVisible();
});

it("replies to the email the button is on, and a single email has nothing to fold", async () => {
  const onReply = vi.fn();
  show({ truncated: false, earlier: [], items: [message("m1")] }, { onReply });
  fireEvent.click(await screen.findByRole("button", { name: "Reply to Sender m1" }));
  expect(onReply).toHaveBeenCalledExactlyOnceWith("m1");
  expect(screen.queryByRole("button", { expanded: true })).toBeNull();
  expect(screen.queryByText(/\d emails?$/)).toBeNull();
});

it("offers another try when the conversation cannot be read, and says when an older agent left some out", async () => {
  conversation.mockRejectedValueOnce(new Error("offline"));
  conversation.mockResolvedValueOnce({ truncated: true, items: [message("m1")] });
  render(<MailThread box={box} source="m1" subject="Lease terms" />);
  fireEvent.click(within(await screen.findByRole("alert")).getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("Words of m1")).toBeVisible();
  expect(screen.getByText("Some of this conversation may not be shown.")).toBeVisible();
});

it("takes each file from the email it came with", async () => {
  const document = vi.spyOn(MailFollowupsService, "document").mockRejectedValue(new Error("offline"));
  show({ truncated: false, earlier: [], items: [message("m1", { files: ["Terms.txt"] }), message("m2", { files: ["Terms.txt"] })] });
  fireEvent.click(await screen.findByRole("button", { name: "Download Terms.txt" }));
  await waitFor(() => expect(document).toHaveBeenCalledWith(box, "m2", "Terms.txt", expect.anything(), undefined));
  await waitFor(() => expect(screen.getByRole("button", { name: "Download Terms.txt" })).toBeEnabled());
  fireEvent.click(await toggle("m1"));
  fireEvent.click(screen.getAllByRole("button", { name: "Download Terms.txt" })[0]!);
  await waitFor(() => expect(document).toHaveBeenLastCalledWith(box, "m1", "Terms.txt", expect.anything(), undefined));
});

it("shows a formatted email in a frame that runs no scripts, and folds its quoted history", async () => {
  show({ truncated: false, items: [message("m1", {
    body: "New words\n\nOn Thu, 6 Nov, Sam wrote:\n> Old words", body_truncated: true,
    html: '<b>New words</b><div class="gmail_quote">On Thu, 6 Nov, Sam wrote:<blockquote>Old words</blockquote></div>',
  })] });
  const frame = await screen.findByTitle("Email");
  expect(frame.getAttribute("sandbox")).not.toContain("allow-scripts");
  expect(frame.getAttribute("srcdoc")).toContain("<b>New words</b>");
  expect(frame.getAttribute("srcdoc")).not.toContain("Old words");
  // The formatted email is whole even where its text was cut.
  expect(screen.queryByText("Showing part of this email.")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show quoted text" }));
  expect(screen.getByTitle("Email").getAttribute("srcdoc")).toContain("Old words");
});

it("shows an email without formatting as text", async () => {
  show({ truncated: false, items: [message("m1", { html: "<div>Words of m1</div>" })] });
  expect(await screen.findByText("Words of m1")).toBeVisible();
  expect(screen.queryByTitle("Email")).toBeNull();
});

it("keeps the email that was asked for open when it is not the newest", async () => {
  open.mockResolvedValue({ subject: "Lease terms", sender: "Sender m1", body: "The whole of m1", body_truncated: false, files: [] });
  show({ truncated: false, earlier: [head("m1")], items: [message("m2")] }, { keepOpen: true });
  expect(await screen.findByText("The whole of m1")).toBeVisible();
  expect(await toggle("m1")).toHaveAttribute("aria-expanded", "true");
  expect(await toggle("m2")).toHaveAttribute("aria-expanded", "true");
});

const bytes = (text: string) => ({ content: btoa(text) });
const detail = (name: string, type: string, index: number, size = 5) => ({ name, type, index, size });

it("previews only what is safe to show, and asks for a file by its place when names repeat", async () => {
  const document = vi.spyOn(MailFollowupsService, "document").mockResolvedValue(bytes("<b>second</b>"));
  const files = [detail("Note.txt", "text/html", 1), detail("Note.txt", "text/plain", 2), detail("Page.html", "image/png", 3), detail("Mark.svg", "image/svg+xml", 4), detail("scan", "application/pdf", 5)];
  show({ truncated: false, earlier: [], items: [message("m1", { files: files.map(({ name }) => name), file_details: files })] });
  const rows = within(await screen.findByRole("list", { name: "Files" })).getAllByRole("listitem");
  expect(rows.map((row) => within(row).queryByRole("button", { name: /^Preview/ }) !== null)).toEqual([true, true, false, false, true]);
  fireEvent.click(within(rows[1]!).getByRole("button", { name: "Preview Note.txt" }));
  const preview = await screen.findByTestId("files-media-preview-sheet", {}, { timeout: 15_000 });
  expect(document).toHaveBeenCalledExactlyOnceWith(box, "m1", "Note.txt", expect.anything(), 2);
  expect(preview).toHaveTextContent("<b>second</b>");
}, 20_000);

it("offers Reply, Reply all and Forward once each, and Reply all only when it reaches someone else", async () => {
  const onReplyAll = vi.fn();
  const summary = vi.spyOn(MailFollowupsService, "summary");
  const view = show({ truncated: false, earlier: [], items: [message("m1", { reply_all: true })] }, { onReply: vi.fn(), onReplyAll, onForward: vi.fn() });
  fireEvent.click(await screen.findByRole("button", { name: "Reply all" }));
  expect(onReplyAll).toHaveBeenCalledExactlyOnceWith("m1");
  for (const name of [/^Reply to/, /^Forward$/]) expect(screen.getAllByRole("button", { name })).toHaveLength(1);
  // Nothing is asked of AI until the owner presses Summarize.
  expect(summary).not.toHaveBeenCalled();
  view.unmount();
  show({ truncated: false, earlier: [], items: [message("m1")] }, { onReply: vi.fn(), onReplyAll, onForward: vi.fn() });
  await screen.findByRole("button", { name: /^Reply to/ });
  expect(screen.queryByRole("button", { name: "Reply all" })).toBeNull();
});

it("summarizes once when asked, hides and shows it again, and says why when it cannot", async () => {
  const summary = vi.spyOn(MailFollowupsService, "summary").mockRejectedValueOnce(new Error("Your agent can’t summarize emails yet. Check for an update."))
    .mockResolvedValueOnce({ text: "Sign the lease by Friday.", partial: true });
  show({ truncated: false, earlier: [], items: [message("m1")] }, { onForward: vi.fn() });
  const summarize = await screen.findByRole("button", { name: "Summarize" });
  expect(summarize.querySelector("svg")).toBeNull();
  fireEvent.click(summarize);
  expect(await screen.findByRole("alert")).toHaveTextContent("Check for an update.");
  fireEvent.click(screen.getByRole("button", { name: "Summarize" }));
  expect(await screen.findByText("Sign the lease by Friday.")).toBeVisible();
  expect(screen.getByText(/only its first part was summarized/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Hide summary" }));
  expect(screen.queryByText("Sign the lease by Friday.")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show summary" }));
  expect(screen.getByText("Sign the lease by Friday.")).toBeVisible();
  expect(summary).toHaveBeenCalledTimes(2);
});

it("offers Summarize wherever an email opens, except where it is turned off", async () => {
  const page = { truncated: false, earlier: [], items: [message("m1")] };
  const view = show(page, {});
  expect(await screen.findByRole("button", { name: "Summarize" })).toBeVisible();
  view.unmount();
  show(page, { canSummarize: false });
  expect(await screen.findByText("Words of m1")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Summarize" })).toBeNull();
});

it("forwards the words and files with no one in To, and names a file that could not come", async () => {
  const held = { id: `att_${"a".repeat(24)}`, name: "Plan.pdf", mime: "application/pdf", size: 5, sha256: "0".repeat(64) };
  vi.spyOn(MailFollowupsService, "document").mockResolvedValueOnce(bytes("plans")).mockRejectedValueOnce(new Error("offline"));
  const attach = vi.spyOn(MailFollowupsService, "attach").mockResolvedValue(held);
  const onForward = vi.fn();
  const files = [detail("Plan.pdf", "application/pdf", 1), detail("Map.png", "image/png", 2), detail("Film.mov", "video/quicktime", 3, 9_000_000)];
  show({ truncated: false, earlier: [], items: [message("m1", { files: files.map(({ name }) => name), file_details: files })] }, { onForward });
  fireEvent.click(await screen.findByRole("button", { name: "Forward" }));
  await waitFor(() => expect(onForward).toHaveBeenCalledOnce());
  const sent = onForward.mock.calls[0]![0];
  expect(sent).toMatchObject({ title: "Forward", to: "", subject: "Fwd: Re: Lease terms", attachments: [held] });
  expect(sent.quote).toMatch(/^-{10} Forwarded message -{9}\nFrom: Sender m1\n[^]*\n\nWords of m1$/);
  expect(sent.about).toBe("Map.png could not be attached. Film.mov was not attached. This file is larger than 3 MB.");
  expect(attach).toHaveBeenCalledOnce();
});

it("shows a reply once it is sent, keeps what is open, and ignores other conversations", async () => {
  show({ truncated: false, earlier: [], items: [message("m1"), message("m2")] });
  expect(await toggle("m2")).toHaveAttribute("aria-expanded", "true");
  act(() => { sent.tell(box, "another"); sent.tell({ ...box, connection: "slot-b" }, "m2"); });
  expect(conversation).toHaveBeenCalledTimes(1);
  // A failed read leaves the conversation as it was.
  conversation.mockRejectedValueOnce(new Error("offline"));
  await act(async () => { sent.tell(box, "m2"); });
  expect(await toggle("m2")).toHaveAttribute("aria-expanded", "true");
  conversation.mockResolvedValueOnce({ truncated: false, earlier: [], items: [message("m1"), message("m2"), message("m3")] });
  await act(async () => { sent.tell(box, "m2"); });
  expect(await toggle("m3")).toHaveAttribute("aria-expanded", "true");
  expect(await toggle("m2")).toHaveAttribute("aria-expanded", "true");
});
