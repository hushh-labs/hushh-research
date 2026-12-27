import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MailInbox } from "@/components/gmail/mail-inbox";
import { MailSearchBox } from "@/components/gmail/mail-search";
import type { MailPlace } from "@/lib/mail/mail-inbox-sections";
import { unwindBackLayer } from "@/lib/navigation/back-layers";

const mail = vi.hoisted(() => ({ page: vi.fn() }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => true }));
vi.mock("@/lib/services/mail-inbox-service", async (original) => ({
  ...await original<typeof import("@/lib/services/mail-inbox-service")>(), MailInboxService: { page: mail.page, act: async (_box: unknown, action: string, done: string[]) => ({ action, done, failed: [] }) },
}));
vi.mock("@/lib/services/mail-followups-service", () => ({ MailFollowupsService: { conversationAhead: vi.fn(), conversation: async (_box: unknown, source: string) => ({ truncated: false, items: [
  { source, subject: "Budget", sender: "Alex Example", body: "Hello.", body_truncated: false, files: [], received_at: null },
] }), folderCounts: async () => ({ inbox: null, drafts: 0 }) } }));
vi.mock("@/lib/capacitor/native-feedback", () => ({ nativeFeedbackToast: Object.assign(vi.fn(), { error: vi.fn(), dismiss: vi.fn() }) }));

it("focuses the phone search without scrolling the page away from it", async () => {
  const focus = vi.spyOn(HTMLInputElement.prototype, "focus");
  render(<MailSearchBox boxes={[]} people={{ rows: () => [] } as never} search={null} opened onOpenChange={vi.fn()} onSearch={vi.fn()} onOpenMail={vi.fn()} onClear={vi.fn()} />);
  expect(await screen.findByRole("combobox", { name: "Search mail" })).toHaveFocus();
  expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);
});

describe("Sent on a phone", () => {
  const box = { account: "account-work", connection: "grant-work", address: "me@example.test" };
  function Mail() {
    const [section, setSection] = useState<MailPlace>("sent");
    return <MailInbox boxes={[box]} section={section} onSection={setSection} onReply={vi.fn()} onCompose={vi.fn()} onAllowChanges={vi.fn()} />;
  }
  const filter = (name: string) => within(screen.getByRole("group", { name: "Filters" })).getByRole("button", { name });
  const back = () => act(() => { expect(unwindBackLayer("/one/gmail")).toBe(true); });
  const closed = async () => {
    const sheet = screen.getByRole("dialog");
    await waitFor(() => expect(sheet).toHaveAttribute("data-state", "closed"));
    // jsdom runs no animations, so the end of this one is told to the drawer.
    const end = new Event("animationend", { bubbles: true });
    Object.defineProperty(end, "animationName", { value: getComputedStyle(sheet).animationName });
    fireEvent(sheet, end);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  };
  const typeWords = async () => {
    fireEvent.click(screen.getByRole("button", { name: "Search mail" }));
    fireEvent.change(await screen.findByRole("combobox", { name: "Search mail" }), { target: { value: "budget" } });
  };
  const narrowed = async () => {
    fireEvent.click(filter("Has attachment"));
    await waitFor(() => expect(mail.page.mock.lastCall![1]).toMatchObject({ folder: "sent", filters: { attachment: true } }));
    expect(mail.page.mock.lastCall![1].query).toBeUndefined();
    expect(screen.getByRole("region", { name: "Sent" })).toBeInTheDocument();
    expect(await screen.findByText("sent subject")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Results" })).toBeNull();
  };

  beforeEach(async () => {
    window.history.replaceState(null, "", "/one/gmail");
    mail.page.mockImplementation(async (_box, { folder, query }: { folder: string; query?: string }) => ({ next_cursor: null, total: null, items: [{
      source: `ms1.${folder}-xxxxxxxxxxxxxxxxxxxx`, thread_ref: folder, subject: query ? "found subject" : `${folder} subject`, sender: "Alex Example", sender_address: "alex@example.test",
      preview: "", received_at: "2026-12-20T12:00:00Z", unread: false, starred: false, has_attachment: true, message_count: 1,
    }] }));
    render(<Mail />);
    await screen.findByText("sent subject");
  });
  afterEach(() => { cleanup(); mail.page.mockReset(); });

  it.each([
    ["Close search", () => fireEvent.click(screen.getByRole("button", { name: "Close search" }))],
    ["Back", () => fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })],
  ])("forgets words that were not searched when it closes with %s, so a filter narrows Sent", async (_name, close) => {
    await typeWords();
    close();
    await closed();
    await narrowed();
  });

  it("forgets them too once a suggested email was opened", async () => {
    await typeWords();
    fireEvent.click(await screen.findByRole("option", { name: /found subject/ }));
    await closed();
    back();
    await narrowed();
  });

  it("closes the person chooser with Back before the filters, and gives the focus back", async () => {
    await narrowed();
    fireEvent.click(filter("To"));
    expect(screen.getByRole("textbox", { name: "Name or email address" })).toHaveFocus();
    back();
    expect(screen.queryByRole("textbox", { name: "Name or email address" })).toBeNull();
    expect(filter("To")).toHaveFocus();
    expect(filter("Has attachment")).toHaveAttribute("aria-pressed", "true");
    back();
    expect(filter("Has attachment")).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("region", { name: "Sent" })).toBeInTheDocument();
  });

  it("closes an email opened over the person chooser first", async () => {
    fireEvent.click(filter("To"));
    fireEvent.click(screen.getByRole("button", { name: /sent subject,/ }));
    expect(screen.queryByRole("region", { name: "Sent" })).toBeNull();
    back();
    expect(screen.getByRole("region", { name: "Sent" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Name or email address" })).toBeInTheDocument();
    back();
    expect(screen.queryByRole("textbox", { name: "Name or email address" })).toBeNull();
  });
});
