import { afterEach, expect, it, vi } from "vitest";

import { MailInboxList } from "@/lib/mail/mail-inbox-list";
import type { MailInboxPage, MailInboxRow } from "@/lib/mail/mail-inbox-model";
import { MailInboxService, MailPageExpiredError } from "@/lib/services/mail-inbox-service";

const work = { account: "work", connection: "grant-work", address: "work@example.test" };
const home = { account: "home", connection: "grant-home", address: "home@example.test" };
/** Made-up mail, newest first. `odd` puts one mailbox between the other's rows. */
const rows = (name: string, count: number, odd = 0): MailInboxRow[] => Array.from({ length: count }, (_, index) => ({
  source: `ms1.${name}-${String(index).padStart(20, "0")}`, thread_ref: `${name}-${index}`, subject: `${name} ${index}`, sender: "Ada", preview: "",
  received_at: new Date(Date.parse("2026-12-20T12:00:00Z") - (index * 2 + odd) * 60_000).toISOString(),
  unread: false, starred: false, has_attachment: false, message_count: 1,
}));
const boxes: Record<string, MailInboxRow[]> = { work: rows("work", 120), home: rows("home", 60, 1) };
const names = (list: MailInboxList, page = 0) => list.snapshot().pages[page]?.map((item) => item.subject) ?? [];

/** A mailbox whose first answer comes at once and whose later ones wait to be let through. */
function serve() {
  const held: (() => void)[] = [];
  const page = vi.spyOn(MailInboxService, "page").mockImplementation(async (box, { cursor, limit = 50 }) => {
    if (cursor) await new Promise<void>((resolve) => { held.push(resolve); });
    const all = boxes[box.account]!;
    const from = Number(cursor ?? 0);
    return { items: all.slice(from, from + limit), next_cursor: from + limit < all.length ? String(from + limit) : null, total: all.length } satisfies MailInboxPage;
  });
  return { page, release: () => held.splice(0).forEach((go) => go()), held };
}
afterEach(() => { vi.restoreAllMocks(); });

it("shows the first screenful at once and puts the rest of the page under it", async () => {
  const { page, release, held } = serve();
  const list = new MailInboxList([work], { folder: "inbox" });
  const done = list.load();
  await vi.waitFor(() => expect(list.snapshot().status).toBe("ready"));
  const first = names(list);
  expect(first).toHaveLength(12);
  expect(list.snapshot()).toMatchObject({ filling: true, total: 120 });
  // Neither turning the page nor looking for new mail may read past or over a page still arriving.
  await Promise.all([list.next(), list.check()]);
  expect(page).toHaveBeenCalledTimes(2);
  await vi.waitFor(() => expect(held).toHaveLength(1));
  release();
  await done;
  expect(names(list)).toEqual(boxes.work!.slice(0, 50).map((row) => row.subject));
  expect(names(list).slice(0, 12)).toEqual(first);
  expect(list.snapshot()).toMatchObject({ filling: false, page: 0, hasNext: true });
  await vi.waitFor(() => expect(held).toHaveLength(1));
  release();
  await vi.waitFor(() => expect(names(list, 1)).toEqual(boxes.work!.slice(50, 100).map((row) => row.subject)));
});

it("merges two mailboxes in the right order in both parts", async () => {
  const { release } = serve();
  const list = new MailInboxList([work, home], { folder: "inbox" });
  const timer = setInterval(release, 1);
  await list.load();
  clearInterval(timer);
  const merged = [...boxes.work!, ...boxes.home!].sort((a, b) => b.received_at!.localeCompare(a.received_at!));
  expect(names(list)).toEqual(merged.slice(0, 50).map((row) => row.subject));
});

it("keeps what it showed when the rest does not come, and Next goes on from there", async () => {
  const { page } = serve();
  const answer = page.getMockImplementation()!;
  page.mockImplementation(async (box, input, signal) => {
    if (input.cursor && page.mock.calls.length === 2) throw new Error("offline");
    return answer(box, { ...input, cursor: input.cursor ? input.cursor : null }, signal);
  });
  const list = new MailInboxList([work], { folder: "inbox" });
  await list.load();
  expect(names(list)).toHaveLength(12);
  expect(list.snapshot()).toMatchObject({ status: "ready", filling: false, hasNext: true, unread: [] });
});

it("finds nothing new when nothing changed", async () => {
  const { release } = serve();
  const timer = setInterval(release, 1);
  const list = new MailInboxList([work], { folder: "inbox" });
  await list.load();
  await list.check();
  clearInterval(timer);
  expect(list.snapshot().waiting).toBe(0);
});

it("goes on from what was read in another mix, and starts only the mailbox that joined", async () => {
  const { page, release } = serve();
  const timer = setInterval(release, 1);
  const one = new MailInboxList([work], { folder: "inbox" });
  await one.load();
  page.mockClear();
  const both = new MailInboxList([work, home], { folder: "inbox" }, undefined, one.read());
  // On screen before anything is read.
  expect(names(both)).toEqual(names(one));
  await both.load();
  // Reading ahead may go on from where it was, never from the start.
  expect(page.mock.calls.filter(([box, { cursor }]) => box === work && !cursor)).toEqual([]);
  const merged = [...boxes.work!, ...boxes.home!].sort((a, b) => b.received_at!.localeCompare(a.received_at!)).map((row) => row.subject);
  expect(names(both)).toEqual(merged.slice(0, 50));
  await both.next();
  expect(names(both, 1)).toEqual(merged.slice(50, 100));
  // Back to one of them, with whole pages and no repeats.
  const alone = new MailInboxList([home], { folder: "inbox" }, undefined, both.read());
  await alone.load();
  await alone.next();
  clearInterval(timer);
  expect([...names(alone), ...names(alone, 1)]).toEqual(boxes.home!.map((row) => row.subject));
});

it("does not ask an empty mailbox again when another joins", async () => {
  const { page } = serve();
  page.mockImplementation(async (box) => ({ items: box === work ? [] : boxes.home!.slice(0, 3), next_cursor: null, total: 3 }));
  const one = new MailInboxList([work], { folder: "inbox" });
  await one.load();
  page.mockClear();
  const both = new MailInboxList([work, home], { folder: "inbox" }, undefined, one.read());
  await both.load();
  expect(page.mock.calls.map(([box]) => box)).toEqual([home]);
  expect(names(both)).toHaveLength(3);
});

it("reads it all again when the place it went on from has lapsed", async () => {
  const { page } = serve();
  page.mockImplementation(async (box, { cursor }) => {
    if (cursor) throw new MailPageExpiredError("old");
    return { items: boxes[box.account]!.slice(0, 5), next_cursor: box === work ? "5" : null, total: 5 };
  });
  const one = new MailInboxList([work], { folder: "inbox" });
  await one.load();
  const both = new MailInboxList([work, home], { folder: "inbox" }, undefined, one.read());
  await both.load();
  expect(page.mock.calls.filter(([box, { cursor }]) => box === work && !cursor)).toHaveLength(2);
});

it("never passes old rows off as newly read after a check, so an archived one stays away", async () => {
  const { release } = serve();
  const timer = setInterval(release, 1);
  const list = new MailInboxList([work], { folder: "inbox" });
  await list.load();
  const { at } = list.read()[0]!;
  vi.spyOn(Date, "now").mockReturnValue(at + 200_000);
  await list.check();
  clearInterval(timer);
  expect(list.snapshot().checkedAt).toBe(at + 200_000);
  expect(list.read()[0]!.at).toBe(at);
});
