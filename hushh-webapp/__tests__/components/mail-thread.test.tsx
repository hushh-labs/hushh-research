import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

import { MailThread } from "@/components/gmail/mail-thread";
import { MailFollowupsService, type MailConversationPage } from "@/lib/services/mail-followups-service";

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
  expect(screen.getByRole("button", { name: "Plan.pdf" })).toBeVisible();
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
  fireEvent.click(await screen.findByRole("button", { name: "Terms.txt" }));
  await waitFor(() => expect(document).toHaveBeenCalledWith(box, "m2", "Terms.txt", expect.anything()));
  await waitFor(() => expect(screen.getByRole("button", { name: "Terms.txt" })).toBeEnabled());
  fireEvent.click(await toggle("m1"));
  fireEvent.click(screen.getAllByRole("button", { name: "Terms.txt" })[0]!);
  await waitFor(() => expect(document).toHaveBeenLastCalledWith(box, "m1", "Terms.txt", expect.anything()));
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

it("leaves an email's pictures off until they are asked for, and remembers that when it is closed", async () => {
  const html = '<b>Hi</b><img src="https://a.test/logo" alt="Logo">';
  show({ truncated: false, items: [message("m1"), message("m2", { html })] });
  expect((await screen.findByTitle("Email")).getAttribute("srcdoc")).not.toContain("https://a.test/logo");
  fireEvent.click(screen.getByRole("button", { name: "Show images" }));
  expect(screen.getByTitle("Email").getAttribute("srcdoc")).toContain("https://a.test/logo");
  const row = document.querySelector<HTMLElement>("button[aria-expanded=true][aria-controls]")!;
  fireEvent.click(row);
  expect(screen.queryByTitle("Email")).toBeNull();
  fireEvent.click(row);
  expect(screen.getByTitle("Email").getAttribute("srcdoc")).toContain("https://a.test/logo");
  fireEvent.click(screen.getByRole("button", { name: "Hide images" }));
  expect(screen.getByTitle("Email").getAttribute("srcdoc")).not.toContain("https://a.test/logo");
});
