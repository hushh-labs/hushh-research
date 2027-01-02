import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expectMailPlace, goToMail, mailMenu, mailTab, openMailMenu } from "@/__tests__/utils/mail-places";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { useState } from "react";

import { MailboxProvider } from "@/components/gmail/mail-header";
import { MailInbox, MailInboxCopy, type MailInboxProps } from "@/components/gmail/mail-inbox";
import type { MailPlace } from "@/lib/mail/mail-inbox-sections";
import { EMPTY_NOTES, type ReceiptNotes, type ReceiptNoteStore } from "@/lib/mail/mail-receipt-notes";
import type { MailInboxAction, MailInboxPage, MailInboxRow } from "@/lib/mail/mail-inbox-model";
import { MailChangePermissionError, MailInboxNotAvailableError, MailOutcomeUnknownError, MailPageExpiredError } from "@/lib/services/mail-inbox-service";
import { PRIVATE_MAIL_GRANTS_CHANGED } from "@/lib/services/private-google-connections";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { unwindBackLayer } from "@/lib/navigation/back-layers";
import { isRefreshing, markVisit, subscribeRefreshing, trackRead } from "@/lib/progress/refresh-activity";
import { CacheService } from "@/lib/services/cache-service";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const mail = vi.hoisted(() => ({ page: vi.fn(), receiptsSince: vi.fn(), act: vi.fn(), choose: vi.fn(), menu: vi.fn(), conversation: vi.fn(), conversationAhead: vi.fn(), folderCounts: vi.fn(), toast: Object.assign(vi.fn(), { error: vi.fn(), dismiss: vi.fn() }) }));
vi.mock("@/lib/services/mail-inbox-service", async (original) => ({
  ...await original<typeof import("@/lib/services/mail-inbox-service")>(), MailInboxService: { page: mail.page, receiptsSince: mail.receiptsSince, act: mail.act, choose: mail.choose, menu: mail.menu },
}));
vi.mock("@/lib/services/mail-followups-service", () => ({ MailFollowupsService: { conversation: mail.conversation, conversationAhead: mail.conversationAhead, folderCounts: mail.folderCounts } }));
vi.mock("@/lib/capacitor/native-feedback", () => ({ nativeFeedbackToast: Object.assign(mail.toast, {
  noticeText: (text: string, options: object, tone?: string) => (tone === "error" ? mail.toast.error : mail.toast)(text, options),
}) }));
/** Every list made, held weakly, so a test can tell which ones something still holds. */
const made = vi.hoisted(() => [] as WeakRef<object>[]);
vi.mock("@/lib/mail/mail-inbox-list", async (original) => {
  const found = await original<typeof import("@/lib/mail/mail-inbox-list")>();
  return { ...found, MailInboxList: class extends found.MailInboxList {
    constructor(...input: ConstructorParameters<typeof found.MailInboxList>) { super(...input); made.push(new WeakRef(this)); }
  } };
});

const work = { account: "account-work", connection: "grant-work", address: "work@example.test" };
const home = { account: "account-home", connection: "grant-home", address: "home@example.test" };
const newest = Date.parse("2026-12-20T12:00:00Z");

/** Made-up mail, newest first: row `n` of a mailbox is `n` minutes old, offset so two mailboxes interleave. */
function rowsOf(name: string, count: number, offset = 0): MailInboxRow[] {
  return Array.from({ length: count }, (_, index) => ({
    source: `ms1.${name}-${String(index).padStart(20, "0")}`, thread_ref: `${name}-${index}`, subject: `${name} subject ${index + 1}`,
    sender: `Sender ${index + 1}`, preview: `Preview ${index + 1}`, received_at: new Date(newest - (index * 60 + offset) * 1000).toISOString(),
    unread: index === 0, starred: false, has_attachment: index === 1, message_count: index === 2 ? 4 : 1,
  }));
}
function serve(mailboxes: Record<string, MailInboxRow[]>) {
  mail.page.mockImplementation(async (box: typeof work, { cursor }: { cursor?: string | null }): Promise<MailInboxPage> => {
    const rows = mailboxes[box.account]!;
    const from = Number(cursor ?? 0);
    return { items: rows.slice(from, from + 50), next_cursor: from + 50 < rows.length ? String(from + 50) : null, total: rows.length };
  });
}
const confirmAll = async (_box: unknown, action: MailInboxAction, sources: readonly string[]) => ({ action, done: [...sources], failed: [] });
const onReply = vi.fn();
const onCompose = vi.fn();
const onAllowChanges = vi.fn();
const show = (boxes = [work]) => render(<MailInbox boxes={boxes} onReply={onReply} onCompose={onCompose} onAllowChanges={onAllowChanges} />);
const row = (name: RegExp) => screen.getByRole("button", { name });
const subjects = () => within(screen.getByRole("list", { name: "Conversations" })).getAllByRole("listitem").map((item) => /[a-z]+ subject \d+/.exec(item.textContent!)![0]);
const tool = (subject: string, name: string) => within(screen.getByRole("group", { name: `Actions for ${subject}` })).getByRole("button", { name });
const undo = () => (mail.toast.mock.lastCall![1] as { action: { onClick: () => void } }).action.onClick();

beforeEach(() => {
  serve({ [work.account]: rowsOf("work", 120), [home.account]: rowsOf("home", 60, 30) });
  mail.act.mockImplementation(confirmAll);
  mail.receiptsSince.mockResolvedValue({ net: [{ currency: "USD", amount: "412.60" }], counted: 14, not_counted: 3, partial: false, rows: [] });
  mail.folderCounts.mockResolvedValue({ inbox: null, drafts: 2, sent: 1204 });
  mail.menu.mockResolvedValue({ receipts: null, labels: null });
  mail.conversation.mockImplementation(async (_box: unknown, source: string) => ({ truncated: false, items: [
    { source, subject: "work subject 1", sender: "Sender 1", body: "The whole letter.", body_truncated: false, files: [], received_at: "2026-12-20T12:00:00Z" },
  ] }));
});
afterEach(() => { cleanup(); for (const mock of [mail.page, mail.receiptsSince, mail.act, mail.choose, mail.menu, mail.conversation, mail.folderCounts]) mock.mockReset(); vi.clearAllMocks(); vi.restoreAllMocks(); window.localStorage.clear(); });

it("reads an email ahead when the owner reaches for its row", async () => {
  show();
  const first = await screen.findByRole("button", { name: /work subject 1,/ });
  expect(mail.conversationAhead).not.toHaveBeenCalled();
  fireEvent.pointerDown(first);
  expect(mail.conversationAhead).toHaveBeenCalledExactlyOnceWith(work, expect.stringContaining("ms1.work-"));
});

