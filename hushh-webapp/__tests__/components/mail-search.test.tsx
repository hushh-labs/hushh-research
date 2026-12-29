import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MailInbox } from "@/components/gmail/mail-inbox";
import { MailSearchBox } from "@/components/gmail/mail-search";
import { filtersForAgent } from "@/lib/mail/mail-filters";
import type { MailInboxPage, MailInboxRow } from "@/lib/mail/mail-inbox-model";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const mail = vi.hoisted(() => ({ page: vi.fn(), act: vi.fn(), conversation: vi.fn() }));
vi.mock("@/lib/services/mail-inbox-service", async (original) => ({
  ...await original<typeof import("@/lib/services/mail-inbox-service")>(), MailInboxService: { page: mail.page, act: mail.act },
}));
vi.mock("@/lib/services/mail-followups-service", () => ({ MailFollowupsService: { conversation: mail.conversation, conversationAhead: () => undefined, folderCounts: async () => ({ inbox: null, drafts: 0 }) } }));
vi.mock("@/lib/capacitor/native-feedback", () => ({ nativeFeedbackToast: Object.assign(vi.fn(), { error: vi.fn(), dismiss: vi.fn(), noticeText: vi.fn() }) }));

const box = { account: "account-work", connection: "grant-work", address: "me@example.test" };
const mailRow = (name: string, over: Partial<MailInboxRow> = {}): MailInboxRow => ({
  source: `ms1.${name}-xxxxxxxxxxxxxxxxxxxx`, thread_ref: name, subject: `${name} subject`, sender: "Maya Rao", sender_address: "maya.rao@example.test",
  preview: "", received_at: "2026-12-20T12:00:00Z", unread: false, starred: false, has_attachment: false, message_count: 1, ...over,
});
const inbox = [mailRow("lunch"), mailRow("bill", { sender: "Orbit", sender_address: "billing@orbit.test" }), mailRow("mine", { sender: "Me", sender_address: box.address })];
const answer = (items: MailInboxRow[]): MailInboxPage => ({ items, next_cursor: null, total: null });
const queries = () => mail.page.mock.calls.map((call) => call[1].query).filter(Boolean);
const show = () => render(<MailInbox boxes={[box]} onReply={vi.fn()} onCompose={vi.fn()} onAllowChanges={vi.fn()} />);
const field = () => screen.getByRole("combobox", { name: "Search mail" });
const type = (value: string) => fireEvent.change(field(), { target: { value } });
const pause = () => act(async () => { await vi.advanceTimersByTimeAsync(260); });

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  mail.page.mockImplementation(async (_box, { query }: { query?: string }) => answer(query ? [mailRow("found", { has_attachment: true }), mailRow("also")] : inbox));
  mail.act.mockImplementation(async (_box, action, sources) => ({ action, done: sources, failed: [] }));
  mail.conversation.mockResolvedValue({ truncated: false, items: [{ source: "ms1.opened", subject: "Opened", sender: "Maya Rao", body: "Hello.", body_truncated: false, files: [], received_at: null }] });
  window.history.replaceState(null, "", "/one/gmail");
  show();
  await act(async () => undefined);
  fireEvent.focus(field());
});
afterEach(() => { cleanup(); advanceVaultSessionEpoch(); vi.useRealTimers(); for (const mock of Object.values(mail)) mock.mockReset(); });

