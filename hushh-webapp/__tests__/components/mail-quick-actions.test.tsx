import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MailQuickActions } from "@/components/gmail/mail-quick-actions";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const service = vi.hoisted(() => ({ search: vi.fn(), open: vi.fn() }));
const external = vi.hoisted(() => vi.fn());
vi.mock("@/lib/services/mail-followups-service", () => ({ MailFollowupsService: service }));
vi.mock("@/lib/utils/browser-navigation", () => ({ openExternalUrl: external }));

const box = { account: "account-a", connection: "grant-a", address: "owner+work@example.test" };
const item = { source: "ms1.abcdefghijklmnop", sender: "Lee", subject: "Project brief" };
const gmail = "https://mail.google.com/mail/?authuser=owner%2Bwork%40example.test";
const button = (name: string) => screen.getByRole("button", { name });

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Mail shortcuts", () => {
  it("offers five labelled touch targets and never defaults to another Google account", () => {
    render(<MailQuickActions />);
    const group = screen.getByRole("group", { name: "Mail shortcuts" });
    expect(within(group).getAllByRole("button")).toHaveLength(5);
    for (const name of ["Inbox", "Sent", "Drafts", "Search", "Compose"]) {
      expect(button(name).className).toContain("min-h-11");
      expect(button(name).hasAttribute("disabled")).toBe(true);
    }
    expect(external).not.toHaveBeenCalled();
  });

  it.each(["Inbox", "Sent", "Drafts"])("opens %s with the verified mailbox", async (name) => {
    service.search.mockResolvedValue({ items: [] });
    render(<MailQuickActions mailbox={box} />);
    fireEvent.click(button(name));
    expect(await screen.findByText("No messages found.")).toBeTruthy();
    expect(service.search).toHaveBeenCalledWith(box, `in:${name.toLowerCase()}`, expect.any(AbortSignal));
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
      expect(external).toHaveBeenLastCalledWith(`${gmail}#${name.toLowerCase()}`);
    }
    fireEvent.click(button("Compose"));
    expect(compose).toHaveBeenCalledTimes(1);
    fireEvent.click(button("Search"));
    fireEvent.change(await screen.findByRole("searchbox"), { target: { value: "report #1" } });
    fireEvent.click(button("Search in Gmail"));
    expect(external).toHaveBeenLastCalledWith(`${gmail}#search/report%20%231`);
    expect(service.search).not.toHaveBeenCalled();
  });

  it("does not route an unknown account to the default Gmail session", () => {
    render(<MailQuickActions accountEmail="unknown" />);
    fireEvent.click(button("Compose"));
    expect(external).not.toHaveBeenCalled();
  });

  it("opens compose for the verified private address alone", () => {
    const compose = vi.fn();
    render(<MailQuickActions mailbox={box} accountEmail="other@example.test" onCompose={compose} />);
    fireEvent.click(button("Compose"));
    expect(external).toHaveBeenCalledWith(`${gmail}&view=cm&fs=1`);
    expect(compose).not.toHaveBeenCalled();
  });
});