describe("Compose from the Inbox", () => {
  it.each([["one mailbox", [work]], ["All Mail", [work, home]]])("asks for a new email in One with %s, and never opens Gmail", async (_, boxes) => {
    const opened = vi.spyOn(window, "open").mockReturnValue(null);
    show(boxes);
    fireEvent.click(await screen.findByRole("button", { name: "Compose" }));
    expect(onCompose).toHaveBeenCalledTimes(1);
    expect(opened).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("the mailboxes in the menu of lists", () => {
  function Mixed({ start = [work.account, home.account], draftsChanged }: { start?: readonly string[]; draftsChanged?: number }) {
    const [shown, setShown] = useState(start);
    const [section, setSection] = useState<MailPlace>("inbox");
    return (
      <MailboxProvider value={{ accounts: [work, home].map((box) => ({ id: box.account, email: box.address })), shown, counts: { [work.account]: 5, [home.account]: 4 }, onShow: setShown }}>
        <MailInbox boxes={[work, home].filter((box) => shown.includes(box.account))} connected={[work, home]} draftsChanged={draftsChanged} section={section} onSection={setSection} onReply={onReply} onCompose={onCompose} onAllowChanges={onAllowChanges} />
      </MailboxProvider>
    );
  }
  const boxesIn = () => { openMailMenu(); return within(screen.getByRole("group", { name: "Mailboxes" })).getAllByRole("menuitemcheckbox"); };
  const flip = (name: RegExp) => fireEvent.click(screen.getByRole("menuitemcheckbox", { name }));
  const close = () => fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  beforeEach(() => mail.page.mockImplementation(async (box: typeof work, { folder }: { folder: string }) => {
    const name = box === work ? "work" : "home";
    return { items: rowsOf(name, 3, box === work ? 0 : 30), next_cursor: null, total: 3, unread: folder === "inbox" ? (box === work ? 7 : 2) : null };
  }));

  it("changes the list at each switch with the menu open, and asks Gmail for nothing it already read", async () => {
    render(<Mixed />);
    expect(await screen.findByText("home subject 1")).toBeVisible();
    expect(mailMenu()).toHaveAccessibleName("Main. Choose a list");
    // Beside the unread mail of a list, the numbers are unread mail too.
    expect(boxesIn().map((option) => option.textContent)).toEqual(["work@example.test7 unread", "home@example.test2 unread"]);
    mail.page.mockClear();
    flip(/^work/);
    // At once, not after a read.
    expect(subjects()).toEqual(["home subject 1", "home subject 2", "home subject 3"]);
    await act(async () => undefined);
    flip(/^work/);
    expect(subjects()).toHaveLength(6);
    await act(async () => undefined);
    flip(/^work/);
    await act(async () => undefined);
    expect(subjects()).toEqual(["home subject 1", "home subject 2", "home subject 3"]);
    expect(mail.page).not.toHaveBeenCalled();
    close();
    expect(mailMenu()).toHaveAccessibleName("Main, home@example.test. Choose a list");
    expect(boxesIn().map((option) => option.textContent)).toEqual(["work@example.test7 unread", "home@example.test2 unread"]);
    // Another list has no count of its own, so it shows none rather than the Inbox's.
    fireEvent.click(screen.getByRole("menuitemradio", { name: /^Sent/ }));
    expect(mailMenu()).toHaveAccessibleName("Sent, home@example.test. Choose a list");
    expect(boxesIn().map((option) => option.textContent)).toEqual(["work@example.test", "home@example.test"]);
  });

  it("keeps what is on screen while a mailbox switched on is read for the first time", async () => {
    const all = mail.page.getMockImplementation()!;
    let arrive!: () => void;
    mail.page.mockImplementation(async (box, ...rest) => { if (box === work) await new Promise<void>((resolve) => { arrive = resolve; }); return all(box, ...rest); });
    render(<Mixed start={[home.account]} />);
    await screen.findByText("home subject 1");
    boxesIn();
    flip(/^work/);
    await act(async () => undefined);
    expect(subjects()).toEqual(["home subject 1", "home subject 2", "home subject 3"]);
    expect(screen.getByRole("menuitemcheckbox", { name: /^work/ })).toHaveAttribute("aria-checked", "true");
    await act(async () => arrive());
    await waitFor(() => expect(subjects()).toHaveLength(6));
  });

  it("reads Drafts again after one was saved, even when the mailboxes changed in between", async () => {
    const view = render(<Mixed />);
    await screen.findByText("home subject 1");
    goToMail("Drafts");
    await waitFor(() => expect(subjects()).toHaveLength(6));
    goToMail("Inbox");
    boxesIn();
    flip(/^work/);
    close();
    view.rerender(<Mixed draftsChanged={1} />);
    await act(async () => undefined);
    mail.page.mockClear();
    goToMail("Drafts");
    await waitFor(() => expect(mail.page).toHaveBeenCalledWith(home, expect.objectContaining({ filters: expect.anything(), folder: "all" }), expect.anything()));
  });

  it("takes a mailbox and a list in one go, and leaves a search behind", async () => {
    render(<Mixed />);
    await screen.findByText("home subject 1");
    const input = screen.getByRole("combobox", { name: "Search mail" });
    const find = async () => { fireEvent.focus(input); fireEvent.change(screen.getByRole("combobox", { name: "Search mail" }), { target: { value: "plan" } }); fireEvent.keyDown(screen.getByRole("combobox", { name: "Search mail" }), { key: "Enter" }); await screen.findByRole("region", { name: "Results" }); };
    await find();
    boxesIn();
    flip(/^work/);
    mail.page.mockClear();
    // The search stays, over the one mailbox left, and is not asked again.
    close();
    expect(screen.getByRole("region", { name: "Results" })).toBeVisible();
    await waitFor(() => expect(subjects()).toEqual(["home subject 1", "home subject 2", "home subject 3"]));
    expect(mail.page).not.toHaveBeenCalled();
    boxesIn();
    flip(/^work/);
    fireEvent.click(screen.getByRole("menuitemradio", { name: /^Main/ }));
    expect(await screen.findByRole("region", { name: "Inbox" })).toBeVisible();
    expect(screen.queryByRole("region", { name: "Results" })).toBeNull();
    await waitFor(() => expect(subjects()).toContain("work subject 1"));
  });
});

describe("Places in Mail", () => {
  function Sections(props: Partial<MailInboxProps> & { start?: MailPlace }) {
    const [section, setSection] = useState<MailPlace>(props.start ?? "inbox");
    return <MailInbox boxes={[work]} section={section} onSection={setSection} onReply={onReply} onCompose={onCompose} onAllowChanges={onAllowChanges} {...props} />;
  }
  const names: Record<string, string> = { inbox: "work", receipts: "bought", sent: "sent", all: "draft" };
  /** Each folder holds its own made-up mail, and says which one was asked for. */
  const folders = (counts: Record<string, number> = {}) => mail.page.mockImplementation(async (_box, { folder, cursor }) => {
    const rows = rowsOf(names[folder]!, counts[folder] ?? 60);
    const from = Number(cursor ?? 0);
    return { items: rows.slice(from, from + 50), next_cursor: from + 50 < rows.length ? String(from + 50) : null, total: folder === "inbox" ? rows.length : null, unread: folder === "inbox" ? 12 : null };
  });
  const filter = (name: string | RegExp) => within(screen.getByRole("group", { name: "Filters" })).getByRole("button", { name });
  const asked = () => mail.page.mock.calls.filter(([, input]) => !input.cursor).map(([, input]) => input.query ? `${input.folder} ${input.query}` : input.folder);
  beforeEach(() => { folders(); window.history.replaceState(null, "", "/one/gmail"); });

  it("leaves words typed but not searched behind when another list opens", async () => {
    render(<Sections start="drafts" />);
    const box = () => screen.getByRole("combobox", { name: "Search mail" });
    fireEvent.focus(box());
    fireEvent.change(box(), { target: { value: "plan" } });
    goToMail("Receipts");
    await waitFor(() => expect(box()).toHaveValue(""));
  });

  it("opens every list from the menu, Main being the whole Inbox, reads only what is opened, and never has two rows of tabs", async () => {
    render(<Sections />);
    await screen.findByText("work subject 1");
    expect(asked()).toEqual(["inbox"]);
    expect(mailMenu()).toHaveAccessibleName("Main. Choose a list");
    const oneRowOfTabs = () => expect(screen.getAllByRole("tablist").map((list) => list.getAttribute("aria-label"))).toEqual(["Mail"]);
    oneRowOfTabs();
    expect(screen.queryByRole("group", { name: "Filters" })).toBeNull();
    for (const [name, first] of [["Receipts", "bought"], ["Sent", "sent"], ["Drafts", "draft"]] as const) {
      goToMail(name);
      expectMailPlace(name);
      oneRowOfTabs();
      expect(await screen.findByText(`${first} subject 1`)).toBeVisible();
      expect(screen.queryByText("work subject 1")).toBeNull();
    }
    expect(asked()).toEqual(["inbox", "receipts", "sent", "all in:drafts"]);
  });

  it("changes nothing in Gmail when places and filters are opened", async () => {
    render(<Sections />);
    await screen.findByText("work subject 1");
    for (const name of ["Sent", "Drafts", "Overview", "Follow-ups", "Inbox"]) { goToMail(name); await act(async () => undefined); }
    goToMail("Sent");
    fireEvent.click(filter("Has attachment"));
    await act(async () => undefined);
    expect(mail.act).not.toHaveBeenCalled();
  });

  it("shows no list, filters, search or Compose over Overview and Follow-ups", async () => {
    render(<Sections start="overview" />);
    for (const name of ["Overview", "Follow-ups"]) {
      goToMail(name);
      expect(screen.queryByRole("list", { name: "Conversations" })).toBeNull();
      expect(screen.getAllByRole("tablist")).toHaveLength(1);
      expect(screen.queryByRole("group", { name: "Filters" })).toBeNull();
      expect(screen.queryByRole("combobox", { name: "Search mail" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Compose" })).toBeNull();
    }
    await act(async () => undefined);
  });

  it("narrows Sent on the server, keeps the filters while elsewhere, and clears them with one press", async () => {
    render(<Sections start="sent" />);
    await screen.findByText("sent subject 1");
    fireEvent.click(filter("Has attachment"));
    await waitFor(() => expect(mail.page.mock.lastCall![1]).toMatchObject({ folder: "sent", filters: { attachment: true } }));
    fireEvent.click(filter("To"));
    fireEvent.change(screen.getByRole("textbox", { name: "Name or email address" }), { target: { value: '"Maya" \\Rao' } });
    fireEvent.submit(screen.getByRole("textbox", { name: "Name or email address" }).closest("form")!);
    await waitFor(() => expect(mail.page.mock.lastCall![1].filters).toEqual({ attachment: true, to: { name: "Maya Rao", address: "Maya Rao" } }));
    // Who someone writes to is private, so only the attachment is in the address.
    expect(window.location.search).toBe("?attachment=1");
    await screen.findByText("sent subject 1");
    const reads = mail.page.mock.calls.length;
    goToMail("Inbox");
    expect(window.location.search).toBe("");
    goToMail("Sent");
    expect(filter("To Maya Rao. Change")).toBeVisible();
    expect(screen.getByText("sent subject 1")).toBeVisible();
    fireEvent.click(filter("Clear"));
    expect(filter("Has attachment")).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
    expect(window.location.search).toBe("");
    await act(async () => undefined);
    // The whole list was kept, so nothing was read again.
    expect(mail.page.mock.calls.length).toBe(reads);
  });

  it("chooses a time, and Back clears the filters before it leaves", async () => {
    render(<Sections start="drafts" />);
    await screen.findByText("draft subject 1");
    fireEvent.keyDown(filter("Any time. Change"), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Last 30 days" }));
    await waitFor(() => expect(mail.page.mock.lastCall![1]).toMatchObject({ query: "in:drafts", filters: { days: 30 } }));
    expect(window.location.search).toBe("?days=30");
    act(() => { expect(unwindBackLayer("/one/gmail")).toBe(true); });
    expect(filter("Any time. Change")).toBeVisible();
  });

  it("opens filters from the address, and says which are on when nothing matches", async () => {
    window.history.replaceState(null, "", "/one/gmail?workspace=sent&days=7&attachment=1");
    folders({ sent: 0 });
    render(<Sections start="sent" />);
    expect(await screen.findByText("No sent emails. Filters on: Last 7 days, Has attachment.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(await screen.findByText("No sent emails.")).toBeVisible();
  });

  it("marks a draft as one, and says when it has no subject", async () => {
    mail.page.mockImplementation(async () => ({ items: [{ ...rowsOf("draft", 1)[0]!, subject: "", to: "Maya Rao" }], next_cursor: null, total: null }));
    render(<Sections start="drafts" onDraft={vi.fn()} />);
    const draft = await screen.findByRole("button", { name: /Draft, To: Maya Rao, No subject/ });
    expect(draft).toHaveTextContent("Draft");
  });

  describe("the month's receipts", () => {
    const total = () => screen.queryByText(/ spending$/, { selector: "p" })?.parentElement;
    const month = new Date().toLocaleDateString(undefined, { month: "long" });
    /** Which reads were of one month, and which were of the past year, for what repeats. */
    const reads = () => {
      const now = new Date(), year = new Date(now.getFullYear(), now.getMonth() - 11, 1).getTime();
      const years = mail.receiptsSince.mock.calls.filter(([, since, , before]) => !before && since.getTime() === year).length;
      return { months: mail.receiptsSince.mock.calls.length - years, years };
    };

    it("adds up this month once, when Receipts is opened, and says what it left out", async () => {
      render(<Sections />);
      await screen.findByText("work subject 1");
      expect(mail.receiptsSince).not.toHaveBeenCalled();
      goToMail("Receipts");
      await waitFor(() => expect(total()).toHaveTextContent(`${month} spending$412.60`));
      const [box, since] = mail.receiptsSince.mock.calls[0]!;
      expect([box, since.getDate(), since.getHours()]).toEqual([work, 1, 0]);
      goToMail("Inbox");
      expect(total()).toBeUndefined();
      goToMail("Receipts");
      expect(total()).toHaveTextContent("$412.60");
      // The year is read after the month, and also once.
      expect(reads()).toEqual({ months: 1, years: 1 });
    });

    it("goes back a month at a time for a year, asks for each once, and has no month after this one", async () => {
      mail.receiptsSince.mockImplementation(async (_box, _since, _signal, before) => ({ net: before ? [] : [{ currency: "USD", amount: "412.60" }], counted: before ? 0 : 14, not_counted: 0, partial: false, rows: [] }));
      // Months redraw the list too. One email is enough here, and 50 made this the slowest case.
      folders({ receipts: 1 });
      render(<Sections start="receipts" />);
      await waitFor(() => expect(total()).toHaveTextContent("$412.60"));
      // By label: about 35 lookups by role here take most of the 5 second limit.
      const go = (name: string) => screen.getByLabelText(name, { selector: "button" });
      expect(go("Next month")).toBeDisabled();
      const now = new Date();
      for (let back = 1; back <= 11; back++) {
        fireEvent.click(go("Previous month"));
        await waitFor(() => expect(total()).toHaveTextContent(/spendingNo payments$/));
        const [, since, , before] = mail.receiptsSince.mock.lastCall!;
        expect([since, before]).toEqual([new Date(now.getFullYear(), now.getMonth() - back, 1), new Date(now.getFullYear(), now.getMonth() - back + 1, 1)]);
      }
      expect(go("Previous month")).toBeDisabled();
      for (let back = 0; back < 11; back++) fireEvent.click(go("Next month"));
      expect(total()).toHaveTextContent(`${month} spending$412.60`);
      expect(reads()).toEqual({ months: 12, years: 1 });
    });

    it("adds mailboxes together by currency, and a refund is taken off", async () => {
      mail.receiptsSince.mockImplementation(async (box) => box === work
        ? { net: [{ currency: "USD", amount: "10.10" }, { currency: "EUR", amount: "-3.50" }], counted: 2, not_counted: 0, partial: true, rows: [] }
        : { net: [{ currency: "$", amount: "0.20" }], counted: 1, not_counted: 0, partial: false, rows: [] });
      render(<Sections boxes={[work, home]} start="receipts" />);
      await waitFor(() => expect(total()).toHaveTextContent("$10.30, −€3.50Some receipts weren’t read."));
    });

    it("shows the math, sorts the emails, and opens an email inside the window", async () => {
      const row = (shop: string, amount: string | null, day: number, more = {}) => ({
        source: `${shop}-source-reference`, thread_ref: shop, shop, sender: shop, subject: `Mail from ${shop}`, received_at: new Date(2026, 11, day, 12).toISOString(), unread: false, starred: false,
        refund: Boolean(amount?.startsWith("-")), amount, currency: amount && "USD", emails: 1, not_counted: null, ...more,
      });
      mail.receiptsSince.mockResolvedValue({ net: [{ currency: "USD", amount: "45.00" }], counted: 3, not_counted: 2, partial: false, rows: [
        row("Cafe", "5.00", 9), row("Books", "50.00", 3, { emails: 2 }), row("Lamp", "-10.00", 6), row("Studio", null, 7, { not_counted: "amount" }), row("Hotel", "80.00", 8, { not_counted: "cancelled" })] });
      render(<Sections start="receipts" />);
      fireEvent.click(await screen.findByRole("button", { name: "See why 2 aren’t counted" }));
      const math = await screen.findByRole("dialog", { name: `${month} spending` });
      expect(within(math).getByLabelText("How it adds up")).toHaveTextContent("2 purchases$551 refund−$10Total$45");
      const shops = (name: string) => within(within(math).getByRole("list", { name })).getAllByRole("button").map((button) => button.querySelector("b")!.textContent);
      expect(shops("Counted")).toEqual(["Books", "Cafe", "Lamp"]);
      expect(shops("Unclear, not counted")).toEqual(["Hotel", "Studio"]);
      expect(math).toHaveTextContent("2 emails, counted once");
      expect(math).toHaveTextContent("Amount unclear");
      for (const [label, order] of [["Least expensive", ["Lamp", "Cafe", "Books"]], ["Newest", ["Cafe", "Lamp", "Books"]], ["Oldest", ["Books", "Lamp", "Cafe"]]] as const) {
        fireEvent.keyDown(within(math).getByRole("button", { name: /^Sort: / }), { key: "Enter" });
        fireEvent.click(await screen.findByRole("menuitem", { name: label }));
        await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
        expect(shops("Counted")).toEqual(order);
      }
      fireEvent.click(within(math).getByRole("button", { name: /Lamp/ }));
      // The email opens in the same window, and going back finds the same order.
      expect(within(math).getByRole("heading", { name: "Mail from Lamp" })).toBeVisible();
      expect(within(math).getByLabelText("How it adds up")).not.toBeVisible();
      fireEvent.click(within(math).getByRole("button", { name: "Back to the list" }));
      expect(within(math).getByRole("button", { name: "Sort: Oldest. Change" })).toBeVisible();
      await waitFor(() => expect(within(math).getByRole("button", { name: /Lamp/ })).toHaveFocus());
    });

    it("removes a cost from an opened receipt, and puts it back", async () => {
      const row = (shop: string, amount: string) => ({
        source: `${shop}-source-reference`, thread_ref: shop, shop, sender: shop, subject: `Mail from ${shop}`, received_at: new Date().toISOString(), unread: false, starred: false,
        refund: false, amount, currency: "USD", emails: 1, not_counted: null,
      });
      mail.receiptsSince.mockResolvedValue({ net: [{ currency: "USD", amount: "15.00" }], counted: 2, not_counted: 0, partial: false, rows: [row("Cafe", "5.00"), row("Lamp", "10.00")] });
      const answers = { read: vi.fn(async () => ({})), save: vi.fn(async () => undefined) };
      render(<Sections start="receipts" answers={answers} />);
      fireEvent.click(await screen.findByRole("button", { name: "See what’s counted" }));
      const math = await screen.findByRole("dialog", { name: `${month} spending` });
      fireEvent.click(within(math).getByRole("button", { name: /Lamp/ }));
      fireEvent.click(within(math).getByRole("button", { name: "Remove this cost" }));
      expect(within(math).getByLabelText("How it adds up")).toHaveTextContent("1 purchase$5Total$5");
      expect(within(math).getByRole("list", { name: "Left out by you" })).toHaveTextContent("Lamp");
      expect(answers.save).toHaveBeenLastCalledWith(work, "Lamp-source-reference", expect.objectContaining({ paid: false }));
      fireEvent.click(within(math).getByRole("button", { name: "Undo, Lamp" }));
      expect(within(math).getByLabelText("How it adds up")).toHaveTextContent("2 purchases$15Total$15");
      expect(answers.save).toHaveBeenLastCalledWith(work, "Lamp-source-reference", null);
    });

    it("counts an unclear receipt when the owner says they paid it, and can take that back", async () => {
      const row = (shop: string, amount: string | null) => ({
        source: `${shop}-source-reference`, thread_ref: shop, shop, sender: shop, subject: `Mail from ${shop}`, received_at: new Date().toISOString(), unread: false, starred: false,
        refund: false, amount, currency: amount && "USD", emails: 1, not_counted: "amount" as const,
      });
      mail.receiptsSince.mockResolvedValue({ net: [{ currency: "$", amount: "10.00" }], counted: 1, not_counted: 3, partial: false, rows: [
        { ...row("Cafe", "10.00"), currency: "$", not_counted: null }, row("Cloud", "11.50"), row("Studio", null), row("Hotel", "80.00")] });
      const answers = { read: vi.fn(async () => ({ "Hotel-source-reference": { paid: false, money: null, at: new Date().toISOString() } })), save: vi.fn(async () => undefined) };
      render(<Sections start="receipts" answers={answers} />);
      await waitFor(() => expect(total()).toHaveTextContent("$10"));
      fireEvent.click(screen.getByRole("button", { name: "See why 2 aren’t counted" }));
      const math = await screen.findByRole("dialog");
      const ask = (shop: string) => within(within(math).getByRole("group", { name: `${shop}, Mail from ${shop}` }));
      const sum = () => within(math).getByLabelText("How it adds up");
      expect(within(math).getByRole("list", { name: "Left out by you" })).toHaveTextContent("Hotel");
      fireEvent.click(ask("Cloud").getByRole("button", { name: "I paid this" }));
      expect(sum()).toHaveTextContent("2 purchases$21.50Total$21.50");
      expect(answers.save).toHaveBeenLastCalledWith(work, "Cloud-source-reference", expect.objectContaining({ paid: true, money: { currency: "USD", minor: 1150 } }));
      expect(math).toHaveTextContent("Added by you");
      await waitFor(() => expect(ask("Studio").getByRole("button", { name: "I paid this" })).toHaveFocus());
      // No amount in the email, so the owner gives it.
      fireEvent.click(ask("Studio").getByRole("button", { name: "I paid this" }));
      const amount = within(math).getByRole("textbox", { name: /^How much did you pay\?/ });
      fireEvent.change(amount, { target: { value: "0" } });
      fireEvent.submit(amount.closest("form")!);
      expect(within(math).getByRole("alert")).toHaveTextContent("Enter an amount");
      fireEvent.change(amount, { target: { value: "1,000.25" } });
      fireEvent.submit(amount.closest("form")!);
      expect(sum()).toHaveTextContent("Total$1,021.75");
      fireEvent.click(within(math).getByRole("button", { name: "Undo, Studio" }));
      expect(sum()).toHaveTextContent("Total$21.50");
      // Cancel gives the keyboard back.
      fireEvent.click(ask("Studio").getByRole("button", { name: "I paid this" }));
      fireEvent.click(within(math).getByRole("button", { name: "Cancel" }));
      expect(ask("Studio").getByRole("button", { name: "I paid this" })).toHaveFocus();
      // Two answers that both fail leave what was saved before them: nothing.
      const failures: (() => void)[] = [];
      const fails = () => new Promise<undefined>((_, reject) => { failures.push(() => reject(new Error("offline"))); });
      answers.save.mockImplementationOnce(fails).mockImplementationOnce(fails);
      fireEvent.click(ask("Studio").getByRole("button", { name: "I paid this" }));
      const again = within(math).getByRole("textbox", { name: /^How much did you pay\?/ });
      fireEvent.change(again, { target: { value: "5" } });
      fireEvent.submit(again.closest("form")!);
      fireEvent.click(within(math).getByRole("button", { name: "Undo, Studio" }));
      failures.forEach((fail) => fail());
      expect(await within(math).findByRole("alert")).toHaveTextContent("That didn’t save");
      expect(sum()).toHaveTextContent("Total$21.50");
      // An answer that could not be saved is not shown as if it were.
      answers.save.mockRejectedValueOnce(new Error("offline"));
      fireEvent.click(within(math).getByRole("button", { name: "Undo, Hotel" }));
      expect(await within(math).findByRole("alert")).toHaveTextContent("That didn’t save");
      expect(within(math).getByRole("list", { name: "Left out by you" })).toHaveTextContent("Hotel");
    });

    it("never shows a part of the mailboxes as the whole, and can be asked again", async () => {
      mail.receiptsSince.mockImplementation(async (box) => { if (box === home) throw new Error("x"); return { net: [{ currency: "USD", amount: "9.00" }], counted: 1, not_counted: 0, partial: false, rows: [] }; });
      render(<Sections boxes={[work, home]} start="receipts" />);
      const alert = await screen.findByText(`Couldn’t add up ${month}.`);
      expect(screen.queryByText(/\$9/)).toBeNull();
      mail.receiptsSince.mockResolvedValue({ net: [], counted: 0, not_counted: 0, partial: false, rows: [] });
      fireEvent.click(within(alert.parentElement!).getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(total()).toHaveTextContent("No payments"));
    });

    it("says there were no payments only once every email and every added cost was read", async () => {
      const empty = { net: [], counted: 0, not_counted: 0, partial: false, rows: [] };
      mail.receiptsSince.mockResolvedValue({ ...empty, pending: 3 });
      const { unmount } = render(<Sections start="receipts" />);
      await waitFor(() => expect(total()).toHaveTextContent(/spendingNone counted yet$/));
      mail.receiptsSince.mockResolvedValue(empty);
      fireEvent.click(screen.getByRole("button", { name: "Read the rest" }));
      await waitFor(() => expect(total()).toHaveTextContent(/spendingNo payments$/));
      unmount();
      const store = (read: ReceiptNoteStore["read"]): ReceiptNoteStore => ({ read, save: async () => undefined });
      let answer = (_: ReceiptNotes) => {};
      const slow = render(<Sections start="receipts" receiptNotes={store(() => new Promise((resolve) => { answer = resolve; }))} />);
      await waitFor(() => expect(total()).toHaveTextContent(/spendingNone counted yet$/));
      await act(async () => answer(EMPTY_NOTES));
      expect(total()).toHaveTextContent(/spendingNo payments$/);
      slow.unmount();
      render(<Sections start="receipts" receiptNotes={store(async () => { throw new Error("offline"); })} />);
      await waitFor(() => expect(total()).toHaveTextContent("None counted yetCosts you added aren’t included. They couldn’t be read."));
    });

    it("says nothing about a total an older agent cannot give", async () => {
      mail.receiptsSince.mockRejectedValue(new MailInboxNotAvailableError());
      render(<Sections start="receipts" />);
      await waitFor(() => expect(total()).toBeUndefined());
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });

  it("keeps each section's list and page, and shows it again without reading", async () => {
    render(<Sections />);
    await screen.findByText("1 to 50 of 60");
    fireEvent.click(screen.getByRole("button", { name: "Go to next page" }));
    await screen.findByText("51 to 60 of 60");
    goToMail("Sent");
    await screen.findByText("sent subject 1");
    const reads = asked().length;
    goToMail("Inbox");
    expect(screen.getByText("51 to 60 of 60")).toBeVisible();
    goToMail("Sent");
    expect(screen.getByText("sent subject 1")).toBeVisible();
    expect(asked()).toHaveLength(reads);
  });

  it("says a section needs an update without breaking the Inbox", async () => {
    const answer = mail.page.getMockImplementation()!;
    mail.page.mockImplementation(async (box, input, signal) => { if (input.folder === "receipts") throw new MailInboxNotAvailableError(); return answer(box, input, signal); });
    render(<Sections start="receipts" />);
    expect(await screen.findByText("Your agent needs an update to show Receipts.")).toBeVisible();
    goToMail("Inbox");
    expect(await screen.findByText("work subject 1")).toBeVisible();
  });

  it.each([["receipts", "No receipts in your mail."], ["sent", "No sent emails."], ["drafts", "No drafts."]] as const)("says so when %s is empty", async (start, copy) => {
    folders({ receipts: 0, sent: 0, all: 0 });
    render(<Sections start={start} />);
    expect(await screen.findByText(copy)).toBeVisible();
  });

  it("searches all mail and returns to the section it was asked from", async () => {
    render(<Sections start="sent" />);
    await screen.findByText("sent subject 1");
    const box = screen.getByRole("combobox", { name: "Search mail" });
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "lunch" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(await screen.findByRole("heading", { name: "Search results" })).toBeVisible();
    // Results come from all mail, so no section is the one shown.
    expect(mailMenu()).toHaveAccessibleName("Results. Choose a list");
    expect(asked().at(-1)).toMatch(/^all .*lunch/);
    act(() => { expect(unwindBackLayer("/one/gmail")).toBe(true); });
    expectMailPlace("Sent");
    expect(screen.getByText("sent subject 1")).toBeVisible();
  });

  it("leaves an open email with Back, and starts another section from its list", async () => {
    render(<Sections />);
    await screen.findByText("work subject 1");
    fireEvent.click(row(/work subject 1,/));
    expect(await screen.findByRole("article", { name: "Opened email" })).toBeVisible();
    // The banner and its controls belong to the list, not to the email read from it.
    expect(screen.queryByRole("combobox", { name: "Search mail" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back to Inbox" }));
    expect(screen.queryByRole("article", { name: "Opened email" })).toBeNull();
    fireEvent.click(row(/work subject 1,/));
    goToMail("Overview");
    goToMail("Sent");
    expect(await screen.findByText("sent subject 1")).toBeVisible();
    expect(screen.queryByRole("article", { name: "Opened email" })).toBeNull();
  });

  it("keeps an archived conversation in Sent", async () => {
    mail.page.mockImplementation(async () => ({ items: rowsOf("work", 3), next_cursor: null, total: 3, unread: 1 }));
    render(<Sections />);
    await screen.findByText("work subject 2");
    fireEvent.click(tool("work subject 2", "Archive"));
    expect(screen.queryByText("work subject 2")).toBeNull();
    goToMail("Sent");
    expect(await screen.findByText("work subject 2")).toBeVisible();
  });

  it("offers only what fits mail the owner wrote", async () => {
    render(<Sections start="sent" />);
    await screen.findByText("sent subject 1");
    const names = (group: string) => within(screen.getByRole("group", { name: group })).getAllByRole("button").map((button) => button.getAttribute("aria-label"));
    expect(names("Actions for sent subject 1")).toEqual(["Reply", "Delete"]);
    goToMail("Drafts");
    await screen.findByText("draft subject 1");
    expect(names("Actions for draft subject 1")).toEqual(["Delete"]);
    expect(screen.queryByRole("button", { name: "Select" })).toBeNull();
    expect(screen.getByRole("button", { name: "Star draft subject 1" })).toBeVisible();
  });

  it("offers only what fits Spam and Trash, and restores from Trash", async () => {
    mail.page.mockImplementation(async (_box, { query }) => ({ items: rowsOf(query === "in:trash" ? "binned" : query ? "junk" : "work", 3), next_cursor: null, total: 3 }));
    render(<Sections />);
    await screen.findByText("work subject 1");
    const names = (group: string) => within(screen.getByRole("group", { name: group })).getAllByRole("button").map((button) => button.getAttribute("aria-label"));
    goToMail("Spam");
    await screen.findByText("junk subject 2");
    expect(names("Actions for junk subject 2")).toEqual(["Mark unread", "Delete"]);
    goToMail("Trash");
    await screen.findByText("binned subject 2");
    expect(names("Actions for binned subject 2")).toEqual(["Restore"]);
    fireEvent.click(tool("binned subject 2", "Restore"));
    expect(subjects()).toEqual(["binned subject 1", "binned subject 3"]);
    expect(mail.toast).toHaveBeenLastCalledWith("Restored", expect.anything());
    await waitFor(() => expect(mail.act.mock.calls.map((call) => call[1])).toEqual(["untrash"]));
    act(undo);
    expect(subjects()).toHaveLength(3);
    await waitFor(() => expect(mail.act.mock.calls.map((call) => call[1])).toEqual(["untrash", "trash"]));
  });

  it("does not answer an open email in Spam or Trash, and restores one from Trash", async () => {
    mail.page.mockImplementation(async (_box, { query }) => ({ items: rowsOf(query === "in:trash" ? "binned" : query ? "junk" : "work", 3), next_cursor: null, total: 3 }));
    render(<Sections onForward={vi.fn()} />);
    await screen.findByText("work subject 1");
    const has = (name: RegExp) => within(screen.getByRole("article", { name: "Opened email" })).queryAllByRole("button", { name }).length > 0;
    const answers = [/^Reply/, /^Forward$/, /^Summarize$/];
    const read = async (subject: RegExp) => { fireEvent.click(row(subject)); await screen.findByText("The whole letter."); };
    await read(/work subject 2,/);
    expect(answers.map(has)).toEqual([true, true, true]);
    fireEvent.click(screen.getByRole("button", { name: "Back to Inbox" }));
    goToMail("Spam");
    await screen.findByText("junk subject 2");
    await read(/junk subject 2,/);
    expect([...answers, /^Delete$/, /^Restore$/].map(has)).toEqual([false, false, false, true, false]);
    fireEvent.click(screen.getByRole("button", { name: "Back to Spam" }));
    goToMail("Trash");
    await screen.findByText("binned subject 2");
    await read(/binned subject 2,/);
    expect([...answers, /^Delete$/, /^Restore$/].map(has)).toEqual([false, false, false, false, true]);
    fireEvent.click(within(screen.getByRole("article", { name: "Opened email" })).getByRole("button", { name: "Restore" }));
    expect(screen.queryByRole("article", { name: "Opened email" })).toBeNull();
    expect(subjects()).toEqual(["binned subject 1", "binned subject 3"]);
    await waitFor(() => expect(mail.act.mock.calls.map((call) => call[1])).toContain("untrash"));
  });

  it("shows in Trash what was just deleted elsewhere, and reads Trash again each time", async () => {
    mail.page.mockImplementation(async () => ({ items: rowsOf("work", 3), next_cursor: null, total: 3 }));
    render(<Sections />);
    await screen.findByText("work subject 2");
    goToMail("Trash");
    await screen.findByText("work subject 2");
    goToMail("Inbox");
    fireEvent.click(tool("work subject 2", "Delete"));
    expect(screen.queryByText("work subject 2")).toBeNull();
    goToMail("Trash");
    expect(await screen.findByText("work subject 2")).toBeVisible();
    expect(asked().filter((list) => list === "all in:trash")).toHaveLength(2);
  });

  describe("a star taken off in Starred", () => {
    const openStarred = async () => {
      mail.page.mockImplementation(async (_box, { query, cursor }) => {
        const rows = rowsOf(query ? "kept" : "work", query ? 60 : 3).map((item) => ({ ...item, starred: Boolean(query) }));
        const from = Number(cursor ?? 0);
        return { items: rows.slice(from, from + 50), next_cursor: from + 50 < rows.length ? String(from + 50) : null, total: rows.length };
      });
      render(<Sections />);
      await screen.findByText("work subject 1");
      goToMail("Starred");
      await screen.findByText("1 to 50 of 60");
    };
    const unstar = (subject: string) => fireEvent.click(row(new RegExp(`^Star ${subject}$`)));

    it("takes the row out of the list, its pages and its count, and Undo puts it back", async () => {
      await openStarred();
      unstar("kept subject 2");
      expect(subjects().slice(0, 2)).toEqual(["kept subject 1", "kept subject 3"]);
      expect(screen.getByText("1 to 49 of 59")).toBeVisible();
      expect(mail.toast).toHaveBeenLastCalledWith("Star removed", expect.objectContaining({ action: expect.objectContaining({ label: "Undo" }) }));
      fireEvent.click(screen.getByRole("button", { name: /next/i }));
      expect(await screen.findByText("50 to 59 of 59")).toBeVisible();
      act(undo);
      expect(await screen.findByText("51 to 60 of 60")).toBeVisible();
      await waitFor(() => expect(mail.act.mock.calls.map((call) => call[1])).toEqual(["unstar", "star"]));
    });

    it("puts the row back when Gmail refuses", async () => {
      mail.act.mockRejectedValueOnce(new Error("synthetic"));
      await openStarred();
      unstar("kept subject 2");
      expect(screen.queryByText("kept subject 2")).toBeNull();
      expect(await screen.findByText("kept subject 2")).toBeVisible();
      expect(screen.getByText("1 to 50 of 60")).toBeVisible();
      expect(mail.toast.error).toHaveBeenCalledWith("Couldn’t remove the star. Try again.", expect.not.objectContaining({ action: expect.anything() }));
    });

    it("keeps the open email open, and the row in every other list", async () => {
      await openStarred();
      fireEvent.click(row(/kept subject 2,/));
      const star = () => within(screen.getByRole("group", { name: "Email actions" })).getByRole("button", { name: "Star" });
      await screen.findByRole("group", { name: "Email actions" });
      fireEvent.click(star());
      expect(star()).toHaveAttribute("aria-pressed", "false");
      act(() => { expect(unwindBackLayer("/one/gmail")).toBe(true); });
      expect(screen.queryByText("kept subject 2")).toBeNull();
      goToMail("Inbox");
      mail.toast.mockClear();
      unstar("work subject 2");
      unstar("work subject 2");
      expect(await screen.findByText("work subject 2")).toBeVisible();
      expect(mail.toast).not.toHaveBeenCalled();
    });
  });

  it("holds no list of an earlier visit once a folder was opened again", async () => {
    mail.page.mockImplementation(async () => ({ items: rowsOf("work", 3), next_cursor: null, total: 3 }));
    render(<Sections />);
    await screen.findByText("work subject 1");
    made.length = 0;
    for (let visit = 0; visit < 8; visit += 1) {
      goToMail("Trash");
      await waitFor(() => expect(asked().filter((list) => list === "all in:trash")).toHaveLength(visit + 1));
      await screen.findByText("work subject 1");
      goToMail("Inbox");
      await screen.findByText("work subject 1");
    }
    expect(made).toHaveLength(8);
    // The mock keeps what it was called with, and that leads back to the list that asked.
    mail.page.mockClear();
    setFlagsFromString("--expose_gc");
    const collect = runInNewContext("gc") as () => void;
    // The list still open to come back to, and one that React may keep from its last render.
    await waitFor(() => { collect(); expect(made.filter((list) => list.deref()).length).toBeLessThanOrEqual(2); });
  });

  it("opens a draft in One, and reads Drafts again once it was saved or sent", async () => {
    const onDraft = vi.fn();
    const view = render(<Sections start="drafts" onDraft={onDraft} />);
    await screen.findByText("draft subject 1");
    fireEvent.click(row(/draft subject 1,/));
    expect(onDraft).toHaveBeenCalledWith(expect.objectContaining({ subject: "draft subject 1", box: work }), false, expect.any(Function));
    expect(screen.queryByRole("article", { name: "Opened email" })).toBeNull();
    const [lists, counts] = [mail.page.mock.calls.length, mail.folderCounts.mock.calls.length];
    view.rerender(<Sections start="drafts" onDraft={onDraft} draftsChanged={1} />);
    await waitFor(() => expect(mail.page.mock.calls.length).toBe(lists + 1));
    expect(mail.folderCounts.mock.calls.length).toBe(counts + 1);
  });

  it("asks for one draft to be deleted, and never moves it to Trash by itself", async () => {
    const onDraft = vi.fn();
    render(<Sections start="drafts" onDraft={onDraft} />);
    await screen.findByText("draft subject 1");
    fireEvent.click(tool("draft subject 2", "Delete"));
    expect(onDraft).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ subject: "draft subject 2", box: work }), true, expect.any(Function));
    expect(mail.act).not.toHaveBeenCalled();
    expect(screen.getByText("draft subject 2")).toBeVisible();
  });

  it.each([
    ["the next row", 3, 2, "draft subject 3"], ["the row before it when it was the last", 2, 2, "draft subject 1"], ["the heading when none is left", 1, 1, "Drafts"],
  ] as const)("gives the focus to %s after a draft is deleted", async (_name, count, gone, next) => {
    const left = rowsOf("draft", count).filter((_row, index) => index !== gone - 1);
    let deleted = false;
    mail.page.mockImplementation(async () => ({ items: deleted ? left : rowsOf("draft", count), next_cursor: null, total: null }));
    const onDraft = vi.fn();
    const view = render(<Sections start="drafts" onDraft={onDraft} />);
    await screen.findByText(`draft subject ${gone}`);
    const button = tool(`draft subject ${gone}`, "Delete");
    button.focus();
    fireEvent.click(button);
    // The window closed first: the focus went back to the row, and then the row left the list.
    const back = onDraft.mock.calls[0]![2] as () => HTMLElement | null;
    expect(back()).toBe(button);
    deleted = true;
    view.rerender(<Sections start="drafts" onDraft={onDraft} draftsChanged={1} />);
    await waitFor(() => expect(screen.queryByText(`draft subject ${gone}`)).toBeNull());
    const landing = next === "Drafts" ? screen.getByRole("heading", { name: "Drafts" }) : screen.getByRole("button", { name: new RegExp(`${next},`) });
    expect(landing).toHaveFocus();
    // The row left first: the window is given the same place.
    expect(back()).toBe(landing);
  });

  it("opens a draft found by a search in One, like in Drafts, and searches again once it changed", async () => {
    const onDraft = vi.fn();
    mail.page.mockImplementation(async (_box, { folder }) => ({ items: rowsOf(names[folder]!, 2).map((item, index) => ({ ...item, draft: folder === "all" && index === 0 })), next_cursor: null, total: null }));
    const view = render(<Sections onDraft={onDraft} />);
    await screen.findByText("work subject 1");
    const box = screen.getByRole("combobox", { name: "Search mail" });
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "hall" } });
    fireEvent.keyDown(box, { key: "Enter" });
    const found = await screen.findByRole("button", { name: /^(Unread, )?Draft, .*draft subject 1,/ });
    expect(found).toHaveTextContent(/^Draft/);
    expect(screen.getByRole("button", { name: /draft subject 2,/ })).not.toHaveAccessibleName(/Draft, /);
    fireEvent.click(found);
    expect(onDraft).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ subject: "draft subject 1" }), false, expect.any(Function));
    expect(screen.queryByRole("article", { name: "Opened email" })).toBeNull();
    const searches = () => mail.page.mock.calls.filter(([, { folder }]) => folder === "all").length;
    const before = searches();
    view.rerender(<Sections onDraft={onDraft} draftsChanged={1} />);
    await waitFor(() => expect(searches()).toBe(before + 1));
    fireEvent.click(screen.getByRole("button", { name: /draft subject 2,/ }));
    expect(await screen.findByRole("article", { name: "Opened email" })).toBeVisible();
  });

  it("keeps drafts found by a search out of every group action", async () => {
    mail.page.mockImplementation(async (_box, { folder }) => ({ items: rowsOf(names[folder]!, 3).map((item, index) => ({ ...item, draft: folder === "all" && index === 0 })), next_cursor: null, total: null }));
    render(<Sections onDraft={vi.fn()} />);
    await screen.findByText("work subject 1");
    const box = screen.getByRole("combobox", { name: "Search mail" });
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "hall" } });
    fireEvent.keyDown(box, { key: "Enter" });
    const draft = await screen.findByRole("button", { name: /Draft, .*draft subject 1,/ });
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    expect(draft).toHaveAttribute("aria-disabled", "true");
    expect(draft).not.toHaveAttribute("aria-pressed");
    fireEvent.click(draft);
    expect(screen.getByText("0 selected")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /^Select all \d+ on this page$/ }));
    expect(screen.getByText("2 selected")).toBeVisible();
    expect(screen.getByRole("button", { name: "Clear all" })).toBeVisible();
    fireEvent.click(within(screen.getByRole("group", { name: "Selected emails" })).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(mail.act).toHaveBeenCalledOnce());
    expect(mail.act.mock.calls[0]![1]).toBe("trash");
    expect(mail.act.mock.calls[0]![2]).toHaveLength(2);
    expect(screen.getByRole("button", { name: /Draft, .*draft subject 1,/ })).not.toHaveAttribute("aria-disabled");
    // Only the draft is left: there is nothing to choose.
    expect(screen.getByRole("button", { name: "Select" })).toBeDisabled();
  });

  it("says how many are unread and when it last looked, and counts what is read here", async () => {
    render(<Sections />);
    expect(await screen.findByRole("heading", { name: "12 unread in your inbox" })).toBeVisible();
    expect(screen.getByText(/^Checked \d/)).toBeVisible();
    fireEvent.click(tool("work subject 1", "Mark read"));
    expect(screen.getByRole("heading", { name: "11 unread in your inbox" })).toBeVisible();
    const reads = mail.page.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Check for new mail" }));
    await waitFor(() => expect(mail.page.mock.calls.length).toBeGreaterThan(reads));
  });

  it("makes up no number when an older agent gives none", async () => {
    serve({ [work.account]: rowsOf("work", 3) });
    render(<Sections />);
    await screen.findByText("work subject 1");
    expect(screen.getByRole("heading", { name: "Your inbox" })).toBeVisible();
  });

  it("counts drafts, and says nothing when the count did not come", async () => {
    const view = render(<Sections />);
    await screen.findByText("work subject 1");
    expect(openMailMenu().at(4)).toHaveAccessibleName("Drafts, 2");
    view.unmount();
    mail.folderCounts.mockRejectedValue(new Error("synthetic"));
    render(<Sections />);
    await screen.findByText("work subject 1");
    expect(openMailMenu().at(4)).toHaveAccessibleName("Drafts");
  });

  it("hides Drafts and Sent counts when a later read fails", async () => {
    const view = render(<Sections />);
    await screen.findByText("work subject 1");
    expect(openMailMenu().at(4)).toHaveAccessibleName("Drafts, 2");
    const counts = mail.folderCounts.mock.calls.length;
    mail.folderCounts.mockRejectedValue(new Error("synthetic"));
    view.rerender(<Sections draftsChanged={1} />);
    await waitFor(() => expect(mail.folderCounts.mock.calls.length).toBe(counts + 1));
    await act(async () => undefined);
    expect(screen.getByRole("menuitemradio", { name: "Drafts" })).toBeVisible();
    expect(screen.getByRole("menuitemradio", { name: "Sent" })).toBeVisible();
  });

  describe("the owner's own labels", () => {
    const trips = (id: string, count: number | null) => ({ id, name: id === "Label_9" ? "trips" : "Trips", count });
    beforeEach(() => {
      mail.page.mockImplementation(async (box, { folder }) => ({ items: rowsOf(folder === "label" ? (box === work ? "trip" : "away") : "work", 3, box === work ? 0 : 30), next_cursor: null, total: 3 }));
      mail.menu.mockImplementation(async (box) => (box === work ? { receipts: { count: 500, more: true }, labels: [trips("Label_1", 3), { id: "Label_2", name: "Bills", count: 8 }] }
        : { receipts: { count: 20, more: false }, labels: [trips("Label_9", 4)] }));
    });
    const labels = async () => { openMailMenu(); return within(await screen.findByRole("group", { name: "Labels" })).getAllByRole("menuitemradio"); };
    const close = () => fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    it("counts only once the menu is open, and never shows a limit as a total", async () => {
      render(<Sections boxes={[work, home]} />);
      await screen.findAllByText("work subject 1");
      expect(mail.menu).not.toHaveBeenCalled();
      expect((await labels()).map((item) => item.getAttribute("aria-label"))).toEqual(["Bills, 8", "Trips, 7"]);
      expect(screen.getByRole("menuitemradio", { name: "Receipts, 520+" })).toBeVisible();
      expect(screen.getByRole("menuitemradio", { name: "Sent, 2,408" })).toBeVisible();
      close();
      await labels();
      expect(mail.menu).toHaveBeenCalledTimes(2);
    });

    it("opens a label in each mailbox that has it, keeps archived mail there, and Back leaves it", async () => {
      const boxes = [work, home];
      render(<Sections boxes={boxes} />);
      await screen.findAllByText("work subject 1");
      const [bills, both] = await labels();
      expect(bills).toHaveAccessibleName("Bills, 8");
      mail.page.mockClear();
      fireEvent.click(both!);
      expect(await screen.findByText("away subject 1")).toBeVisible();
      expect(screen.getByRole("heading", { name: "Trips" })).toBeVisible();
      expect(mailTab("Trips")).toHaveAttribute("aria-selected", "true");
      expect(mail.page.mock.calls.map(([box, input]) => [box, input.folder, input.label])).toEqual([[work, "label", "Label_1"], [home, "label", "Label_9"]]);
      expect(window.location.search).toBe("?label=account-work.Label_1");
      fireEvent.click(tool("trip subject 2", "Archive"));
      expect(screen.getByText("trip subject 2")).toBeVisible();
      fireEvent.click(filter("Unread"));
      await waitFor(() => expect(mail.page.mock.lastCall![1]).toMatchObject({ folder: "label", filters: { unread: true } }));
      act(() => { expect(unwindBackLayer("/one/gmail")).toBe(true); });
      expect(await screen.findByText("away subject 1")).toBeVisible();
      mail.page.mockClear();
      fireEvent.click((await labels())[0]!);
      await waitFor(() => expect(mail.page.mock.calls.map(([box, input]) => [box, input.label])).toEqual([[work, "Label_2"]]));
      goToMail("Inbox");
      expect(window.location.search).toBe("");
      await act(async () => undefined);
    });

    it("opens the label in the address, and says when it is not there", async () => {
      window.history.replaceState(null, "", "/one/gmail?workspace=label&label=account-work.Label_1");
      const view = render(<Sections start="label" />);
      expect(await screen.findByText("trip subject 1")).toBeVisible();
      view.unmount();
      window.history.replaceState(null, "", "/one/gmail?workspace=label&label=account-work.Label_404");
      render(<Sections start="label" />);
      expect(await screen.findByText("This label isn’t in the mailboxes shown.")).toBeVisible();
    });

    it("shows no labels from an older agent", async () => {
      mail.menu.mockRejectedValue(new Error("synthetic"));
      render(<Sections />);
      await screen.findByText("work subject 1");
      openMailMenu();
      await act(async () => undefined);
      expect(screen.queryByRole("group", { name: "Labels" })).toBeNull();
      expect(screen.getByRole("menuitemradio", { name: "Receipts" })).toBeVisible();
    });
  });

  it("puts drafts that look the same in one line, which only opens", async () => {
    const drafts = rowsOf("draft", 4).map((item, index) => ({ ...item, subject: index < 3 ? "Hall booking" : item.subject, to: "Maya Rao", recipients: index === 2 ? "others" : "maya", draft: true }));
    mail.page.mockImplementation(async () => ({ items: drafts, next_cursor: null, total: 4 }));
    const onDraft = vi.fn();
    render(<Sections start="drafts" onDraft={onDraft} />);
    const group = await screen.findByRole("button", { name: /^2 drafts, To: Maya Rao, Hall booking/ });
    // The one to somebody else stays apart, though it reads the same.
    expect(screen.getAllByRole("button", { name: /Draft, To: Maya Rao, Hall booking/ })).toHaveLength(1);
    expect(within(group.closest("li")!).getAllByRole("button")).toEqual([group]);
    fireEvent.click(group);
    expect(onDraft).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("list", { name: "2 drafts, Hall booking" })).getAllByRole("button", { name: /Draft, To/ })[1]!);
    expect(onDraft).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ source: drafts[1]!.source }), false, expect.any(Function));
  });

  it("writes in One when it can", async () => {
    const onCompose = vi.fn();
    render(<Sections onCompose={onCompose} boxes={[work, home]} />);
    fireEvent.click(await screen.findByRole("button", { name: "Compose" }));
    expect(onCompose).toHaveBeenCalledTimes(1);
  });
});

