import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MailConversation } from "@/components/gmail/mail-conversation";
import { MailReviewDialog } from "@/components/gmail/mail-review-dialog";
import type { AttentionItem } from "@/lib/mail/mail-brief-client";

const directions = vi.hoisted(() => vi.fn());
vi.mock("@/lib/services/mail-followups-service", () => ({ MailFollowupsService: { directions } }));
afterEach(() => { cleanup(); directions.mockReset(); });
directions.mockResolvedValue([]);

const item: AttentionItem = {
  id: "request",
  kind: "follow_up",
  title: "Get the signed document",
  reason: "A signed copy is needed before the lab can proceed.",
  context: null,
  person: "Lab",
  due: null,
  term: null,
  action: { kind: "draft_followup", sourceId: "lead", draft: null },
  evidence: [
    {
      sourceId: "lead",
      from: "Lab",
      senderAddress: "lab@example.test",
      direction: "received",
      quote: "I will send a signed copy.",
      on: "2026-11-20",
    },
  ],
  obligations: [],
  origin: { address: "secondary@example.test", account: "b", connection: "b-1" },
};

it("opens the right mailbox, returns to the review list and writes only after explicit instructions", async () => {
  directions.mockResolvedValue([]);
  const select = vi.fn();
  render(<MailReviewDialog guidance items={[item]} address="primary@example.test" onClose={vi.fn()} onSelect={select} />);
  fireEvent.click(await screen.findByRole("button", { name: /Get the signed document/ }));
  const guidance = await screen.findByRole("dialog", { name: "Follow up with One" });
  expect(guidance).toHaveTextContent("secondary@example.test");
  expect(guidance).toHaveTextContent("lab@example.test");
  expect(guidance).not.toHaveTextContent("primary@example.test");
  fireEvent.click(within(guidance).getByRole("button", { name: "Back" }));
  await screen.findByRole("dialog", { name: "Emails to review" });
  fireEvent.click(screen.getByRole("button", { name: /Get the signed document/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Firm" }));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Ask before Friday." } });
  expect(select).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Write my follow-up" }));
  expect(select).toHaveBeenCalledExactlyOnceWith(item, "Ask before Friday.", "Firm");
});

it("cannot submit a disappeared message after the mailbox changes", async () => {
  directions.mockResolvedValue([]);
  const select = vi.fn();
  const props = { guidance: true, onSelect: select, onClose: vi.fn() };
  const view = render(<MailReviewDialog {...props} items={[item]} />);
  fireEvent.click(await screen.findByRole("button", { name: /Get the signed document/ }));
  await screen.findByRole("textbox");
  view.rerender(<MailReviewDialog {...props} items={[]} />);
  expect(await screen.findByText("No emails to review here.")).toBeVisible();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(select).not.toHaveBeenCalled();
});

it.each(["reply", "follow_up"] as const)("uses two choices for each tone in the correct %s thread", async (purpose) => {
  directions.mockImplementation(async (_box, _source, _title, { tone }) =>
    [`${tone} signed document update`, `${tone} signed document timing`]);
  const card = { ...item, kind: purpose };
  const select = vi.fn();
  render(<MailReviewDialog guidance items={[card]} onClose={vi.fn()} onSelect={select} />);
  fireEvent.click(await screen.findByRole("button", { name: /Get the signed document/ }));
  for (const tone of ["Professional", "Friendly", "Firm", "Brief"]) {
    fireEvent.click(await screen.findByRole("button", { name: tone }));
    const choice = await screen.findByRole("button", { name: tone + " signed document timing" });
    expect(screen.getByRole("button", { name: tone + " signed document update" })).toBeVisible();
    expect(directions).toHaveBeenLastCalledWith(item.origin, "lead", item.title, { tone, purpose }, expect.anything());
    expect(screen.getByRole("textbox")).toHaveValue("");
    expect(choice).not.toHaveAttribute("aria-pressed");
    expect(select).not.toHaveBeenCalled();
  }
  const note = purpose === "reply" ? "Brief signed document update" : "Brief signed document timing";
  fireEvent.click(screen.getByRole("button", { name: note }));
  expect(select).toHaveBeenCalledExactlyOnceWith(card, note, "Brief");
  expect(screen.getByRole("textbox")).toHaveValue("");
});

it("ignores a late answer and keeps custom text when the new tone cannot load", async () => {
  let finish!: (options: string[]) => void;
  directions.mockReturnValueOnce(new Promise<string[]>(resolve => { finish = resolve; })).mockRejectedValueOnce(new Error("offline"));
  render(<MailReviewDialog guidance items={[item]} onClose={vi.fn()} onSelect={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: /Get the signed document/ }));
  await waitFor(() => expect(directions).toHaveBeenCalledOnce());
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Ask about the lab." } });
  fireEvent.click(screen.getByRole("button", { name: "Firm" }));
  await screen.findByText(/Suggestions are unavailable/);
  await act(async () => finish(["Old choice one", "Old choice two"]));
  expect(screen.queryByText(/Old choice/)).toBeNull();
  expect(screen.getByRole("textbox")).toHaveValue("Ask about the lab.");
});

it("opens exact evidence first and binds each attachment to its own email", () => {
  const download = vi.fn();
  const original = {
    source: "original", sender: "Sam", body: "The original message", body_truncated: false,
    files: ["Terms.txt"], subject: "Terms", to: "owner@example.test",
  };
  const reply = { ...original, source: "reply", sender: "Owner", body: "The later reply" };
  render(<MailConversation source="original" title="Review the terms" address="owner@example.test"
    page={{ items: [original, reply], truncated: true }} busy={false} onDownload={download} />);
  expect(screen.getByText("The original message")).toBeVisible();
  expect(screen.getByText("The later reply")).not.toBeVisible();
  expect(screen.getByRole("status")).toHaveTextContent("Showing part");
  fireEvent.click(screen.getByRole("button", { name: "Terms.txt" }));
  expect(download).toHaveBeenCalledWith("Terms.txt", "original");
  fireEvent.click(screen.getByRole("button", { name: "Owner" }));
  expect(screen.getByText("The later reply")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Terms.txt" }));
  expect(download).toHaveBeenLastCalledWith("Terms.txt", "reply");
});
