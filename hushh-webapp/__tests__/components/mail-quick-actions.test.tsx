import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MailQuickActions } from "@/components/gmail/mail-quick-actions";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const service = vi.hoisted(() => ({ search: vi.fn(), open: vi.fn(), folderCounts: vi.fn().mockRejectedValue(new Error("Unavailable")) }));
const external = vi.hoisted(() => vi.fn());
vi.mock("@/lib/services/mail-followups-service", () => ({ MailFollowupsService: service }));
vi.mock("@/lib/utils/browser-navigation", () => ({ openExternalUrl: external }));

const box = { windowDays: 7, account: "account-a", connection: "grant-a", address: "owner+work@example.test" };
const rolling = (days: number) => Math.floor(Date.now() / 1000) - days * 86400;
const lastWeek = rolling(7) - 45;
const item = { source: "ms1.abcdefghijklmnop", sender: "Lee", subject: "Project brief" };
const gmail = "https://mail.google.com/mail/?authuser=owner%2Bwork%40example.test";
const button = (name: string) => screen.getByRole("button", { name });

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("Mail shortcuts", () => {
  it("offers five labelled touch targets and never defaults to another Google account", () => {
    render(<MailQuickActions />);
    const group = screen.getByRole("group", { name: "Mail shortcuts" });
    expect(within(group).getAllByRole("button")).toHaveLength(5);
    for (const name of ["Inbox", "Sent", "Drafts", "Search", "Compose"]) {
      expect(button(name)).toBeVisible();
      expect(button(name).hasAttribute("disabled")).toBe(true);
    }
    expect(external).not.toHaveBeenCalled();
  });

  it.each(["Inbox", "Sent", "Drafts"])("opens %s with the verified mailbox", async (name) => {
    service.search.mockResolvedValue({ items: [] });
    render(<MailQuickActions mailbox={box} />);
    fireEvent.click(button(name));
    expect(await screen.findByText(name === "Inbox" ? "No Inbox messages today." : "No messages found.")).toBeTruthy();
    const query = name === "Inbox" ? expect.stringMatching(/^in:inbox after:\d+ before:\d+$/) : `in:${name.toLowerCase()}`;
    expect(service.search).toHaveBeenCalledWith(box, query, expect.any(AbortSignal));
    expect(external).not.toHaveBeenCalled();
  });

  it("searches only on submit, opens a result locally, and preserves the list on Back", async () => {
    service.search.mockResolvedValue({ items: [item] });
    service.open.mockResolvedValue({ ...item, body: "Review the proposal.", body_truncated: false, files: [] });
    render(<MailQuickActions mailbox={box} />);
    fireEvent.click(button("Search"));
    const input = await screen.findByRole("searchbox", { name: "Search mail" });
    fireEvent.change(input, { target: { value: " from:lee " } });
    expect(service.search).not.toHaveBeenCalled();
    fireEvent.submit(screen.getByRole("search"));
    fireEvent.click(await screen.findByRole("button", { name: /Project brief/ }));
    expect(await screen.findByText("Review the proposal.")).toBeTruthy();
    expect(service.search).toHaveBeenCalledWith(box, "from:lee", expect.any(AbortSignal));
    expect(service.open).toHaveBeenCalledWith(box, item.source, expect.any(AbortSignal));
    fireEvent.click(button("Back to results"));
    expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe(" from:lee ");
    expect(screen.queryByText("Review the proposal.")).toBeNull();
    expect(service.search).toHaveBeenCalledTimes(1);
    expect(external).not.toHaveBeenCalled();
  });

  it("aborts stale work on reconnect and discards results on vault rotation", async () => {
    let finish!: (page: { items: typeof item[] }) => void;
    service.search.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValue({ items: [item] });
    const { rerender } = render(<MailQuickActions mailbox={box} />);
    fireEvent.click(button("Inbox"));
    const signal = service.search.mock.calls[0]![2];
    rerender(<MailQuickActions mailbox={{ ...box, connection: "grant-b" }} />);
    expect(signal.aborted).toBe(true);
    await act(async () => finish({ items: [item] }));
    expect(screen.queryByText(item.subject)).toBeNull();
    fireEvent.click(button("Sent"));
    expect(await screen.findByText(item.subject)).toBeTruthy();
    act(advanceVaultSessionEpoch);
    expect(screen.queryByText(item.subject)).toBeNull();
  });

  it("closes with Escape, cancels in-flight mail, and restores the initiating button", async () => {
    service.search.mockReturnValueOnce(new Promise(() => {}));
    render(<MailQuickActions mailbox={box} />);
    const inbox = button("Inbox");
    fireEvent.click(inbox);
    fireEvent.keyDown(await screen.findByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(inbox));
    expect(service.search.mock.calls[0]![2].aborted).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("distinguishes failure from empty results and retries the scoped read", async () => {
    service.search.mockRejectedValueOnce(new Error("sensitive details")).mockResolvedValueOnce({ items: [] });
    render(<MailQuickActions mailbox={box} />);
    fireEvent.click(button("Sent"));
    expect((await screen.findByRole("alert")).textContent).not.toContain("sensitive details");
    fireEvent.click(button("Try again"));
    expect(await screen.findByText("No messages found.")).toBeTruthy();
    expect(service.search).toHaveBeenCalledTimes(2);
    expect(service.search).toHaveBeenLastCalledWith(box, "in:sent", expect.any(AbortSignal));
  });

  it("links to the selected shared account and honors the shared compose callback", async () => {
    const compose = vi.fn();
    render(<MailQuickActions accountEmail={box.address} onCompose={compose} />);
    for (const name of ["Inbox", "Sent", "Drafts"]) {
      fireEvent.click(button(name));
      const destination = String(external.mock.lastCall?.[0]);
      if (name === "Inbox") {
        expect(decodeURIComponent(destination)).toMatch(/^https:\/\/mail\.google\.com\/mail\/\?authuser=owner\+work@example\.test#search\/in:inbox after:\d+ before:\d+$/);
      } else {
        expect(destination).toBe(`${gmail}#${name.toLowerCase()}`);
      }
    }
    fireEvent.click(button("Compose"));
    expect(compose).toHaveBeenCalledTimes(1);
    fireEvent.click(button("Search"));
    fireEvent.change(await screen.findByRole("searchbox"), { target: { value: "report #1" } });
    fireEvent.submit(screen.getByRole("search"));
    expect(external).toHaveBeenLastCalledWith(`${gmail}#search/report%20%231`);
    expect(service.search).not.toHaveBeenCalled();
  });

  it("does not route an unknown account to the default Gmail session", () => {
    render(<MailQuickActions accountEmail="unknown" />);
    fireEvent.click(button("Compose"));
    expect(external).not.toHaveBeenCalled();
  });

  it("adds verified folder counts, routes All Mail results to their origin and chooses a sender", async () => {
    const other = { windowDays: 30, account: "account-b", connection: "grant-b", address: "other@example.test", historySince: 1700000000 };
    service.folderCounts.mockResolvedValueOnce({ inbox: 10, drafts: 2, inbox_after: lastWeek, inbox_days: 7 })
      .mockResolvedValueOnce({ inbox: 4, drafts: 1, inbox_after: 1700000000, inbox_days: null });
    service.search.mockResolvedValueOnce({ items: [] }).mockResolvedValueOnce({ items: [item] });
    service.open.mockResolvedValue({ ...item, body: "Read with the second grant.", body_truncated: false, files: [] });
    render(<MailQuickActions mailbox={box} mailboxes={[box, other]} />);
    expect(await within(button("Drafts")).findByText("3")).toBeVisible();
    expect(button("Inbox")).toHaveTextContent(/^Inbox$/);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "proposal" } });
    fireEvent.submit(screen.getByRole("search"));
    fireEvent.click(await screen.findByText(item.subject));
    expect(service.open).toHaveBeenCalledWith(other, item.source, expect.any(AbortSignal));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(button("Compose"));
    expect(external).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByText(other.address));
    expect(external).toHaveBeenCalledWith("https://mail.google.com/mail/?authuser=other%40example.test&view=cm&fs=1");
  });

  it("hides incomplete counts and marks partial All Mail results", async () => {
    const other = { windowDays: 30, account: "account-b", connection: "grant-b", address: "other@example.test" };
    service.folderCounts.mockResolvedValueOnce({ inbox: 10, drafts: 2 }).mockRejectedValueOnce(new Error());
    service.search.mockResolvedValueOnce({ items: [item] }).mockRejectedValueOnce(new Error());
    render(<MailQuickActions mailbox={box} mailboxes={[box, other]} />);
    fireEvent.click(button("Inbox"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Some mailboxes");
    expect(screen.queryByText("10")).toBeNull();
    expect(screen.getByText(item.subject)).toBeVisible();
  });

  it("only requests today's Inbox and honors a mailbox connected after midnight", async () => {
    const now = new Date(2026, 11, 22, 12);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const midnight = new Date(2026, 11, 22).getTime() / 1000;
    const tomorrow = new Date(2026, 11, 23).getTime() / 1000;
    const historySince = midnight + 3600;
    const other = { ...box, account: "other", connection: "grant-b", historySince };
    service.folderCounts.mockResolvedValueOnce({ inbox: 1024, drafts: 3 })
      .mockResolvedValueOnce({ inbox: 4, drafts: 1 });
    service.search.mockResolvedValue({ items: [] });
    render(<MailQuickActions mailbox={box} mailboxes={[box, other]} />);
    expect(await within(button("Drafts")).findByText("4")).toBeVisible();
    expect(button("Inbox")).toHaveTextContent(/^Inbox$/);
    fireEvent.click(button("Inbox"));
    expect(await screen.findByText("No Inbox messages today.")).toBeVisible();
    expect(service.search).toHaveBeenCalledWith(box, `in:inbox after:${midnight - 1} before:${tomorrow}`, expect.any(AbortSignal));
    expect(service.search).toHaveBeenCalledWith(other, `in:inbox after:${historySince} before:${tomorrow}`, expect.any(AbortSignal));
  });

  it.each([
    { inbox: 789, drafts: 2 },
    { inbox: 789, drafts: 2, inbox_after: rolling(30), inbox_days: 30 },
    { inbox: 789, drafts: 2, inbox_after: rolling(30), inbox_days: 7 },
    { inbox: null, drafts: 2, inbox_after: lastWeek, inbox_days: 7 },
  ])("keeps all drafts and omits unverified or incomplete unread counts (%#)", async counts => {
    const other = { ...box, account: "other", connection: "grant-b" };
    service.folderCounts.mockResolvedValueOnce(counts)
      .mockResolvedValueOnce({ inbox: 5, drafts: 1, inbox_after: lastWeek, inbox_days: 7 });
    render(<MailQuickActions mailbox={box} mailboxes={[box, other]} />);
    expect(await screen.findByText("3")).toBeVisible();
    expect(button("Inbox")).toHaveTextContent(/^Inbox$/);
  });

  it("discards old ranges immediately and coalesces frames for the same sync minute", async () => {
    service.folderCounts.mockResolvedValueOnce({ inbox: 14, drafts: 2, inbox_after: lastWeek, inbox_days: 7 })
      .mockResolvedValueOnce({ inbox: 93, drafts: 5, inbox_after: rolling(30), inbox_days: 30 });
    const props = (windowDays: number, lastSyncedAt: number) =>
      <MailQuickActions mailbox={box} mailboxes={[{ ...box, windowDays, lastSyncedAt }]} />;
    const { rerender } = render(props(7, 120));
    expect(await within(button("Drafts")).findByText("2")).toBeVisible();
    const signal = service.folderCounts.mock.calls[0]![1];
    rerender(props(7, 121));
    expect(service.folderCounts).toHaveBeenCalledTimes(1);
    rerender(props(30, 122));
    expect(signal.aborted).toBe(true);
    expect(within(button("Drafts")).queryByText("2")).toBeNull();
    expect(await within(button("Drafts")).findByText("5")).toBeVisible();
  });

  it("shows the first mailbox immediately and marks partial results when another times out", async () => {
    vi.useFakeTimers();
    const other = { ...box, account: "other", connection: "grant-b" };
    service.folderCounts.mockReturnValueOnce(new Promise(() => {}));
    service.search.mockResolvedValueOnce({ items: [item] }).mockReturnValueOnce(new Promise(() => {}));
    render(<MailQuickActions mailbox={box} mailboxes={[box, other]} />);
    fireEvent.click(button("Inbox"));
    expect(screen.getByText("Loading mail…")).toBeVisible();
    await act(async () => {});
    expect(screen.getByText("Checking remaining mailboxes…")).toBeVisible();
    expect(screen.getByRole("status").querySelector("svg")).toBeVisible();
    expect(screen.getByText(item.subject)).toBeVisible();
    act(() => vi.advanceTimersByTime(25_000));
    expect(service.search.mock.calls[1]![2].aborted).toBe(true);
    expect(screen.getByRole("alert")).toHaveTextContent("Some mailboxes");
    expect(screen.getByText(item.subject)).toBeVisible();
  });

  it("shows a retry for a stalled shortcut without waiting for counts", () => {
    vi.useFakeTimers();
    service.folderCounts.mockReturnValueOnce(new Promise(() => {}));
    service.search.mockReturnValueOnce(new Promise(() => {}));
    render(<MailQuickActions mailbox={box} />);
    fireEvent.click(button("Drafts"));
    expect(screen.getByText("Loading mail…")).toBeVisible();
    act(() => vi.advanceTimersByTime(25_000));
    expect(button("Try again")).toBeVisible();
    expect(screen.queryByText("No messages found.")).toBeNull();
  });

  it("opens compose for the verified private address alone", () => {
    const compose = vi.fn();
    render(<MailQuickActions mailbox={box} accountEmail="other@example.test" onCompose={compose} />);
    fireEvent.click(button("Compose"));
    expect(external).toHaveBeenCalledWith(`${gmail}&view=cm&fs=1`);
    expect(compose).not.toHaveBeenCalled();
  });
});