describe("Inbox pages", () => {
  it("puts the two parts of the first page in one order", async () => {
    const [first, second, third] = rowsOf("work", 3) as [MailInboxRow, MailInboxRow, MailInboxRow];
    mail.page.mockImplementation(async (_box, { cursor }) => (cursor
      ? { items: [second], next_cursor: null, total: null } : { items: [first, third], next_cursor: "rest", total: 3 }));
    show();
    await waitFor(() => expect(subjects()).toEqual(["work subject 1", "work subject 2", "work subject 3"]));
    // What a row's marks mean is said to a mouse as well.
    for (const title of ["Unread", "Has attachment", "4 messages"]) expect(screen.getByTitle(title)).toBeInTheDocument();
  });

  it("shows 50 at a time, has the next page ready, and keeps the pages it has seen", async () => {
    show();
    expect(await screen.findByText("1 to 50 of 120")).toBeVisible();
    expect(subjects()).toHaveLength(50);
    await waitFor(() => expect(mail.page).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("button", { name: "Go to previous page" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Go to next page" }));
    expect(await screen.findByText("51 to 100 of 120")).toBeVisible();
    expect(subjects()[0]).toBe("work subject 51");
    await waitFor(() => expect(mail.page).toHaveBeenCalledTimes(3));
    fireEvent.click(screen.getByRole("button", { name: "Go to next page" }));
    expect(await screen.findByText("101 to 120 of 120")).toBeVisible();
    expect(screen.getByRole("button", { name: "Go to next page" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Go to previous page" }));
    fireEvent.click(await screen.findByRole("button", { name: "Go to previous page" }));
    expect(await screen.findByText("1 to 50 of 120")).toBeVisible();
    expect(mail.page).toHaveBeenCalledTimes(3);
  });

  it("stays on the page and offers another try when the next one does not come", async () => {
    show();
    await screen.findByText("1 to 50 of 120");
    await waitFor(() => expect(mail.page).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole("button", { name: "Go to next page" }));
    await screen.findByText("51 to 100 of 120");
    cleanup();
    serve({ [work.account]: rowsOf("work", 120) });
    const answer = mail.page.getMockImplementation()!;
    let broken = true;
    mail.page.mockImplementation(async (box, input, signal) => {
      if (input.cursor && broken) throw new Error("synthetic");
      return answer(box, input, signal);
    });
    show();
    await screen.findByText("1 to 50 of 120");
    fireEvent.click(screen.getByRole("button", { name: "Go to next page" }));
    expect(await screen.findByText("Couldn’t load the next page.")).toBeVisible();
    expect(subjects()[0]).toBe("work subject 1");
    broken = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("51 to 100 of 120")).toBeVisible();
  });

  it("starts again from the first page, quietly, when its place in the mailbox lapsed", async () => {
    const answer = mail.page.getMockImplementation()!;
    let lapsed = true;
    mail.page.mockImplementation(async (box, input, signal) => {
      if (input.cursor && lapsed) throw new MailPageExpiredError();
      return answer(box, input, signal);
    });
    show();
    await screen.findByText("1 to 50 of 120");
    await waitFor(() => expect(mail.page).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole("button", { name: "Go to next page" }));
    await waitFor(() => expect(mail.page.mock.calls.length).toBeGreaterThanOrEqual(5));
    expect(screen.getByText("1 to 50 of 120")).toBeVisible();
    expect(screen.queryByText("Couldn’t load the next page.")).toBeNull();
    lapsed = false;
    fireEvent.click(screen.getByRole("button", { name: "Go to next page" }));
    expect(await screen.findByText("51 to 100 of 120")).toBeVisible();
  });

  it("calls the owner Me on mail they sent", async () => {
    serve({ [work.account]: rowsOf("work", 1).map((item) => ({ ...item, sender: "Neha", sender_address: "Work@example.test" })) });
    show();
    expect(await screen.findByRole("button", { name: /^Unread, Me, work subject 1/ })).toBeVisible();
  });

  it("names who the owner wrote to when the agent says so", async () => {
    serve({ [work.account]: rowsOf("work", 1).map((item) => ({ ...item, sender_address: "Work@example.test", to: "Bo" })) });
    show();
    expect(await screen.findByRole("button", { name: /^Unread, To: Bo, work subject 1/ })).toBeVisible();
  });

  it("merges mailboxes by date, names each row's mailbox, and leaves nothing out between pages", async () => {
    show([work, home]);
    expect(await screen.findByText("1 to 50 of 180")).toBeVisible();
    expect(subjects().slice(0, 4)).toEqual(["work subject 1", "home subject 1", "work subject 2", "home subject 2"]);
    expect(row(/Sender 1, home subject 1.*home@example\.test/)).toBeVisible();
    const seen = subjects();
    for (const range of ["51 to 100 of 180", "101 to 150 of 180", "151 to 180 of 180"]) {
      fireEvent.click(screen.getByRole("button", { name: "Go to next page" }));
      await screen.findByText(range);
      seen.push(...subjects());
    }
    expect(new Set(seen).size).toBe(180);
  });

  it("names a mailbox that fails and still shows the others", async () => {
    const answer = mail.page.getMockImplementation()!;
    mail.page.mockImplementation(async (box, input, signal) => { if (box === home) throw new Error("synthetic"); return answer(box, input, signal); });
    show([work, home]);
    expect(await screen.findByText("Couldn’t load home@example.test.")).toBeVisible();
    expect(subjects()[1]).toBe("work subject 2");
    // The length of a list with a mailbox missing is not known.
    expect(screen.getByText("1 to 50")).toBeVisible();
  });

  it.each([
    ["an empty inbox", async () => ({ items: [], next_cursor: null, total: 0 }), "Your inbox is empty."],
    ["a failed read", async () => { throw new Error("synthetic secret"); }, "Couldn’t load your inbox."],
    ["an older private agent", async () => { throw new MailInboxNotAvailableError(); }, "Your agent needs an update to show your inbox."],
  ])("says what happened for %s", async (_name, answer, copy) => {
    mail.page.mockImplementation(answer);
    show();
    expect(await screen.findByText(copy)).toBeVisible();
    expect(document.body.textContent).not.toContain("synthetic secret");
  });

  it("says when the device is offline and loads once it is back", async () => {
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const answer = mail.page.getMockImplementation()!;
    mail.page.mockRejectedValue(new Error("offline"));
    show();
    expect(await screen.findByText(/You’re offline/)).toBeVisible();
    online.mockReturnValue(true);
    mail.page.mockImplementation(answer);
    act(() => { window.dispatchEvent(new Event("online")); });
    expect(await screen.findByText("1 to 50 of 120")).toBeVisible();
  });

  it("holds newer mail back until it is asked for", async () => {
    show();
    await screen.findByText("1 to 50 of 120");
    const fresh = { ...rowsOf("fresh", 1)[0]!, received_at: "2026-12-20T13:00:00Z" };
    serve({ [work.account]: [fresh, ...rowsOf("work", 120)] });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5 * 60_000);
    act(() => { window.dispatchEvent(new Event("focus")); });
    const waiting = await screen.findByRole("button", { name: "1 new email" });
    expect(subjects()[0]).toBe("work subject 1");
    fireEvent.click(waiting);
    expect(subjects()[0]).toBe("fresh subject 1");
    expect(screen.queryByRole("button", { name: "1 new email" })).toBeNull();
  });

  it("drops every email when the vault session changes", async () => {
    show();
    await screen.findByText("work subject 1");
    mail.page.mockImplementation(() => new Promise(() => undefined));
    act(advanceVaultSessionEpoch);
    expect(screen.queryByText("work subject 1")).toBeNull();
  });
});

describe("Inbox actions", () => {
  it.each(["renewal", "grant change", "unknown outcome"])("never restores an archived row after %s", async (race) => {
    const owner = "archive-owner";
    publishValidatedAuthSessionOwner(owner);
    onTestFinished(() => { publishValidatedAuthSessionOwner(null); });
    serve({ [work.account]: rowsOf("work", 3) });
    let answer!: () => void;
    mail.act.mockImplementationOnce((_box, action, sources) => new Promise((resolve, reject) => {
      answer = () => race === "unknown outcome" ? reject(new MailOutcomeUnknownError()) : resolve({ action, done: sources, failed: [] });
    }));
    const first = render(<MailInbox owner={owner} boxes={[work]} onReply={onReply} onCompose={onCompose} onAllowChanges={onAllowChanges} />);
    await screen.findByText("work subject 1");
    fireEvent.click(tool("work subject 1", "Archive"));
    await waitFor(() => expect(mail.act).toHaveBeenCalledOnce());
    if (race === "grant change") {
      act(() => { window.dispatchEvent(new CustomEvent(PRIVATE_MAIL_GRANTS_CHANGED)); });
      await screen.findByText("work subject 1");
    }
    mail.page.mockReturnValue(new Promise(() => {}));
    if (race === "renewal") act(() => advanceVaultSessionEpoch({ renewal: true }));
    const passive = race === "unknown outcome"
      ? render(<MailInbox owner={owner} boxes={[work]} onReply={onReply} onCompose={onCompose} onAllowChanges={onAllowChanges} />)
      : null;
    if (passive) expect(within(passive.container).getByText("work subject 2")).toBeVisible();
    await act(async () => answer());
    if (passive) {
      expect(within(passive.container).queryByText("work subject 2")).toBeNull();
      passive.unmount();
    }
    first.unmount();
    render(<MailInboxCopy owner={owner} boxes={[work]} place="inbox" onPlace={vi.fn()} />);
    expect(screen.queryByText("work subject 1")).toBeNull();
    if (race === "unknown outcome") expect(screen.queryByText("work subject 2")).toBeNull();
    else expect(screen.getByText("work subject 2")).toBeVisible();
  });

  it.each(["empty", "offline", "failed"])("keeps a restored %s inbox provisional until a live page arrives", async (state) => {
    const owner = "restored-inbox";
    publishValidatedAuthSessionOwner(owner);
    onTestFinished(() => { publishValidatedAuthSessionOwner(null); });
    const open = () => render(<MailInbox owner={owner} boxes={[work]} onReply={onReply} onCompose={onCompose} onAllowChanges={onAllowChanges} />);
    serve({ [work.account]: rowsOf("work", 1) });
    const first = open();
    await screen.findByText("work subject 1");
    if (state === "empty") {
      fireEvent.click(tool("work subject 1", "Archive"));
      await act(async () => undefined);
    }
    first.unmount();
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(state !== "offline");
    let finish!: () => void;
    if (state !== "empty") mail.page.mockRejectedValueOnce(new Error("check failed"));
    mail.page.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ items: rowsOf("fresh", 1), next_cursor: null, total: 1 });
    }));
    open();
    await act(async () => undefined);
    expect(screen.queryByText("Your inbox is empty.")).toBeNull();
    if (state !== "empty") {
      expect(screen.getByText("work subject 1")).toBeVisible();
      expect(screen.getByRole("button", { name: "Select" })).toBeDisabled();
      expect(screen.getByRole("alert")).toHaveTextContent(state === "offline" ? /offline/i : /Couldn’t/i);
      online.mockReturnValue(true);
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    }
    await act(async () => finish());
    expect(screen.getByText("fresh subject 1")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("blocks selection, swipe, and row actions on restored mail until the live read", async () => {
    publishValidatedAuthSessionOwner("copy-owner");
    onTestFinished(() => { publishValidatedAuthSessionOwner(null); });
    serve({ [work.account]: rowsOf("work", 3) });
    const props = { owner: "copy-owner", boxes: [work], onReply: vi.fn(), onCompose: vi.fn(), onAllowChanges: vi.fn() };
    const first = render(<MailInbox {...props} />);
    await screen.findByText("work subject 1");
    first.unmount();
    const calls = mail.page.mock.calls.length;
    const passive = render(<MailInboxCopy owner={props.owner} boxes={props.boxes} place="inbox" onPlace={vi.fn()} />);
    expect(screen.getByText("work subject 1")).toBeVisible();
    expect(screen.queryByText("Loading your inbox")).toBeNull();
    expect(mail.page).toHaveBeenCalledTimes(calls);
    passive.unmount();
    let resolve!: (page: MailInboxPage) => void;
    mail.page.mockReturnValueOnce(new Promise<MailInboxPage>(done => { resolve = done; }));
    render(<MailInbox {...props} />);
    const subject = screen.getByText("work subject 1");
    expect(subject).toBeVisible();
    expect(screen.getByRole("button", { name: "Select" })).toBeDisabled();
    for (const [type, clientX] of [["pointerdown", 50], ["pointermove", 165], ["pointerup", 165]] as const) {
      fireEvent(subject, Object.assign(new Event(type, { bubbles: true }), { pointerType: "touch", isPrimary: true, pointerId: 1, clientX, clientY: 50 }));
    }
    const actions = within(screen.getByRole("group", { name: "Actions for work subject 1" }));
    fireEvent.click(actions.getByRole("button", { name: "Reply" }));
    fireEvent.click(actions.getByRole("button", { name: "Delete" }));
    expect(props.onReply).not.toHaveBeenCalled();
    expect(mail.act).not.toHaveBeenCalled();
    expect(subject).toBeVisible();
    await act(async () => resolve({ items: rowsOf("work", 3), next_cursor: null, total: 3, unread: 1 }));
    expect(screen.getByRole("button", { name: "Select" })).toBeEnabled();
    fireEvent.click(within(screen.getByRole("group", { name: "Actions for work subject 1" })).getByRole("button", { name: "Archive" }));
    await waitFor(() => expect(mail.act).toHaveBeenCalledTimes(1));
  });
  it("archives at once, leaves the other rows where they were, and puts the row back with Undo", async () => {
    let finish!: () => void;
    mail.act.mockImplementationOnce((_box, action, sources) => new Promise((resolve) => { finish = () => resolve({ action, done: [...sources], failed: [] }); }));
    show();
    await screen.findByText("1 to 50 of 120");
    fireEvent.click(tool("work subject 3", "Archive"));
    expect(subjects().slice(0, 4)).toEqual(["work subject 1", "work subject 2", "work subject 4", "work subject 5"]);
    expect(subjects()).toHaveLength(49);
    expect(screen.getByText("1 to 49 of 119")).toBeVisible();
    expect(mail.toast).toHaveBeenLastCalledWith("Archived", expect.objectContaining({ duration: 10_000, position: "bottom-center", action: expect.objectContaining({ label: "Undo" }) }));
    act(() => advanceVaultSessionEpoch({ renewal: true }));
    act(undo);
    expect(subjects()[2]).toBe("work subject 3");
    // Undo waits for Gmail's answer to the first change, so the two can never cross.
    await waitFor(() => expect(mail.act).toHaveBeenCalledTimes(1));
    await act(async () => finish());
    await waitFor(() => expect(mail.act).toHaveBeenCalledTimes(2));
    expect(mail.act.mock.calls[1]!.slice(0, 3)).toEqual([work, "unarchive", [rowsOf("work", 3)[2]!.source]]);
  });

  it.each([
    ["a refusal", async () => { throw new Error("synthetic"); }, "Couldn’t delete this email. Back in the list."],
    ["a lost answer", async () => { throw new MailOutcomeUnknownError(); }, "Couldn’t confirm this change. Check Gmail."],
  ])("puts the row back and says so after %s", async (_name, answer, copy) => {
    mail.act.mockImplementationOnce(answer);
    show();
    await screen.findByText("1 to 50 of 120");
    fireEvent.click(tool("work subject 2", "Delete"));
    expect(subjects()[1]).toBe("work subject 3");
    await waitFor(() => expect(mail.toast.error).toHaveBeenCalledWith(copy, expect.not.objectContaining({ action: expect.anything() })));
    expect(subjects()[1]).toBe("work subject 2");
  });

  it("leaves the row in Trash and says why when the agent is too old to undo exactly", async () => {
    mail.act.mockImplementationOnce(async (_box, action, sources) => ({ action, done: [...sources], failed: [] }))
      .mockImplementationOnce(async () => { throw new MailInboxNotAvailableError("old"); });
    show();
    await screen.findByText("1 to 50 of 120");
    fireEvent.click(tool("work subject 2", "Delete"));
    await waitFor(() => expect(mail.act).toHaveBeenCalledTimes(1));
    act(undo);
    await waitFor(() => expect(mail.toast.error).toHaveBeenCalledWith("Your agent needs an update to do that. Nothing changed.", expect.anything()));
    expect(subjects()[1]).toBe("work subject 3");
  });

  it("takes back both of two quick changes when neither reached Gmail", async () => {
    mail.act.mockImplementation(async () => { throw new Error("synthetic"); });
    show();
    await screen.findByText("1 to 50 of 120");
    fireEvent.click(row(/^Star work subject 2$/));
    fireEvent.click(tool("work subject 2", "Archive"));
    await waitFor(() => expect(mail.act).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(subjects()[1]).toBe("work subject 2"));
    expect(row(/^Star work subject 2$/)).toHaveAttribute("aria-pressed", "false");
  });

  it("reads the page again after a lost answer and never repeats the change", async () => {
    mail.act.mockImplementationOnce(async () => { throw new MailOutcomeUnknownError(); });
    show();
    await screen.findByText("1 to 50 of 120");
    await waitFor(() => expect(mail.page).toHaveBeenCalledTimes(2));
    // Gmail did archive it, and only its list can say so.
    serve({ [work.account]: rowsOf("work", 120).filter((_, index) => index !== 1) });
    fireEvent.click(tool("work subject 2", "Archive"));
    expect(await screen.findByText("1 to 50 of 119")).toBeVisible();
    expect(subjects()[1]).toBe("work subject 3");
    expect(mail.act).toHaveBeenCalledTimes(1);
  });

  it("asks once for permission to change mail, for the mailbox that lacks it", async () => {
    mail.act.mockRejectedValue(new MailChangePermissionError());
    show([work, home]);
    await screen.findByText("1 to 50 of 180");
    fireEvent.click(tool("home subject 1", "Archive"));
    fireEvent.click(await screen.findByRole("button", { name: "Allow changes" }));
    expect(onAllowChanges).toHaveBeenCalledWith(home);
    expect(subjects()[1]).toBe("home subject 1");
  });

  it("stars and marks read in place", async () => {
    show();
    await screen.findByText("1 to 50 of 120");
    fireEvent.click(screen.getByRole("button", { name: "Star work subject 2" }));
    expect(screen.getByRole("button", { name: "Star work subject 2" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(tool("work subject 1", "Mark read"));
    expect(tool("work subject 1", "Mark unread")).toBeInTheDocument();
    await waitFor(() => expect(mail.act.mock.calls.map((call) => call[1])).toEqual(["star", "mark_read"]));
  });

  it("changes several at once in one request per mailbox, and undoes exactly those", async () => {
    show([work, home]);
    await screen.findByText("1 to 50 of 180");
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    for (const name of [/work subject 1,/, /home subject 1,/, /work subject 2,/]) fireEvent.click(row(name));
    expect(screen.getByText("3 selected")).toBeVisible();
    fireEvent.click(within(screen.getByRole("group", { name: "Selected emails" })).getByRole("button", { name: "Archive" }));
    expect(subjects()[0]).toBe("home subject 2");
    expect(mail.toast).toHaveBeenLastCalledWith("3 archived", expect.anything());
    await waitFor(() => expect(mail.act).toHaveBeenCalledTimes(2));
    expect(mail.act.mock.calls.map((call) => [call[0], call[2].length])).toEqual([[work, 2], [home, 1]]);
    act(undo);
    await waitFor(() => expect(mail.act).toHaveBeenCalledTimes(4));
    expect(subjects().slice(0, 3)).toEqual(["work subject 1", "home subject 1", "work subject 2"]);
  });

  it("keeps every star while choosing", async () => {
    show();
    await screen.findByText("1 to 50 of 120");
    expect(screen.getAllByRole("button", { name: /^Star / })).toHaveLength(50);
    fireEvent.click(screen.getByRole("button", { name: "Star work subject 2" }));
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    expect(screen.getAllByRole("button", { name: /^Star / })).toHaveLength(50);
    expect(screen.getByRole("button", { name: "Star work subject 2" })).toHaveAttribute("aria-pressed", "true");
    // A star is a star while choosing too: it never picks the row.
    fireEvent.click(screen.getByRole("button", { name: "Star work subject 3" }));
    expect(screen.getByText("0 selected")).toBeVisible();
  });

  it("keeps the ones Gmail refused out of a partial success", async () => {
    mail.act.mockImplementationOnce(async (_box, action, sources) => ({ action, done: sources.slice(1), failed: sources.slice(0, 1) }));
    show();
    await screen.findByText("1 to 50 of 120");
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(screen.getByRole("button", { name: /^Select all \d+ on this page$/ }));
    const remove = () => fireEvent.click(within(screen.getByRole("group", { name: "Selected emails" })).getByRole("button", { name: "Delete" }));
    remove();
    // This many at once are asked about first. Cancel keeps them, and what was chosen.
    const ask = screen.getByRole("alertdialog", { name: "Delete 50 emails?" });
    expect(ask).toHaveTextContent("They move to Trash in work@example.test.");
    fireEvent.click(within(ask).getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("50 selected")).toBeVisible();
    expect(mail.act).not.toHaveBeenCalled();
    remove();
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(subjects()).toEqual(["work subject 1"]));
    expect(mail.toast.error).toHaveBeenCalledWith("Couldn’t delete this email. Back in the list.", expect.anything());
  });

  describe("more than one page at once", () => {
    const group = () => within(screen.getByRole("group", { name: "Selected emails" }));
    const picks = (count: number) => rowsOf("work", count).map(({ source, thread_ref, unread }) => ({ source, thread_ref, unread }));
    const selectAll = async (offer: string | RegExp) => {
      fireEvent.click(screen.getByRole("button", { name: "Select" }));
      expect(screen.queryByRole("button", { name: offer })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Select all 50 on this page" }));
      fireEvent.click(screen.getByRole("button", { name: offer }));
      await act(async () => undefined);
    };
    const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const start = async () => {
      show();
      await act(async () => undefined);
      await act(async () => undefined);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    };
    afterEach(() => { vi.useRealTimers(); });

    it.each([false, true])("keeps a confirmed bulk delete out of a reopened inbox when an older read arrives last (renewal %s)", async (renewal) => {
      publishValidatedAuthSessionOwner("bulk-owner");
      onTestFinished(() => { publishValidatedAuthSessionOwner(null); });
      const open = () => render(<MailInbox owner="bulk-owner" boxes={[work]} onReply={onReply} onCompose={onCompose} onAllowChanges={onAllowChanges} />);
      mail.choose.mockResolvedValue({ items: picks(120), more: false });
      let confirm!: () => void;
      mail.act.mockImplementationOnce((_box, action, sources) => new Promise((resolve) => {
        confirm = () => resolve({ action, done: sources, failed: [] });
      }));
      const first = open();
      await screen.findByText("1 to 50 of 120");
      await selectAll("Select all 120 in Inbox");
      fireEvent.click(group().getByRole("button", { name: "Delete" }));
      fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete" }));
      await waitFor(() => expect(mail.act).toHaveBeenCalledOnce());
      if (renewal) {
        mail.page.mockReturnValue(new Promise(() => {}));
        act(() => advanceVaultSessionEpoch({ renewal: true }));
      }
      first.unmount();

      let stale!: () => void;
      mail.page.mockImplementationOnce(() => new Promise((resolve) => {
        stale = () => resolve({ items: rowsOf("work", 50), next_cursor: null, total: 50 });
      })).mockReturnValue(new Promise(() => {}));
      const second = open();
      expect(screen.getByText("work subject 1")).toBeVisible();
      await act(async () => confirm());
      await act(async () => stale());
      expect(mail.act).toHaveBeenCalledOnce();
      expect(screen.queryByText("work subject 1")).toBeNull();
      second.unmount();
      open();
      expect(screen.queryByText("work subject 1")).toBeNull();
      expect(screen.queryByText("Your inbox is empty.")).toBeNull();
    });

    it("asks with the exact number, goes 50 at a time and no faster than Gmail allows, says what failed, and undoes only what changed", async () => {
      mail.choose.mockResolvedValue({ items: picks(120), more: false });
      await start();
      await selectAll("Select all 120 in Inbox");
      expect(screen.getByText("120 selected")).toBeVisible();
      fireEvent.click(group().getByRole("button", { name: "Archive" }));
      expect(mail.act).not.toHaveBeenCalled();
      const ask = screen.getByRole("alertdialog", { name: "Archive 120 emails?" });
      mail.act.mockImplementationOnce(confirmAll).mockImplementationOnce(async (_box, action, sources) => ({ action, done: sources.slice(3), failed: sources.slice(0, 3) }));
      fireEvent.click(within(ask).getByRole("button", { name: "Archive" }));
      await wait(0);
      expect(mail.act).toHaveBeenCalledTimes(1);
      expect(screen.getByText("Archiving. 50 of 120 done.")).toBeVisible();
      act(() => advanceVaultSessionEpoch({ renewal: true }));
      await wait(41_000);
      expect(mail.act).toHaveBeenCalledTimes(1);
      await wait(2_000);
      expect(mail.act).toHaveBeenCalledTimes(2);
      await wait(43_000);
      expect(mail.act.mock.calls.map(([, action, sources]) => [action, sources.length])).toEqual([["archive", 50], ["archive", 50], ["archive", 20]]);
      expect(screen.getByText("117 archived. 3 not changed.")).toBeVisible();
      mail.act.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
      await wait(0); await wait(43_000); await wait(43_000);
      expect(mail.act.mock.calls.map(([, action, sources]) => [action, sources.length])).toEqual([["unarchive", 50], ["unarchive", 50], ["unarchive", 17]]);
      expect(screen.getByText("117 put back.")).toBeVisible();
    });

    it("stops when asked, and when an answer was lost, and never counts what was not confirmed", async () => {
      mail.choose.mockResolvedValue({ items: picks(120), more: false });
      await start();
      await selectAll("Select all 120 in Inbox");
      const run = () => { fireEvent.click(group().getByRole("button", { name: "Delete" })); fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete" })); };
      run();
      await wait(0);
      fireEvent.click(screen.getByRole("button", { name: "Stop" }));
      await wait(0);
      expect(screen.getByText("50 moved to Trash. 70 not changed.")).toBeVisible();
      await wait(100_000);
      expect(mail.act).toHaveBeenCalledTimes(1);
    });

    it("marks read only the unread ones, and leaves out what is hidden or was never offered", async () => {
      mail.choose.mockResolvedValue({ items: picks(120).map((item, index) => ({ ...item, unread: index === 0 || index === 110 })), more: false });
      await start();
      await selectAll("Select all 120 in Inbox");
      fireEvent.click(group().getByRole("button", { name: "Read" }));
      expect(screen.getByRole("alertdialog", { name: "Mark 2 emails read?" })).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      // Turning the page starts the choice again, so nothing out of sight stays picked.
      fireEvent.click(screen.getByRole("button", { name: /next/i }));
      await wait(0);
      expect(screen.getByText("0 selected")).toBeVisible();
    });

    it("offers no more when an older agent cannot name them", async () => {
      mail.choose.mockRejectedValue(new MailInboxNotAvailableError());
      await start();
      await selectAll("Select all 120 in Inbox");
      expect(mail.toast.error).toHaveBeenCalledWith("Your agent needs an update to select more.");
      expect(screen.getByText("50 selected")).toBeVisible();
      expect(screen.queryByRole("button", { name: /in Inbox$/ })).toBeNull();
    });
  });

  it("swipes right to archive and left to delete, where it cannot snooze, with a finger, and lets the page scroll", async () => {
    show();
    await screen.findByText("1 to 50 of 120");
    // jsdom has no PointerEvent: keep the coordinates and add the fields the handler reads.
    const pointer = (target: Element, type: string, x: number, y: number) => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
      Object.defineProperties(event, { pointerId: { value: 1 }, pointerType: { value: "touch" }, isPrimary: { value: true } });
      fireEvent(target, event);
    };
    const swipe = (name: RegExp, dx: number, dy = 0) => {
      const target = row(name);
      pointer(target, "pointerdown", 200, 200);
      pointer(target, "pointermove", 200 + dx / 2, 200 + dy / 2);
      pointer(target, "pointermove", 200 + dx, 200 + dy);
      pointer(target, "pointerup", 200 + dx, 200 + dy);
      if (!dy) fireEvent.click(target);
    };
    swipe(/work subject 2,/, 100);
    swipe(/work subject 3,/, -100);
    swipe(/work subject 4,/, 50);
    await waitFor(() => expect(mail.act.mock.calls.map((call) => call[1])).toEqual(["archive", "trash"]));
    // A short slide is neither an action nor a tap.
    expect(screen.queryByRole("article")).toBeNull();
    swipe(/work subject 5,/, 20, 120);
    expect(mail.act).toHaveBeenCalledTimes(2);
  });
});

describe("Reading and the view", () => {
  it("opens the conversation, marks it read, offers every action, and comes back to the row", async () => {
    show();
    fireEvent.click(await screen.findByRole("button", { name: /work subject 1,/ }));
    expect(await screen.findByText("The whole letter.")).toBeVisible();
    expect(mail.act.mock.calls[0]!.slice(1, 3)).toEqual(["mark_read", [rowsOf("work", 1)[0]!.source]]);
    const actions = within(screen.getByRole("group", { name: "Email actions" }));
    expect(actions.getAllByRole("button").map((button) => button.getAttribute("aria-label") ?? button.textContent)).toEqual(["Star", "Archive", "Mark unread", "Delete"]);
    fireEvent.click(screen.getByRole("button", { name: /^Reply/ }));
    expect(onReply).toHaveBeenCalledWith(expect.objectContaining({ source: rowsOf("work", 1)[0]!.source, box: work }));
    act(() => { expect(unwindBackLayer("/one/gmail")).toBe(true); });
    expect(row(/^Sender 1, work subject 1,/)).toHaveFocus();
    expect(mail.toast).not.toHaveBeenCalled();
  });

  it("keeps the email open when it is marked unread, and offers to mark it read", async () => {
    show();
    fireEvent.click(await screen.findByRole("button", { name: /work subject 2,/ }));
    const actions = within(await screen.findByRole("group", { name: "Email actions" }));
    fireEvent.click(actions.getByRole("button", { name: "Mark unread" }));
    expect(screen.getByRole("article", { name: "Opened email" })).toBeVisible();
    fireEvent.click(actions.getByRole("button", { name: "Mark read" }));
    expect(actions.getByRole("button", { name: "Mark unread" })).toBeVisible();
    await act(async () => undefined);
  });

  it("goes back to the list when the open email is archived", async () => {
    show();
    fireEvent.click(await screen.findByRole("button", { name: /work subject 2,/ }));
    fireEvent.click(within(await screen.findByRole("group", { name: "Email actions" })).getByRole("button", { name: "Archive" }));
    expect(screen.queryByRole("article")).toBeNull();
    expect(subjects()[1]).toBe("work subject 3");
    await act(async () => undefined);
  });

  it("remembers Compact on this device and starts Expanded", async () => {
    const first = show();
    await screen.findByText("1 to 50 of 120");
    const compact = async () => {
      fireEvent.keyDown(screen.getByRole("button", { name: /Choose a list$/ }), { key: "Enter" });
      return screen.findByRole("menuitemcheckbox", { name: "Compact view" });
    };
    expect(await compact()).not.toBeChecked();
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Compact view" }));
    // The menu stays open, like for the mailboxes.
    expect(screen.getByRole("menuitemcheckbox", { name: "Compact view" })).toBeChecked();
    first.unmount();
    show();
    await screen.findByText("1 to 50 of 120");
    expect(await compact()).toBeChecked();
  });

  it("keeps the place of earlier emails while the conversation loads", async () => {
    mail.conversation.mockReturnValue(new Promise(() => undefined));
    show();
    fireEvent.click(await screen.findByRole("button", { name: /work subject 3,/ }));
    expect(await screen.findByText("4 emails")).toBeVisible();
  });

  it("leaves the first words of every email out once previews are hidden, and remembers it", async () => {
    const first = show();
    expect(await screen.findByText("Preview 1")).toBeVisible();
    openMailMenu();
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Hide previews" }));
    expect(screen.queryByText("Preview 1")).toBeNull();
    first.unmount();
    show();
    await screen.findByText("work subject 1");
    expect(screen.queryByText("Preview 1")).toBeNull();
  });

  it("moves between conversations with the arrow keys", async () => {
    show();
    const first = await screen.findByRole("button", { name: /work subject 1,/ });
    first.focus();
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(row(/work subject 2,/)).toHaveFocus();
    fireEvent.keyDown(row(/work subject 2,/), { key: "ArrowUp" });
    expect(first).toHaveFocus();
  });

  it("keeps the refresh signal quiet when a revisit reads identical inbox rows at a newer timestamp", async () => {
    const owner = "mail-refresh-owner";
    const cache = CacheService.getInstance();
    cache.clear();
    publishValidatedAuthSessionOwner(owner);
    const stop = subscribeRefreshing(() => {});
    onTestFinished(() => {
      stop();
      cache.clear();
      publishValidatedAuthSessionOwner(null);
    });

    const v1Rows = rowsOf("work", 2);
    mail.page.mockImplementation(async () =>
      trackRead(Promise.resolve({ items: v1Rows, next_cursor: null, total: 2, unread: 1 })),
    );

    const first = render(
      <MailInbox owner={owner} boxes={[work]} onReply={onReply} onCompose={onCompose} onAllowChanges={onAllowChanges} />,
    );
    await screen.findByText("work subject 1");
    first.unmount();

    const cacheKey = `mail_overview_${owner}_inbox_${work.account}:${work.connection}:inbox`;
    const cached = cache.peek<Record<string, unknown>>(cacheKey)?.data;
    expect(cached).toBeDefined();
    expect(cached).toHaveProperty("checkedAt");
    expect(cached).not.toHaveProperty("at");

    // Advance Date.now so the second live sync writes a newer read timestamp with identical rows.
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5_000);
    markVisit();
    const second = render(
      <MailInbox owner={owner} boxes={[work]} onReply={onReply} onCompose={onCompose} onAllowChanges={onAllowChanges} />,
    );
    await waitFor(() => expect(mail.page.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(isRefreshing()).toBe(false);
    second.unmount();

    // A genuinely changed subject on the next visit still lights the refresh signal.
    const v2Rows = [{ ...v1Rows[0]!, subject: "work subject updated" }, v1Rows[1]!];
    mail.page.mockImplementation(async () =>
      trackRead(Promise.resolve({ items: v2Rows, next_cursor: null, total: 2, unread: 1 })),
    );
    nowSpy.mockReturnValue(Date.now() + 10_000);
    markVisit();
    render(
      <MailInbox owner={owner} boxes={[work]} onReply={onReply} onCompose={onCompose} onAllowChanges={onAllowChanges} />,
    );
    await screen.findByText("work subject updated");
    expect(isRefreshing()).toBe(true);
  });
});
