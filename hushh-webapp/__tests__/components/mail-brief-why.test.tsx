/**
 * "Why this?" opens the exact message the card rests on, read fresh from the
 * connected mailbox for that account, with the quoted words marked in it.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MailWhySheet, type WhyTarget } from "@/components/gmail/mail-brief-why";
import { MailOverviewError } from "@/lib/mail/mail-overview-client";
import { forgetPreparedMessages } from "@/lib/mail/prepared-message";

const client = vi.hoisted(() => ({ openMailMessage: vi.fn() }));
vi.mock("@/lib/mail/mail-overview-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mail/mail-overview-client")>()),
  ...client,
}));

const sid = (name: string) => `ms1.${name.padEnd(24, "x")}`;
const QUOTE = "I will send the final brand assets by 21 Nov";

const target = (over: Partial<WhyTarget> = {}): WhyTarget => ({
  title: "Get the final brand assets",
  reason: "Maya said she would send them by 21 Nov and nothing has arrived.",
  evidence: [
    { sourceId: sid("promise"), from: "Maya Rao", on: "2026-11-19", direction: "received", quote: QUOTE },
    { sourceId: sid("mine"), from: "You", on: "2026-11-18", direction: "sent", quote: "Could you send the brand assets" },
  ],
  ...over,
});

const opened = (over: Record<string, unknown> = {}) => ({
  account: "acct-1",
  message: {
    sourceId: sid("promise"),
    subject: "Brand assets",
    sender: "Maya Rao",
    receivedAt: "2026-11-19T10:00:00+00:00",
    unread: false,
    body: `Hi,\n\nThanks for the call. ${QUOTE}.\n\nMaya`,
    bodyTruncated: false,
    ...over,
  },
});

function mount(t: WhyTarget | null = target(), extra: Partial<Parameters<typeof MailWhySheet>[0]> = {}) {
  const handlers = { onClose: vi.fn(), onReconnect: vi.fn(), onUnlock: vi.fn() };
  const view = render(
    <MailWhySheet target={t} vaultOwnerToken="HCT:token" expectedAccount="acct-1" {...handlers} {...extra} />,
  );
  return { ...view, ...handlers };
}

// A message read earlier is reused for a short while, so each test starts with none held.
beforeEach(() => {
  forgetPreparedMessages();
  client.openMailMessage.mockReset();
});
afterEach(cleanup);

describe("the evidence", () => {
  it("shows one quote for repeats on the same day and keeps other sources accessible", async () => {
    const proof = target().evidence[0]!;
    mount(target({ evidence: [
      proof, proof, { ...proof, sourceId: sid("two"), quote: "  " + QUOTE },
      { ...proof, sourceId: sid("three") }, { ...proof, on: "2026-11-17" },
      { ...proof, from: "Ben" }, { ...proof, quote: "I need another day." },
    ] }));
    expect(screen.getAllByRole("listitem")).toHaveLength(4);
    fireEvent.click(screen.getByText("2 more copies"));
    client.openMailMessage.mockResolvedValue(opened({ sourceId: sid("three") }));
    fireEvent.click(screen.getByRole("button", { name: "View copy 3" }));
    expect(await screen.findByTestId("brief-message")).toBeVisible();
    expect(JSON.stringify(client.openMailMessage.mock.calls)).toContain(sid("three"));
  });

  it("lists the reason and each message behind the card, in the owner's own words", () => {
    mount();

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/Maya said she would send them/)).toBeVisible();
    expect(within(dialog).getByText(`“${QUOTE}”`)).toBeVisible();
    expect(within(dialog).getByText("Maya Rao · 19 Nov 2026")).toBeVisible();
    // The owner's own message is labelled as theirs, not as a counterpart's.
    expect(within(dialog).getByText("You wrote · 18 Nov 2026")).toBeVisible();
    expect(client.openMailMessage).not.toHaveBeenCalled();
  });

  it("says which email said it first and which email changed it, when two conversations are behind a finding", () => {
    mount(
      target({
        evidence: [
          { sourceId: sid("order"), from: "Northwind", on: "2026-11-30", direction: "received", quote: "delivered on 16 Dec 2026", role: "original" },
          { sourceId: sid("moved"), from: "Northwind", on: "2026-12-05", direction: "received", quote: "will now arrive on 21 Dec 2026", role: "update" },
        ],
      }),
    );
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Original email · Northwind · 30 Nov 2026")).toBeVisible();
    expect(within(dialog).getByText("Later email · Northwind · 5 Dec 2026")).toBeVisible();
  });

  it("reads nothing until a message is asked for", () => {
    mount(null);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(client.openMailMessage).not.toHaveBeenCalled();
  });
});

describe("View email", () => {
  it("reads the exact message for this account and marks the quoted words in it", async () => {
    client.openMailMessage.mockResolvedValue(opened());
    mount();

    fireEvent.click(screen.getAllByRole("button", { name: "View email" })[0]!);

    const body = await screen.findByTestId("brief-message-body");
    expect(client.openMailMessage).toHaveBeenCalledWith(
      expect.objectContaining({ vaultOwnerToken: "HCT:token", expectedAccount: "acct-1", sourceId: sid("promise") }),
    );
    expect(within(body).getByTestId("brief-quote-mark")).toHaveTextContent(QUOTE);
    // Plain text, never markup: the page does not render the message as HTML.
    expect(body.querySelector("a, img, script, style")).toBeNull();
  });

  it("shows each link as one short blue link to the whole address, and still marks the quote around it", async () => {
    const address = `https://track.example.test/click/very/long/path?ref=${"abc".repeat(12)}`;
    client.openMailMessage.mockResolvedValue(
      opened({ body: `Hi,\n\nThanks for the call. ${QUOTE}.\nSee ${address}, www.example.test/brand-assets and javascript:alert(1)\n\nMaya` }),
    );
    mount();
    fireEvent.click(screen.getAllByRole("button", { name: "View email" })[0]!);

    const body = await screen.findByTestId("brief-message-body");
    const links = within(body).getAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([address, "https://www.example.test/brand-assets"]);
    expect(links[0]).toHaveTextContent("track.example.test/click/very/long/path");
    expect(links[0]).toHaveAttribute("target", "_blank");
    expect(links[0]).toHaveAttribute("rel", "noopener noreferrer");
    expect(body).not.toHaveTextContent("abcabcabcabc");
    // Only web and mail addresses become links.
    expect(body).toHaveTextContent("javascript:alert(1)");
    expect(within(body).getByTestId("brief-quote-mark")).toHaveTextContent(QUOTE);
  });

  it("keeps the whole link inside the marked words when the quote ends in it", async () => {
    const quote = "by 21 Nov at https://assets.example.test/brand/final-2026";
    client.openMailMessage.mockResolvedValue(opened({ body: `Hi,\nI will send the final brand assets ${quote} today.` }));
    mount(target({ evidence: [{ sourceId: sid("promise"), from: "Maya Rao", on: "2026-11-19", direction: "received", quote }] }));
    fireEvent.click(screen.getAllByRole("button", { name: "View email" })[0]!);
    const mark = await screen.findByTestId("brief-quote-mark");
    expect(within(mark).getByRole("link")).toHaveAttribute("href", "https://assets.example.test/brand/final-2026");
  });

  it("marks the quote even when the message wraps its words differently", async () => {
    client.openMailMessage.mockResolvedValue(opened({ body: "I will send the\nfinal brand  assets by 21 Nov, promise." }));
    mount();
    fireEvent.click(screen.getAllByRole("button", { name: "View email" })[0]!);
    expect(await screen.findByTestId("brief-quote-mark")).toHaveTextContent(/I will send the\s+final brand\s+assets by 21 Nov/);
  });

  it("goes back to the list without losing it", async () => {
    client.openMailMessage.mockResolvedValue(opened());
    mount();
    fireEvent.click(screen.getAllByRole("button", { name: "View email" })[0]!);
    await screen.findByTestId("brief-message-body");

    fireEvent.click(screen.getByRole("button", { name: /Back/ }));
    expect(screen.getAllByRole("button", { name: "View email" })).toHaveLength(2);
  });

  it("opens a confirmed sent email directly, with no list and no quote to mark", async () => {
    client.openMailMessage.mockResolvedValue(opened({ sourceId: sid("sentmail"), body: "Attached is the pricing sheet." }));
    mount(
      target({
        title: "Pricing sheet sent to Priya",
        reason: undefined,
        openFirst: true,
        evidence: [{ sourceId: sid("sentmail"), from: "You", on: "2026-11-22", direction: "sent", quote: "" }],
      }),
    );

    expect(await screen.findByTestId("brief-message-body")).toHaveTextContent("Attached is the pricing sheet.");
    expect(client.openMailMessage).toHaveBeenCalledWith(expect.objectContaining({ sourceId: sid("sentmail") }));
    expect(screen.queryByRole("button", { name: /Back/ })).toBeNull();
    expect(screen.queryByTestId("brief-quote-mark")).toBeNull();
  });
});

describe("when the message cannot be shown", () => {
  it("says it can't be opened, and retries on request", async () => {
    client.openMailMessage.mockRejectedValueOnce(new MailOverviewError("source_unavailable"));
    mount();
    fireEvent.click(screen.getAllByRole("button", { name: "View email" })[0]!);

    expect(await screen.findByRole("alert")).toHaveTextContent("can't be opened");
    expect(screen.queryByTestId("brief-message-body")).toBeNull();
  });

  it("retries a temporary failure", async () => {
    client.openMailMessage.mockRejectedValueOnce(new MailOverviewError("retryable")).mockResolvedValueOnce(opened());
    mount();
    fireEvent.click(screen.getAllByRole("button", { name: "View email" })[0]!);
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("brief-message-body")).toBeVisible();
    expect(client.openMailMessage).toHaveBeenCalledTimes(2);
  });

  it("asks to reconnect, or to unlock, when that is the reason", async () => {
    client.openMailMessage.mockRejectedValueOnce(new MailOverviewError("reconnect_required"));
    const first = mount();
    fireEvent.click(screen.getAllByRole("button", { name: "View email" })[0]!);
    fireEvent.click(await screen.findByRole("button", { name: "Reconnect" }));
    expect(first.onReconnect).toHaveBeenCalled();
    first.unmount();

    const second = mount(target(), { vaultOwnerToken: null });
    fireEvent.click(screen.getAllByRole("button", { name: "View email" })[0]!);
    fireEvent.click(await screen.findByRole("button", { name: "Unlock" }));
    expect(second.onUnlock).toHaveBeenCalled();
    expect(client.openMailMessage).toHaveBeenCalledTimes(1); // never asked without a vault token
  });

  it("never shows a message from another account", async () => {
    client.openMailMessage.mockRejectedValueOnce(new MailOverviewError("account_changed"));
    mount();
    fireEvent.click(screen.getAllByRole("button", { name: "View email" })[0]!);

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/account changed/i));
    expect(screen.queryByTestId("brief-message-body")).toBeNull();
  });
});

describe("a private mailbox reads the email first and the summary beside it", () => {
  const original = {
    sourceId: sid("promise"),
    subject: "Brand assets",
    sender: "Maya Rao",
    receivedAt: null,
    unread: false,
    body: `Hi,\n\n${QUOTE}.\n\nMaya`,
    bodyTruncated: false,
  };
  // A long mail leads with its summary; a short one is its own summary and asks for none.
  const longBody = `Hi,\n\n${QUOTE}.\n\n${"The brand assets include the logo files, the colour guide and the type specimens. ".repeat(14)}\n\nMaya`;
  const long = { ...original, body: longBody };
  const single = () => target({ openFirst: true, evidence: [target().evidence[0]!] });

  it("shows a short email in full and asks for no summary at all", async () => {
    const readMessage = vi.fn().mockResolvedValue(original);
    const readSummary = vi.fn();
    mount(single(), { readMessage, readSummary, vaultOwnerToken: null });

    expect(await screen.findByTestId("brief-message-body")).toHaveTextContent("final brand assets");
    expect(screen.queryByTestId("brief-summary")).toBeNull();
    expect(screen.queryByText("Summarising…")).toBeNull();
    expect(screen.queryByTestId("brief-show-full")).toBeNull();
    expect(readSummary).not.toHaveBeenCalled();
  });

  it("leads a long email with its summary and opens the whole mail on request", async () => {
    let finish: (text: string) => void = () => undefined;
    const readMessage = vi.fn().mockResolvedValue(long);
    const readSummary = vi.fn(() => new Promise<string>((resolve) => (finish = resolve)));
    mount(single(), { readMessage, readSummary, vaultOwnerToken: null });

    expect(await screen.findByText("Summarising…")).toBeVisible();
    expect(screen.queryByTestId("brief-message-body")).toBeNull();
    finish("Maya will send the brand assets by 21 Nov.");
    expect(await screen.findByTestId("brief-summary")).toHaveTextContent("Maya will send the brand assets by 21 Nov.");
    expect(screen.queryByTestId("brief-message-body")).toBeNull();

    fireEvent.click(screen.getByTestId("brief-show-full"));
    expect(await screen.findByTestId("brief-message-body")).toHaveTextContent("final brand assets");
    expect(screen.getByTestId("brief-show-less")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("still opens the whole email when the summary of a long mail cannot be made", async () => {
    const readMessage = vi.fn().mockResolvedValue(long);
    const readSummary = vi.fn().mockRejectedValue(new Error("model unavailable"));
    mount(single(), { readMessage, readSummary, vaultOwnerToken: null });

    expect(await screen.findByTestId("brief-message-body")).toHaveTextContent("final brand assets");
    await waitFor(() => expect(readSummary).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByText("Summarising…")).toBeNull());
    expect(screen.queryByTestId("brief-summary")).toBeNull();
    expect(screen.queryByTestId("brief-show-full")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("asks for no summary while the email itself has not been read", async () => {
    const readMessage = vi.fn().mockRejectedValue(new MailOverviewError("retryable"));
    const readSummary = vi.fn();
    mount(single(), { readMessage, readSummary, vaultOwnerToken: null });

    expect(await screen.findByRole("alert")).toHaveTextContent("Try again");
    expect(readSummary).not.toHaveBeenCalled();
  });
});

describe("an opened email reads like a mail app", () => {
  const body = [
    "Hi, here are the files: https://drive.example.com/folder/abc and https://docs.example.com/d/xyz",
    "",
    "On Thu, 6 Nov 2026 at 10:00, Akshat <akshat@example.com> wrote:",
    "> Please send the October timesheet.",
    "> Also the invoice.",
  ].join("\n");
  const withHistory = {
    sourceId: sid("promise"),
    subject: "Timesheet and Invoice for October 2026",
    sender: "Akshat",
    receivedAt: null,
    unread: false,
    body,
    bodyTruncated: false,
    files: [
      { name: "Timesheet-Oct.pdf", size: 52_224 },
      { name: "Invoice-Oct.xlsx", size: null },
    ],
  };
  const single = () => target({ openFirst: true, evidence: [{ ...target().evidence[0]!, quote: "" }] });

  it("makes every link clickable in a new tab", async () => {
    mount(single(), { readMessage: vi.fn().mockResolvedValue(withHistory), vaultOwnerToken: null });
    const message = await screen.findByTestId("brief-message-body");
    const links = within(message).getAllByRole("link");
    expect(links).toHaveLength(2);
    for (const link of links) {
      expect(link).toHaveAttribute("target", "_blank");
      expect(link.getAttribute("rel")).toContain("noopener");
    }
    expect(links[0]).toHaveAttribute("href", "https://drive.example.com/folder/abc");
  });

  it("folds the quoted history and shows it, readable, on request", async () => {
    mount(single(), { readMessage: vi.fn().mockResolvedValue(withHistory), vaultOwnerToken: null });
    const message = await screen.findByTestId("brief-message-body");
    expect(message).not.toHaveTextContent("October timesheet");
    expect(message).not.toHaveTextContent(">");
    expect(screen.queryByTestId("brief-quoted-history")).toBeNull();

    fireEvent.click(screen.getByTestId("brief-toggle-history"));
    const history = await screen.findByTestId("brief-quoted-history");
    expect(history).toHaveTextContent("Please send the October timesheet.");
    expect(history).not.toHaveTextContent("> ");
    expect(screen.getByTestId("brief-toggle-history")).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(screen.getByTestId("brief-toggle-history"));
    expect(screen.queryByTestId("brief-quoted-history")).toBeNull();
  });

  it("lists the attachments with their names and sizes", async () => {
    mount(single(), { readMessage: vi.fn().mockResolvedValue(withHistory), vaultOwnerToken: null });
    const list = await screen.findByTestId("brief-attachments");
    expect(within(list).getByText("Timesheet-Oct.pdf")).toBeVisible();
    expect(within(list).getByText("51 KB")).toBeVisible();
    expect(within(list).getByText("Invoice-Oct.xlsx")).toBeVisible();
  });
});
