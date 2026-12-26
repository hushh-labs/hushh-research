/** What goes to the owner's agent when a draft is opened, saved or sent, and what a lost answer means. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { replyReviewHash } from "@/lib/mail/mail-attachments";
import { deleteMailDraft, findSavedDraft, openSavedDraft, saveMailDraft, SaveUnconfirmed, type SavedDraft } from "@/lib/mail/mail-saved-drafts";
import { MailFollowupsService } from "@/lib/services/mail-followups-service";

const ask = vi.hoisted(() => vi.fn());
vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest: ask } }));

const box = { account: "account", connection: "grant", address: "work@example.test" };
const file = { id: `att_${"f".repeat(24)}`, name: "plan.pdf", mime: "application/pdf", size: 4, sha256: "d".repeat(64) };
const kept: SavedDraft = {
  draft: `ms1.${"d".repeat(24)}`, source: `ms1.${"e".repeat(24)}`, to: "ada@example.test", cc: "", bcc: "", subject: "Venue",
  body: "Which hall?", attachments: [file], formatted: false, read_only: null, reply: false, answers: null,
};
const draft = { to: "ada@example.test", subject: "Venue", body: "The small one.", attachments: [file] };
const id = `gmod_${"p".repeat(32)}`;
const content = "c".repeat(64);
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const refused = (code: string, status = 409) => json({ detail: { code } }, status);
const prepared = { status: "confirmation_required", action: "save_draft", proposal_id: id, review_hash: "a".repeat(64), content, preview: { body: draft.body } };
const sent = (call = 0) => JSON.parse(ask.mock.calls[call]![1].body);
const save = (more = {}) => saveMailDraft(box, { owner: "owner", draft, saved: kept, tried: [content], allowed: () => true, ...more }, new AbortController().signal);
beforeEach(() => { ask.mockReset(); });
afterEach(() => { vi.useRealTimers(); });

describe("saving", () => {
  it("names the draft it was opened from and the files it reviewed", async () => {
    ask.mockResolvedValueOnce(json(prepared)).mockResolvedValueOnce(json({ result: { status: "saved" } }));
    await save();
    expect(sent()).toMatchObject({
      action: "save_draft", saved: { draft: kept.draft, source: kept.source, tried: [content] },
      draft: { attachments: [{ id: file.id, sha256: file.sha256, size: 4 }] },
    });
    expect(sent()).not.toHaveProperty("reply");
    expect(ask.mock.calls[1]![0]).toBe(`actions/${id}/confirm`);
  });

  it("tells the agent when the reply goes to the person who is waiting", async () => {
    ask.mockResolvedValueOnce(json(prepared)).mockResolvedValueOnce(json({ result: { status: "saved" } }));
    await save({ saved: null, answering: "ms1.answered", draft: { ...draft, handOver: true } });
    expect(sent()).toMatchObject({ reply: { source: "ms1.answered", hand_over: true } });
  });

  it("does not call a lost answer saved, or not saved", async () => {
    ask.mockResolvedValueOnce(json(prepared)).mockRejectedValueOnce(new Error("offline"));
    await expect(save()).rejects.toMatchObject({ content });
    ask.mockResolvedValueOnce(json(prepared)).mockResolvedValueOnce(refused("GMAIL_MAILBOX_OUTCOME_UNKNOWN"));
    await expect(save()).rejects.toBeInstanceOf(SaveUnconfirmed);
  });

  it("says when the draft changed in Gmail, and saves nothing once Mail is locked", async () => {
    ask.mockResolvedValueOnce(refused("GMAIL_DRAFT_CHANGED"));
    await expect(save()).rejects.toThrow("This draft changed in Gmail after you opened it. Nothing was saved.");
    ask.mockResolvedValueOnce(json(prepared));
    await expect(save({ allowed: () => false })).rejects.toThrow("could not be saved");
    expect(ask).toHaveBeenCalledTimes(2);
  });
});

describe("finding what was just saved", () => {
  const find = (over: { answering?: string; saved?: SavedDraft } = {}) => findSavedDraft(box, draft, { saved: null, ...over }, new AbortController().signal);
  const mine = { ...kept, body: `${draft.body}\n` };
  const row = (source: string) => ({ source, thread_ref: source, subject: "Venue", sender: "", preview: "", received_at: null, unread: false, starred: false, has_attachment: true, message_count: 1 });

  it("reads the newest drafts until one holds these words, and lets the files of others go", async () => {
    const other = { ...kept, body: "Another email." };
    ask.mockImplementation(async (path: string, { body }: { body: string }) => {
      if (path.endsWith("inbox")) return json({ items: [row("other-draft-source"), row("mine-draft-source")], next_cursor: null, total: null });
      return path.endsWith("discard") ? json({}) : json(JSON.parse(body).source === "mine-draft-source" ? mine : other);
    });
    await expect(find()).resolves.toEqual(mine);
    expect(ask.mock.calls.filter(([path]) => path === "actions/gmail/attachments/discard")).toHaveLength(1);
  });

  it("finds a reply's draft by the email it answers, and a known draft by its own name", async () => {
    ask.mockImplementation(async () => json(mine));
    await expect(find({ answering: "ms1.answered" })).resolves.toEqual(mine);
    expect(sent()).toMatchObject({ source: "ms1.answered" });
    await find({ saved: kept });
    expect(sent(1)).toMatchObject({ source: kept.source, draft: kept.draft });
  });

  it("does not take a draft with other words for it", async () => {
    vi.useFakeTimers();
    ask.mockImplementation(async (path: string) => json(path.endsWith("inbox") ? { items: [], next_cursor: null, total: null } : { ...kept, body: "Another email." }));
    const found = find({ answering: "ms1.answered" });
    await vi.runAllTimersAsync();
    await expect(found).resolves.toBeNull();
  });
});

describe("opening", () => {
  const open = () => openSavedDraft(box, kept.source, new AbortController().signal);
  it("tells a draft that is gone from an agent that cannot open one", async () => {
    ask.mockResolvedValueOnce(json(kept));
    await expect(open()).resolves.toEqual(kept);
    ask.mockResolvedValueOnce(refused("GMAIL_DRAFT_GONE"));
    await expect(open()).rejects.toMatchObject({ code: "GMAIL_DRAFT_GONE", message: "This draft was changed, sent or deleted in Gmail. Open it again from Drafts." });
    ask.mockResolvedValueOnce(json({ detail: "Not Found" }, 404));
    await expect(open()).rejects.toThrow("Your private agent cannot open drafts yet.");
  });
});

describe("deleting", () => {
  const remove = (more = {}) => deleteMailDraft(box, { owner: "owner", saved: kept, tried: [content], allowed: () => true, ...more }, new AbortController().signal);
  const ready = { status: "confirmation_required", action: "delete_draft", proposal_id: id };

  it("asks for that one draft, as it was opened, and never for a message", async () => {
    ask.mockResolvedValueOnce(json(ready)).mockResolvedValueOnce(json({ result: { status: "executed" } }));
    await remove();
    expect(sent()).toEqual({
      action: "delete_draft", draft: {}, mailbox: { owner: "owner", ...box }, saved: { draft: kept.draft, source: kept.source, tried: [content] },
    });
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("deletes nothing when it was refused, when the agent is older, or once Mail is locked", async () => {
    ask.mockResolvedValueOnce(refused("GMAIL_DRAFT_CHANGED"));
    await expect(remove()).rejects.toMatchObject({ code: "GMAIL_DRAFT_CHANGED" });
    ask.mockResolvedValueOnce(refused("GMAIL_DELIVERY_INVALID", 422));
    await expect(remove()).rejects.toThrow("Your private agent cannot delete drafts yet. Nothing was deleted.");
    ask.mockResolvedValueOnce(json(ready));
    await expect(remove({ allowed: () => false })).rejects.toThrow("Nothing was deleted.");
    expect(ask).toHaveBeenCalledTimes(3);
    ask.mockResolvedValueOnce(json(ready)).mockResolvedValueOnce(refused("GMAIL_DRAFT_NOT_DELETED"));
    await expect(remove()).rejects.toThrow("This draft was not deleted. It is still in Gmail Drafts.");
  });

  it("looks for the draft when the answer was lost, and says what it found", async () => {
    vi.useFakeTimers();
    const lost = async (...looks: Response[]) => {
      ask.mockReset();
      ask.mockResolvedValueOnce(json(ready)).mockRejectedValueOnce(new Error("offline"));
      ask.mockImplementation(async (path: string) => (path === "actions/gmail/draft" ? (looks.length > 1 ? looks.shift()! : looks[0]!.clone()) : json({})));
      const done = remove().then(() => "deleted", (cause: Error) => cause.message);
      await vi.runAllTimersAsync();
      return done;
    };
    expect(await lost(json(kept), refused("GMAIL_DRAFT_GONE"))).toBe("deleted");
    expect(sent(2)).toMatchObject({ draft: kept.draft });
    // Looking holds the draft's files in the agent again, so they are let go.
    expect(ask.mock.calls.some(([path]) => path === "actions/gmail/attachments/discard")).toBe(true);
    expect(await lost(json(kept))).toBe("This draft was not deleted. It is still in Gmail Drafts.");
    expect(await lost(json({}, 503))).toBe("We could not confirm this draft was deleted. Check Gmail Drafts.");
    // Asked once: looking again is not asking again.
    expect(ask.mock.calls.filter(([path]) => String(path).endsWith("/confirm"))).toHaveLength(1);
  });
});

describe("sending", () => {
  const send = async (more: object) => {
    const words = { ...draft, delegate: true, ...more };
    const review_hash = await replyReviewHash("owner", box, "ignored", words);
    ask.mockResolvedValueOnce(json({
      ...prepared, action: "send_email", review_hash, mailbox: { owner: "owner", ...box },
      preview: { to: [draft.to], cc: [], bcc: [], subject: draft.subject, body: draft.body, html_body: "", attachments: [file] },
    })).mockResolvedValueOnce(json({ proposalId: id, kind: "gmail_mailbox", result: { status: "sent", action: "send_email", message_id: "m1" } }));
    await MailFollowupsService.sendReply(box, { owner: "owner", source: "ignored", draft: words, onRestaged: () => undefined }, new AbortController().signal);
    return review_hash;
  };
  it("sends a new email with its files", async () => {
    await send({});
    expect(sent().draft.attachments).toEqual([{ id: file.id, sha256: file.sha256, size: 4 }]);
    expect(sent()).not.toHaveProperty("saved");
  });
  it("sends the draft itself, bound to the draft as it was opened", async () => {
    const saved = { draft: kept.draft, source: kept.source, tried: [] };
    const bound = await send({ saved });
    expect(sent().saved).toEqual(saved);
    expect(bound).not.toBe(await replyReviewHash("owner", box, "ignored", { ...draft, delegate: true }));
  });
});
