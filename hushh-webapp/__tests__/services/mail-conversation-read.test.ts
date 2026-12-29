import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ApiService } from "@/lib/services/api-service";
import { forgetConversations } from "@/lib/mail/prepared-conversation";
import { MailFollowupsService } from "@/lib/services/mail-followups-service";
import { notifyMailGrantsChanged } from "@/lib/services/private-google-connections";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest: vi.fn(), apiFetch: vi.fn() } }));
vi.mock("@/lib/services/private-agent-specialist-chat", () => ({ ownerContentIsPrivate: async () => true }));

const pod = vi.mocked(ApiService.ownerPodRequest);
const source = `ms1.${"m".repeat(24)}`;
const box = { account: "acct", connection: "conn", address: "me@example.test" };
const email = { subject: "Lease", sender: "Lab", body: "Hello", body_truncated: false, files: [] };
const read = () => MailFollowupsService.conversation(box, source, new AbortController().signal);

beforeEach(() => { pod.mockReset(); forgetConversations(); });
afterEach(() => { vi.useRealTimers(); });

it("falls back to the one email on an agent that cannot read conversations", async () => {
  pod.mockResolvedValueOnce(Response.json({ detail: "Not Found" }, { status: 404 })).mockResolvedValueOnce(Response.json(email));
  await expect(read()).resolves.toMatchObject({ truncated: true, items: [{ source, body: "Hello" }] });
  expect(pod.mock.calls.map(([path]) => path)).toEqual(["gmail/followups/thread", "gmail/followups/open"]);
});

it("never passes a failed read off as a conversation of one", async () => {
  pod.mockImplementation(async () => Response.json({ detail: { code: "MAIL_SOURCE_CHANGED" } }, { status: 409 }));
  await expect(read()).rejects.toThrow("Couldn’t load this email. Try again.");
  expect(pod.mock.calls.every(([path]) => path === "gmail/followups/thread")).toBe(true);
});

const sid = (name: string) => `ms1.${name.padEnd(24, "x")}`;
const page = (at: string) => ({ truncated: false, earlier: [], items: [{ ...email, source: at, to: null, received_at: null }] });
const answer = async (_path: string, init?: RequestInit) => Response.json(page(JSON.parse(String(init!.body)).source));
const threads = () => pod.mock.calls.filter(([path]) => path === "gmail/followups/thread").length;
const later = () => new Promise((resolve) => setTimeout(resolve, 5));

it("reads a conversation once when the owner reaches for it and then opens it, again and again", async () => {
  pod.mockImplementation(answer);
  MailFollowupsService.conversationAhead(box, source);
  await expect(read()).resolves.toMatchObject({ items: [{ source }] });
  await read();
  expect(threads()).toBe(1);
  // Another grant or mailbox never gets it.
  await MailFollowupsService.conversation({ ...box, connection: "other" }, source, new AbortController().signal);
  expect(threads()).toBe(2);
});

it("reads ahead for at most two at once, and says nothing when that fails", async () => {
  pod.mockImplementation(() => new Promise(() => undefined));
  for (const name of ["a", "a", "b", "c"]) MailFollowupsService.conversationAhead(box, sid(name));
  await later();
  expect(threads()).toBe(2);
});

it("reads the emails on screen one after another, and not after a lock", async () => {
  const finish: (() => void)[] = [];
  pod.mockImplementation((_path, init) => new Promise((resolve) => { finish.push(() => resolve(Response.json(page(JSON.parse(String(init!.body)).source)))); }));
  for (const name of ["a", "b", "c"]) MailFollowupsService.conversationAhead(box, sid(name), true);
  await later();
  expect(threads()).toBe(1);
  // The one the owner reaches for does not wait for its turn.
  MailFollowupsService.conversationAhead(box, sid("c"));
  await later();
  expect(threads()).toBe(2);
  finish[0]!();
  await later();
  expect(threads()).toBe(3);
  advanceVaultSessionEpoch();
  finish[2]!();
  await later();
  expect(threads()).toBe(3);
});

it.each([
  ["a lock or another account", () => advanceVaultSessionEpoch()],
  ["a changed connection", () => notifyMailGrantsChanged()],
  ["changed mail", () => forgetConversations()],
])("forgets what it read after %s", async (_why, change) => {
  pod.mockImplementation(answer);
  await read();
  change();
  await read();
  expect(threads()).toBe(2);
});

