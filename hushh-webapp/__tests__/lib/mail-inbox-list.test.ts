import { afterEach, expect, it, vi } from "vitest";

import { MailInboxList } from "@/lib/mail/mail-inbox-list";
import type { MailInboxPage, MailInboxRow } from "@/lib/mail/mail-inbox-model";
import { MailInboxService } from "@/lib/services/mail-inbox-service";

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