describe("Mail search", () => {
  it("waits for a pause, then offers people, a few emails and every result", async () => {
    type("ma"); type("may");
    expect(queries()).toEqual([]);
    // People come from mail already loaded, so they are there at once.
    expect(screen.getByRole("option", { name: "Maya Rao, maya.rao@example.test" })).toBeVisible();
    await pause();
    // Gmail does not match part of a word, so the person's address is asked for as well.
    expect(queries()).toEqual(["{(may) from:maya.rao@example.test}"]);
    expect(within(screen.getByRole("listbox")).getAllByRole("option").map((option) => option.getAttribute("aria-label"))).toEqual([
      "Maya Rao, maya.rao@example.test", expect.stringMatching(/^Maya Rao, found subject, Dec 20, has attachment$/), expect.stringMatching(/also subject/), "All results for may",
    ]);
  });

  it("drops an answer to letters that were typed over", async () => {
    let late!: (page: MailInboxPage) => void;
    mail.page.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
    type("lunch"); await pause();
    const { signal } = { signal: mail.page.mock.lastCall![2] as AbortSignal };
    type("bill"); await pause();
    expect(signal.aborted).toBe(true);
    await act(async () => late(answer([mailRow("stale")])));
    expect(screen.queryByRole("option", { name: /stale/ })).toBeNull();
    expect(screen.getByRole("option", { name: /found subject/ })).toBeVisible();
  });

  it("keeps the highlighted option when emails arrive above it", async () => {
    type("may");
    fireEvent.keyDown(field(), { key: "ArrowUp" });
    const everything = () => screen.getByRole("option", { name: "All results for may" });
    expect(everything()).toHaveAttribute("aria-selected", "true");
    await pause();
    expect(screen.getByRole("option", { name: /found subject/ })).toHaveAttribute("aria-selected", "false");
    expect(everything()).toHaveAttribute("aria-selected", "true");
    expect(field()).toHaveAttribute("aria-activedescendant", everything().id);
    fireEvent.keyDown(field(), { key: "Enter" });
    await act(async () => undefined);
    // Enter lists every result. It never opens the email that took the old place.
    expect(mail.conversation).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Clear search" })).toBeVisible();
  });

  it("never offers emails of the mailbox that was chosen before", async () => {
    cleanup();
    const home = { account: "account-home", connection: "grant-home", address: "me@home.test" };
    const people = { rows: () => [], near: () => [] } as unknown as Parameters<typeof MailSearchBox>[0]["people"];
    const of = (boxes: (typeof box)[]) => (
      <MailSearchBox boxes={boxes} people={people} search={null} opened onOpenChange={vi.fn()} onSearch={vi.fn()} onOpenMail={vi.fn()} onClear={vi.fn()} />
    );
    mail.page.mockImplementation(async (of) => answer([mailRow(of === home ? "home" : "work")]));
    const { rerender } = render(of([box]));
    type("subject"); await pause();
    expect(screen.getByRole("option", { name: /work subject/ })).toBeVisible();
    rerender(of([home]));
    expect(screen.queryByRole("option", { name: /work subject/ })).toBeNull();
    await pause();
    expect(screen.getByRole("option", { name: /home subject/ })).toBeVisible();
    // The same mailboxes in another order are the same search.
    rerender(of([home, box])); await pause();
    rerender(of([box, home]));
    expect(screen.getByRole("option", { name: /work subject/ })).toBeVisible();
  });

  it("works with the keyboard alone", async () => {
    type("may"); await pause();
    fireEvent.keyDown(field(), { key: "ArrowDown" });
    const person = screen.getByRole("option", { name: /^Maya Rao, maya/ });
    expect(person).toHaveAttribute("aria-selected", "true");
    expect(field()).toHaveAttribute("aria-activedescendant", person.id);
    fireEvent.keyDown(field(), { key: "ArrowUp" });
    fireEvent.keyDown(field(), { key: "ArrowUp" });
    expect(screen.getByRole("option", { name: "All results for may" })).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(field()).toHaveAttribute("aria-expanded", "false");
    fireEvent.keyDown(field(), { key: "ArrowDown" });
    type("may");
    fireEvent.keyDown(field(), { key: "ArrowDown" });
    fireEvent.keyDown(field(), { key: "Enter" });
    await act(async () => undefined);
    expect(queries().at(-1)).toBe("{from:maya.rao@example.test to:maya.rao@example.test}");
    expect(screen.getByRole("heading", { name: "Search results" })).toBeVisible();
    expect(field()).toHaveValue("Maya Rao");
  });

  it("lists every result with the same rows and actions, narrows them, and goes back to the inbox untouched", async () => {
    type("budget");
    fireEvent.keyDown(field(), { key: "Enter" });
    await act(async () => undefined);
    expect(mail.page.mock.lastCall![1]).toMatchObject({ folder: "all", query: "budget" });
    expect(screen.getByRole("button", { name: /found subject,/ })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Unread" }));
    await act(async () => undefined);
    expect(mail.page.mock.lastCall![1]).toMatchObject({ query: "budget", filters: { unread: true } });
    fireEvent.click(within(screen.getByRole("group", { name: "Actions for found subject" })).getByRole("button", { name: "Archive" }));
    expect(screen.queryByRole("button", { name: /found subject,/ })).toBeNull();
    const reads = mail.page.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(screen.getByRole("button", { name: "Main. Choose a list" })).toBeVisible();
    expect(screen.getByRole("button", { name: /Maya Rao, lunch subject,/ })).toBeVisible();
    expect(mail.page).toHaveBeenCalledTimes(reads);
  });

  it("archives a conversation from the Inbox too when the search shows it by a later reply", async () => {
    const reply = mailRow("lunch", { source: "ms1.reply-xxxxxxxxxxxxxxxxxxxx", sender: "Me", received_at: "2026-12-20T13:00:00Z", message_count: 2 });
    mail.page.mockImplementation(async (_box, { query }: { query?: string }) => answer(query ? [reply] : inbox));
    type("budget");
    fireEvent.keyDown(field(), { key: "Enter" });
    await act(async () => undefined);
    fireEvent.click(within(screen.getByRole("group", { name: "Actions for lunch subject" })).getByRole("button", { name: "Archive" }));
    await act(async () => undefined);
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(screen.getByRole("button", { name: /bill subject,/ })).toBeVisible();
    expect(screen.queryByRole("button", { name: /lunch subject,/ })).toBeNull();
  });

  it("opens a suggested email", async () => {
    type("found"); await pause();
    fireEvent.click(screen.getByRole("option", { name: /found subject/ }));
    expect(mail.conversation).toHaveBeenCalledWith(box, mailRow("found").source, expect.any(AbortSignal), expect.any(Function), expect.any(Function));
  });

  it("says nothing matched, and keeps what was typed out of the address", async () => {
    mail.page.mockResolvedValue(answer([]));
    type("zebra");
    fireEvent.keyDown(field(), { key: "Enter" });
    await act(async () => undefined);
    expect(screen.getByText("No emails match.")).toBeVisible();
    expect(window.location.href).not.toContain("zebra");
  });

  it("offers a known person for a slip in the name, and never says more than was searched", async () => {
    mail.page.mockImplementation(async (_box, { query }: { query?: string }) => answer(query?.startsWith("{from:maya") ? [mailRow("found")] : []));
    type("mxya"); await pause();
    expect(within(screen.getByRole("group", { name: "Did you mean" })).getByRole("option", { name: /^Maya Rao/ })).toBeVisible();
    expect(screen.getByText("No emails found. Search looks for whole words.")).toBeVisible();
    fireEvent.keyDown(field(), { key: "Enter" });
    await act(async () => undefined);
    expect(screen.getByText("Search looks for whole words, and not in Spam or Trash.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Did you mean Maya Rao?" }));
    await act(async () => undefined);
    expect(screen.getByRole("button", { name: /found subject,/ })).toBeVisible();
  });

  it("shows the results for a corrected word and says so, with a way back to the exact one", async () => {
    mail.page.mockImplementation(async (_box, { query }: { query?: string }) => answer(query?.toLowerCase().includes("orbit") ? [mailRow("found")] : []));
    type("orbti");
    fireEvent.keyDown(field(), { key: "Enter" });
    await act(async () => undefined);
    await act(async () => undefined);
    expect(screen.getByText("Orbit").closest("[role=status]")).toHaveTextContent("Showing results for Orbit");
    expect(screen.getByRole("button", { name: /found subject,/ })).toBeVisible();
    const searches = queries().length;
    fireEvent.click(screen.getByRole("button", { name: "Search only for “orbti”" }));
    await act(async () => undefined);
    expect(queries().slice(searches)).toEqual(["orbti"]);
    expect(screen.getByText("No emails match.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Did you mean Orbit?" })).toBeVisible();
  });

  it("finds the word in mail that was never loaded, asking for its spelling once", async () => {
    const has = (query = "", word: string) => query.toLowerCase().replace(/[{}]/g, "").split(" ").includes(word);
    let running = 0;
    let most = 0;
    mail.page.mockImplementation(async (_box, { query }: { query?: string }) => {
      if (query?.startsWith("{")) {
        most = Math.max(most, ++running);
        await Promise.resolve();
        running -= 1;
      }
      return answer(has(query, "pinterest") ? [mailRow("found", { sender: "Pinterest" })] : []);
    });
    type("Pintrest");
    fireEvent.keyDown(field(), { key: "Enter" });
    await act(async () => undefined);
    await act(async () => undefined);
    expect(screen.getByText("Pinterest", { selector: "b" }).closest("[role=status]")).toHaveTextContent("Showing results for Pinterest");
    expect(screen.getByRole("button", { name: /found subject,/ })).toBeVisible();
    const asked = queries();
    expect(asked.length).toBeLessThan(14);
    expect(most).toBe(4);
    expect(asked.every((query) => query.length <= 512)).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Search only for “Pintrest”" }));
    await act(async () => undefined);
    expect(queries().slice(asked.length)).toEqual(["Pintrest"]);
  });

  it("never corrects a search that found mail, even once every result was deleted here", async () => {
    mail.page.mockResolvedValue(answer([mailRow("found")]));
    type("orbti");
    fireEvent.keyDown(field(), { key: "Enter" });
    await act(async () => undefined);
    fireEvent.click(within(screen.getByRole("group", { name: "Actions for found subject" })).getByRole("button", { name: "Delete" }));
    await act(async () => undefined);
    expect(queries()).toEqual(["orbti"]);
    expect(screen.getByText("No emails match.")).toBeVisible();
  });

  it("marks the words in each result, and says when only the email inside has them", async () => {
    mail.page.mockResolvedValue(answer([mailRow("budget", { preview: "The <b>Budgets</b> are in" }), mailRow("other"), mailRow("third", { sender_address: "budget@example.com" })]));
    type("budget");
    fireEvent.keyDown(field(), { key: "Enter" });
    await act(async () => undefined);
    const result = (name: string) => screen.getByRole("button", { name: new RegExp(`${name} subject,`) });
    // Text stays text: the marks are the only elements made from it.
    expect([...result("budget").querySelectorAll("mark")].map((mark) => mark.textContent)).toEqual(["budget", "Budgets"]);
    expect(result("budget").querySelector("mark b, b mark")).toBeNull();
    expect(result("other")).toHaveTextContent("Found inside the email");
    expect(result("third")).toHaveTextContent("Found in budget@example.com");
    expect(result("budget")).not.toHaveTextContent("Found in");
  });

  it("never leaves the old rows in sight under words that were not searched yet", async () => {
    const old = () => screen.getByText("lunch subject");
    expect(old()).toBeVisible();
    type("budget");
    expect(old()).not.toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Search for “budget”" }));
    await act(async () => undefined);
    expect(screen.getByRole("heading", { name: "Search results" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(old()).toBeVisible();
  });

  it("puts emails that show the words before those that only have them inside", async () => {
    mail.page.mockResolvedValue(answer([mailRow("other"), mailRow("budget", { received_at: "2026-12-19T12:00:00Z" })]));
    type("budget"); await pause();
    const names = () => screen.getAllByRole("option").map((option) => option.getAttribute("aria-label"));
    expect(names()).toEqual([expect.stringContaining("budget subject"), expect.stringContaining("other subject"), "All results for budget"]);
    fireEvent.keyDown(field(), { key: "Enter" });
    await act(async () => undefined);
    expect(screen.getAllByRole("button", { name: / subject, Dec/ }).map((row) => row.getAttribute("aria-label"))).toEqual([expect.stringContaining("budget subject"), expect.stringContaining("other subject")]);
  });

  it("keeps words that wait in the box when a filter is chosen", async () => {
    type("budget");
    fireEvent.keyDown(field(), { key: "Enter" });
    await act(async () => undefined);
    type("budget plan");
    fireEvent.click(within(screen.getByRole("group", { name: "Filters" })).getByRole("button", { name: "Has attachment" }));
    await act(async () => undefined);
    expect(mail.page.mock.lastCall![1]).toMatchObject({ query: "budget plan", filters: { attachment: true } });
    expect(field()).toHaveValue("budget plan");
  });

  it("offers a person once in To, with every address, and nobody who cannot be written to", async () => {
    mail.page.mockResolvedValue(answer([
      mailRow("one"), mailRow("two", { sender_address: "maya@home.test" }), mailRow("files", { sender: "Maya (via Files)", sender_address: "files-noreply@files.test" }),
    ]));
    type("budget");
    fireEvent.keyDown(field(), { key: "Enter" });
    await act(async () => undefined);
    const to = screen.getByRole("button", { name: "To" });
    fireEvent.click(to);
    const name = screen.getByRole("textbox", { name: "Name or email address" });
    expect(name).toHaveFocus();
    fireEvent.change(name, { target: { value: "maya" } });
    const choice = within(screen.getByRole("group", { name: "To" }));
    expect(choice.getAllByRole("button").map((button) => button.textContent)).toEqual(["Maya Raomaya.rao@example.test, maya@home.test", "To “maya”"]);
    fireEvent.keyDown(name, { key: "Escape" });
    expect(to).toHaveFocus();
    fireEvent.click(to);
    fireEvent.change(screen.getByRole("textbox", { name: "Name or email address" }), { target: { value: "maya" } });
    fireEvent.click(within(screen.getByRole("group", { name: "To" })).getByRole("button", { name: /^Maya Rao/ }));
    await act(async () => undefined);
    const { filters } = mail.page.mock.lastCall![1];
    expect(filtersForAgent(filters)).toEqual({ to: ["maya.rao@example.test", "maya@home.test"] });
    expect(screen.getByRole("button", { name: "To Maya Rao. Change" })).toHaveFocus();
  });

  it("forgets the people and the search when the vault session changes", async () => {
    type("may");
    expect(screen.getByRole("option", { name: /^Maya Rao/ })).toBeVisible();
    mail.page.mockImplementation(() => new Promise(() => undefined));
    act(advanceVaultSessionEpoch);
    expect(field()).toHaveValue("");
    fireEvent.focus(field());
    type("may");
    expect(screen.queryByRole("option", { name: /^Maya Rao/ })).toBeNull();
  });
});