it("forgets what it read after a while", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  pod.mockImplementation(answer);
  await read();
  vi.setSystemTime(Date.now() + 601_000);
  await read();
  expect(threads()).toBe(2);
});

it("shows a held conversation at once, and then the reply that came since", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  pod.mockImplementation(answer);
  const newer = vi.fn();
  const open = () => MailFollowupsService.conversation(box, source, new AbortController().signal, undefined, newer);
  await open();
  await later();
  expect(threads()).toBe(1);
  // A while later: read again, and nothing said when it is the same.
  vi.setSystemTime(Date.now() + 6_000);
  await open();
  await later();
  expect(threads()).toBe(2);
  expect(newer).not.toHaveBeenCalled();

  vi.setSystemTime(Date.now() + 6_000);
  const grown = { ...page(source), items: [...page(source).items, ...page(sid("reply")).items] };
  pod.mockImplementation(async () => Response.json(grown));
  await expect(open()).resolves.toMatchObject({ items: [{ source }] });
  await vi.waitFor(() => expect(newer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ items: [expect.objectContaining({ source }), expect.objectContaining({ source: sid("reply") })] })));
});

it("never keeps a read that was under way when the vault locked", async () => {
  let finish!: (response: Response) => void;
  pod.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; })).mockImplementation(answer);
  MailFollowupsService.conversationAhead(box, source);
  await vi.waitFor(() => expect(finish).toBeDefined());
  advanceVaultSessionEpoch();
  finish(Response.json(page(source)));
  await later();
  await read();
  expect(threads()).toBe(2);
});

it("tries once more quietly, but not when access changed", async () => {
  pod.mockRejectedValueOnce(new Error("offline")).mockImplementation(answer);
  await expect(read()).resolves.toMatchObject({ items: [{ source }] });
  expect(threads()).toBe(2);
  forgetConversations();
  pod.mockReset();
  pod.mockImplementation(async () => Response.json({ detail: { code: "MAIL_CONNECTION_CHANGED" } }, { status: 409 }));
  await expect(read()).rejects.toThrow("Mailbox access changed");
  expect(threads()).toBe(1);
});

it("gives the opened email's own words first when the conversation is not here yet", async () => {
  let finish!: (response: Response) => void;
  pod.mockImplementation(async (path) => path === "gmail/followups/open" ? Response.json(email) : new Promise((resolve) => { finish = resolve; }));
  const first = vi.fn();
  const whole = MailFollowupsService.conversation(box, source, new AbortController().signal, first);
  await vi.waitFor(() => expect(first).toHaveBeenCalledWith(expect.objectContaining({ body: "Hello" })));
  finish(Response.json(page(source)));
  await whole;
  // Already here: nothing more to read.
  await MailFollowupsService.conversation(box, source, new AbortController().signal, first);
  expect(first).toHaveBeenCalledOnce();
  expect(pod).toHaveBeenCalledTimes(2);
});

it("leaves the shared read to others when one reader closes", async () => {
  pod.mockImplementation(answer);
  const controller = new AbortController();
  const closed = MailFollowupsService.conversation(box, source, controller.signal);
  controller.abort();
  await expect(closed).rejects.toThrow();
  await expect(read()).resolves.toMatchObject({ items: [{ source }] });
  expect(threads()).toBe(1);
});

it("says an older agent needs an update when it cannot summarize, and never shows it as a summary", async () => {
  const ask = () => MailFollowupsService.summary(box, source, new AbortController().signal);
  pod.mockResolvedValueOnce(Response.json({ detail: { code: "INVALID_MAIL_REQUEST" } }, { status: 422 })).mockResolvedValueOnce(Response.json(email));
  await expect(ask()).rejects.toThrow("Check for an update.");
  await expect(ask()).rejects.toThrow("Check for an update.");
  pod.mockResolvedValueOnce(Response.json({ ...email, body: "", summary: "Sign it." }));
  await expect(ask()).resolves.toEqual({ text: "Sign it.", partial: false });
});

it("asks for a file by its place only when the agent gave one, so an older agent still answers", async () => {
  pod.mockImplementation(async () => Response.json({ content: "aGk=" }));
  const get = (index?: number) => MailFollowupsService.document(box, source, "Plan.pdf", new AbortController().signal, index);
  await get();
  await get(2);
  expect(pod.mock.calls.map(([, init]) => JSON.parse(String(init!.body)).index)).toEqual([undefined, 2]);
});
