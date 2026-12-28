/**
 * Sending a reply now. The pod prepares the exact message, the browser checks it is what the owner
 * reviewed, and only then is it confirmed. Nothing is reported sent unless Gmail confirmed it, a
 * refusal and an unknown outcome are told apart, and the sent email is only ever named by a sealed id.
 */

import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiService } from "@/lib/services/api-service";
import { chosenFiles } from "@/lib/mail/mail-attachments";
import { EmailDeliveryService } from "@/lib/services/email-delivery-service";
import { MailFollowupsService, SendRefused, SendUnconfirmed } from "@/lib/services/mail-followups-service";

vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest: vi.fn(), apiFetch: vi.fn() } }));
vi.mock("@/lib/services/private-agent-specialist-chat", () => ({ ownerContentIsPrivate: async () => true }));

const pod = vi.mocked(ApiService.ownerPodRequest);
const sid = (name: string) => `ms1.${name.padEnd(24, "x")}`;
const box = { account: "a".repeat(32), connection: "11111111-1111-4111-8111-111111111111", address: "me@example.test" };
const draft = { to: "sharu@example.test", subject: "Re: WFH", body: "Hi Sharu,\n\nNoted.\n\nBest regards,\nJhumma" };
const PROPOSAL = "gmod_synthetic_proposal_001";
const mailbox = { ...box, owner: "owner" };
const hash = (over: Record<string, unknown> = {}, source = sid("m"), all = false, handOver = false) => {
  const p = { to: [draft.to], cc: [], bcc: [], subject: draft.subject, body: draft.body, attachments: [] as Array<{ name:string;mime:string;size:number;sha256:string }>, ...over };
  return createHash("sha256").update(JSON.stringify([
    mailbox.owner, box.account, box.connection, box.address, source, all, handOver,
    p.to, p.cc, p.bcc, p.subject, p.body, "", p.attachments.map(f => [f.name, f.mime, f.size, f.sha256]),
  ])).digest("hex");
};
const prepared = (over: Record<string, unknown> = {}, all = false, handOver = false) =>
  Response.json({
    status: "confirmation_required", proposal_id: PROPOSAL, action: "send_email",
    mailbox, review_hash: hash(over, sid("m"), all, handOver),
    preview: { to: [draft.to], cc: [], bcc: [], subject: draft.subject, body: draft.body, ...over },
  });
const send = (extra = {}) => MailFollowupsService.sendReply(box, { owner: "owner", source: sid("m"), draft: { ...draft, ...extra } }, new AbortController().signal);

beforeEach(() => { pod.mockReset(); });

describe("sending a reply later", () => {
  const later = (extra = {}) => MailFollowupsService.scheduleReply(box, {
    owner: "owner", source: sid("m"), draft: { ...draft, ...extra }, sendAt: new Date("2099-01-05T09:30:00Z"),
  }, new AbortController().signal);

  it("schedules exactly the reviewed reply, and never confirms it now", async () => {
    pod.mockResolvedValueOnce(prepared());
    const schedule = vi.spyOn(EmailDeliveryService, "schedulePrepared").mockImplementation(async ({ prepare, sendAt, recipient, subject }) => {
      expect(await prepare()).toEqual({ proposalId: PROPOSAL, reviewHash: hash() });
      return { actionId: "schedule-1", state: "scheduled", sendAt, recipientDisplay: recipient, subject };
    });
    await expect(later()).resolves.toMatchObject({ sendAt: "2099-01-05T09:30:00.000Z", recipientDisplay: draft.to });
    expect(pod.mock.calls.map(([path]) => path)).toEqual(["actions/gmail/proposals"]);
    schedule.mockRestore();
  });

  const attached = { id: `att_${"a".repeat(24)}`, name: "Terms.pdf", mime: "application/pdf", size: 5, sha256: "" };
  const chosen = () => {
    const original = new File(["terms"], attached.name, { type: attached.mime });
    // jsdom's File cannot read itself.
    Object.defineProperty(original, "arrayBuffer", { value: async () => new TextEncoder().encode("terms").buffer });
    return original;
  };

  it("schedules a reply with its files, and says so first, so an agent that cannot keep them prepares nothing", async () => {
    const file = { ...attached, sha256: createHash("sha256").update("terms").digest("hex") };
    pod.mockResolvedValueOnce(prepared({ attachments: [file] }));
    const schedule = vi.spyOn(EmailDeliveryService, "schedulePrepared").mockImplementation(async ({ prepare, files, sendAt, recipient, subject }) => {
      expect(files).toBe(true);
      expect(await prepare()).toEqual({ proposalId: PROPOSAL, reviewHash: hash({ attachments: [file] }) });
      return { actionId: "schedule-1", state: "scheduled", sendAt, recipientDisplay: recipient, subject };
    });
    await later({ attachments: [file] });
    expect(JSON.parse(String(pod.mock.calls[0]![1]!.body)).draft.attachments).toEqual([{ id: file.id, sha256: file.sha256, size: 5 }]);
    schedule.mockRestore();
  });

  it("puts files a restarted agent lost back before it schedules, then lets the copies go", async () => {
    const file = { ...attached, sha256: createHash("sha256").update("terms").digest("hex") };
    const fresh = { ...file, id: `att_${"b".repeat(24)}` };
    chosenFiles.keep(file.id, chosen());
    pod.mockResolvedValueOnce(Response.json({ detail: { code: "GMAIL_ATTACHMENT_EXPIRED" } }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ attachment: fresh }))
      .mockResolvedValueOnce(prepared({ attachments: [fresh] }))
      .mockResolvedValue(Response.json({ discarded: 1 }));
    const schedule = vi.spyOn(EmailDeliveryService, "schedulePrepared").mockImplementation(async ({ prepare, sendAt, recipient, subject }) => {
      await prepare();
      return { actionId: "schedule-1", state: "scheduled", sendAt, recipientDisplay: recipient, subject };
    });
    await later({ attachments: [file] });
    expect(pod.mock.calls.map(([path]) => path)).toEqual([
      "actions/gmail/proposals", "actions/gmail/attachments", "actions/gmail/proposals", "actions/gmail/attachments/discard",
    ]);
    expect(JSON.parse(String(pod.mock.calls[3]![1]!.body)).ids).toEqual([fresh.id]);
    chosenFiles.forget([file.id]);
    schedule.mockRestore();
  });
});

describe("sending a reply now", () => {
  it("prepares the reviewed words, confirms, and returns the sent email's sealed pointer", async () => {
    pod.mockResolvedValueOnce(prepared()).mockResolvedValueOnce(Response.json({ proposalId: PROPOSAL, kind: "gmail_mailbox", result: { status: "sent", message_id: "provider123", action: "send_email", source: sid("sent") } }));
    await expect(send()).resolves.toEqual({ proposalId: PROPOSAL, source: sid("sent") });
    const [path, init] = pod.mock.calls[0]!;
    expect(path).toBe("actions/gmail/proposals");
    const body = JSON.parse(String(init!.body));
    // Only the words go; the recipient and subject are the email's own, derived by the pod.
    expect(body).toEqual({ action: "send_email", mailbox, draft: { body: draft.body }, reply: { account: box.account, connection: box.connection, source: sid("m") } });
    expect(pod.mock.calls[1]![0]).toBe(`actions/${PROPOSAL}/confirm`);
  });

  it("only reconciles a prior unknown dispatch returned after session storage loss", async () => {
    pod.mockResolvedValueOnce(Response.json({ ...await prepared().json(), status: "outcome_unknown" }));
    const onPrepared = vi.fn();
    await expect(MailFollowupsService.sendReply(box, {
      owner: "owner", source: sid("m"), draft, onPrepared,
    }, new AbortController().signal)).rejects.toBeInstanceOf(SendUnconfirmed);
    expect(onPrepared).toHaveBeenCalledWith(PROPOSAL);
    expect(pod).toHaveBeenCalledTimes(1);
  });

  it("carries Reply all, Cc and Bcc exactly as chosen, and only when chosen", async () => {
    pod.mockResolvedValueOnce(prepared({ cc: ["ankit@example.test"], bcc: ["audit@example.test"] }, true))
      .mockResolvedValueOnce(Response.json({ proposalId: PROPOSAL, kind: "gmail_mailbox", result: { status: "sent", message_id: "provider123", action: "send_email" } }));
    await expect(send({ cc: ["ankit@example.test"], bcc: ["audit@example.test"], replyAll: true })).resolves.toMatchObject({ source: null });
    const body = JSON.parse(String(pod.mock.calls[0]![1]!.body));
    expect(body.draft).toEqual({ body: draft.body, cc: ["ankit@example.test"], bcc: ["audit@example.test"] });
    expect(body.reply.reply_all).toBe(true);
  });

  it("sends a hand-over reply as one, so the pod writes to the person who is waiting", async () => {
    pod.mockResolvedValueOnce(prepared({ to: ["frieda@example.test"] }, false, true))
      .mockResolvedValueOnce(Response.json({ proposalId: PROPOSAL, kind: "gmail_mailbox", result: { status: "sent", message_id: "provider123", action: "send_email" } }));
    await expect(send({ to: "frieda@example.test", handOver: true })).resolves.toMatchObject({ source: null });
    const body = JSON.parse(String(pod.mock.calls[0]![1]!.body));
    expect(body.reply.hand_over).toBe(true);
    expect(body.reply.reply_all).toBeUndefined();
  });

  it("sends a message for the person who must act as a new email to the reviewed address, bound to no reply", async () => {
    const raj = { to: "raj@example.test", subject: "Missed call", body: "Hi Raj,\n\nCould you share times with Frieda?" };
    pod.mockResolvedValueOnce(Response.json({
      status: "confirmation_required", proposal_id: PROPOSAL, action: "send_email",
      mailbox, review_hash: hash({ ...raj, to: [raj.to] }, ""),
      preview: { to: [raj.to], cc: [], bcc: [], subject: raj.subject, body: raj.body },
    })).mockResolvedValueOnce(Response.json({ proposalId: PROPOSAL, kind: "gmail_mailbox", result: { status: "sent", message_id: "provider123", action: "send_email" } }));
    await expect(MailFollowupsService.sendReply(box, { owner: "owner", source: sid("m"), draft: { ...raj, delegate: true } }, new AbortController().signal))
      .resolves.toMatchObject({ source: null });
    const body = JSON.parse(String(pod.mock.calls[0]![1]!.body));
    expect(body).toEqual({ action: "send_email", mailbox, draft: { to: raj.to, cc: "", bcc: "", subject: raj.subject, body: raj.body, html_body: "" } });
    expect(body).not.toHaveProperty("reply");
  });

  it("sends a new email to everyone the owner put on it, and nothing when one of them is missing from the review", async () => {
    const mail = { to: "ada@example.test, Max@example.test", cc: ["lee@example.test"], subject: "Venue", body: "Shall we meet?", delegate: true };
    const review = (to: string[]) => Response.json({
      status: "confirmation_required", proposal_id: PROPOSAL, action: "send_email", mailbox,
      review_hash: hash({ to: ["ada@example.test", "max@example.test"], cc: mail.cc, subject: mail.subject, body: mail.body }, ""),
      preview: { to, cc: mail.cc, bcc: [], subject: mail.subject, body: mail.body },
    });
    const go = () => MailFollowupsService.sendReply(box, { owner: "owner", source: "new", draft: mail }, new AbortController().signal);
    pod.mockResolvedValueOnce(review(["ada@example.test"]));
    await expect(go()).rejects.toBeInstanceOf(SendRefused);
    expect(pod).toHaveBeenCalledTimes(1);
    pod.mockReset().mockResolvedValueOnce(review(["ada@example.test", "max@example.test"]))
      .mockResolvedValueOnce(Response.json({ proposalId: PROPOSAL, kind: "gmail_mailbox", result: { status: "sent", message_id: "provider123", action: "send_email" } }));
    await expect(go()).resolves.toMatchObject({ proposalId: PROPOSAL });
    expect(JSON.parse(String(pod.mock.calls[0]![1]!.body)).draft).toMatchObject({ to: mail.to, cc: "lee@example.test", subject: "Venue" });
  });

  it("refuses, before asking the pod anything, to send a message for someone else with no address", async () => {
    const message = { to: "", subject: "Missed call", body: "Hi Raj,\n\nCould you share times?", delegate: true };
    await expect(MailFollowupsService.sendReply(box, { owner: "owner", source: sid("m"), draft: message }, new AbortController().signal)).rejects.toThrow(/no address/);
    expect(pod).not.toHaveBeenCalled();
  });

  it("confirms nothing when the prepared message is not what was reviewed", async () => {
    for (const changed of [{ to: ["someone@example.test"] }, { cc: ["extra@example.test"] }, { bcc: ["hidden@example.test"] }, { body: "Other words." }]) {
      pod.mockReset().mockResolvedValueOnce(prepared(changed));
      await expect(send()).rejects.toBeInstanceOf(SendRefused);
      expect(pod).toHaveBeenCalledTimes(1);
    }
    pod.mockReset().mockResolvedValueOnce(prepared({ subject: "Re: Something else" }));
    await expect(send()).rejects.toBeInstanceOf(SendRefused);
    expect(pod).toHaveBeenCalledTimes(1);
  });

  it("says nothing was sent, in words, when preparing is refused", async () => {
    pod.mockResolvedValueOnce(Response.json({ detail: { code: "GMAIL_MODIFY_PERMISSION_REQUIRED" } }, { status: 403 }));
    await expect(send()).rejects.toThrow("Allow One to send from this Gmail account, then try again.");
    pod.mockReset().mockRejectedValueOnce(new Error("network"));
    await expect(send()).rejects.toBeInstanceOf(SendRefused);
  });

  it("tells a refusal from an outcome it cannot know", async () => {
    // Refused before anything went out: safe to try again.
    pod.mockResolvedValueOnce(prepared()).mockResolvedValueOnce(Response.json({ detail: { code: "GMAIL_DELIVERY_REFUSED" } }, { status: 422 }));
    await expect(send()).rejects.toBeInstanceOf(SendRefused);
    // Gmail may have applied it, the server failed, or the answer never arrived: not safe to repeat.
    pod.mockReset().mockResolvedValueOnce(prepared()).mockResolvedValueOnce(Response.json({ detail: { code: "GMAIL_MAILBOX_OUTCOME_UNKNOWN" } }, { status: 502 }));
    await expect(send()).rejects.toBeInstanceOf(SendUnconfirmed);
    pod.mockReset().mockResolvedValueOnce(prepared()).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(send()).rejects.toBeInstanceOf(SendUnconfirmed);
    pod.mockReset().mockResolvedValueOnce(prepared()).mockResolvedValueOnce(Response.json({ proposalId: PROPOSAL, kind: "gmail_mailbox", result: { status: "saved" } }));
    await expect(send()).rejects.toBeInstanceOf(SendUnconfirmed);
  });

  it("says an email is already scheduled instead of asking to try again", async () => {
    pod.mockResolvedValueOnce(prepared()).mockResolvedValueOnce(Response.json({ detail: { code: "EMAIL_ACTION_SCHEDULED" } }, { status: 409 }));
    await expect(send()).rejects.toThrow("This email is already scheduled, so nothing was sent now.");
  });

  it("never accepts a pointer to the sent email that is not a sealed id", async () => {
    pod.mockResolvedValueOnce(prepared()).mockResolvedValueOnce(Response.json({ proposalId: PROPOSAL, kind: "gmail_mailbox", result: { status: "sent", message_id: "provider123", action: "send_email", source: "18c3f0a1b2c3d4e5" } }));
    await expect(send()).resolves.toEqual({ proposalId: PROPOSAL, source: null });
  });
});

describe("settling a send whose answer was lost", () => {
  it("asks the pod to look in the owner's own sent mail and never sends", async () => {
    pod.mockResolvedValueOnce(Response.json({ state: "sent", source: sid("sent") }));
    await expect(MailFollowupsService.reconcileSend(box, { source: sid("m"), body: draft.body, since: 1_800_000_000 }, new AbortController().signal))
      .resolves.toEqual({ state: "sent", source: sid("sent") });
    const [path, init] = pod.mock.calls[0]!;
    expect(path).toBe("gmail/followups/reconcile");
    expect(JSON.parse(String(init!.body))).toEqual({ account: box.account, connection: box.connection, source: sid("m"), body: draft.body, since: 1_800_000_000 });
  });
});

describe("what became of a send whose answer was lost", () => {
  const now = () => Math.floor(Date.now() / 1000);
  const receipt = (state: string) => Response.json({ proposalId: PROPOSAL, kind: "gmail_mailbox", state, review_hash: hash(), source: sid("sent") });
  const settle = (over: Record<string, unknown> = {}) => MailFollowupsService.settleSend(
    box, { reviewHash: hash(), proposalId: PROPOSAL, source: sid("m"), body: draft.body, since: now(), inThread: true, ...over }, new AbortController().signal);
  const answers = (state: string | null, copy: "sent" | "not_found") => pod.mockImplementation(async (path) =>
    path.endsWith("/status") ? (state ? receipt(state) : new Response(null, { status: 503 }))
      : Response.json({ state: copy, ...(copy === "sent" ? { source: sid("sent") } : {}) }));
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
  afterEach(() => { vi.useRealTimers(); });
  const settled = async (over = {}) => { const result = settle(over); await vi.runAllTimersAsync(); return result; };

  // UAT, 20 Dec 2026: Sent was empty a minute after the tap, the app said "not sent", and the pod sent it at 8 minutes.
  it("never calls an empty Sent folder 'not sent' while the pod may still be working", async () => {
    answers("outcome_unknown", "not_found");
    await expect(settled()).resolves.toEqual({ state: "open" });
    expect(pod.mock.calls.filter(([path]) => path.endsWith("/confirm"))).toEqual([]);
  });

  it("waits for a pod that is still sending, then reports the sent email", async () => {
    let reads = 0;
    pod.mockImplementation(async (path) => path.endsWith("/status")
      ? receipt(++reads < 3 ? "outcome_unknown" : "sent") : Response.json({ state: "sent", source: sid("sent") }));
    await expect(settled()).resolves.toEqual({ state: "sent", source: sid("sent") });
    expect(reads).toBe(3);
  });

  it("offers a retry only when the pod says the review ended without sending", async () => {
    answers("expired", "not_found");
    await expect(settled()).resolves.toEqual({ state: "not_sent" });
  });

  it("says a review that never started can be confirmed again", async () => {
    answers("prepared", "not_found");
    await expect(settled()).resolves.toEqual({ state: "waiting" });
  });

  it("keeps both reply and delegated sends unresolved past 12 minutes", async () => {
    answers("outcome_unknown", "not_found");
    for (const inThread of [true, false]) {
      await expect(settled({ since: now() - 13 * 60, inThread })).resolves.toEqual({ state: "open" });
    }
    answers(null, "not_found");
    await expect(settled({ proposalId: undefined })).resolves.toEqual({ state: "open" });
  });

  it("never looks for a message to someone else in the original conversation", async () => {
    answers("outcome_unknown", "sent");
    await expect(settled({ inThread: false })).resolves.toEqual({ state: "open" });
    expect(pod.mock.calls.every(([path]) => path.endsWith("/status"))).toBe(true);
  });

  it("names the review before confirming it, and resumes that same review without preparing another", async () => {
    const onPrepared = vi.fn();
    pod.mockResolvedValueOnce(prepared()).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(MailFollowupsService.sendReply(box, { owner: "owner", source: sid("m"), draft, onPrepared }, new AbortController().signal)).rejects.toBeInstanceOf(SendUnconfirmed);
    expect(onPrepared).toHaveBeenCalledWith(PROPOSAL);
    pod.mockReset().mockResolvedValueOnce(receipt("prepared")).mockResolvedValueOnce(Response.json({ proposalId: PROPOSAL, kind: "gmail_mailbox", result: { status: "sent", message_id: "provider123", action: "send_email" } }));
    await expect(MailFollowupsService.sendReply(box, { owner: "owner", source: sid("m"), draft, resume: PROPOSAL }, new AbortController().signal)).resolves.toEqual({ proposalId: PROPOSAL, source: null });
    expect(pod.mock.calls.map(([path]) => path)).toEqual([`actions/${PROPOSAL}/status`, `actions/${PROPOSAL}/confirm`]);
  });

  it("never confirms an earlier review after Bcc is removed, even when the proposal id is replayed", async () => {
    pod.mockResolvedValueOnce(Response.json({ proposalId: PROPOSAL, kind: "gmail_mailbox", state: "prepared",
      review_hash: hash({ bcc: ["audit@example.test"] }) }));
    await expect(MailFollowupsService.sendReply(box, { owner: "owner", source: sid("m"), draft, resume: PROPOSAL }, new AbortController().signal)).rejects.toBeInstanceOf(SendUnconfirmed);
    expect(pod.mock.calls.map(([path]) => path)).toEqual([`actions/${PROPOSAL}/status`]);
  });

  it("treats a review that is already claimed as unknown, never as not sent", async () => {
    pod.mockResolvedValueOnce(prepared()).mockResolvedValueOnce(Response.json({ detail: { code: "GMAIL_MAILBOX_PROPOSAL_UNAVAILABLE" } }, { status: 409 }));
    await expect(send()).rejects.toBeInstanceOf(SendUnconfirmed);
    pod.mockReset().mockResolvedValueOnce(prepared()).mockResolvedValueOnce(Response.json({ detail: { code: "GMAIL_SEND_EXPIRED" } }, { status: 409 }));
    await expect(send()).rejects.toThrow("it was not sent");
    pod.mockReset().mockResolvedValueOnce(prepared()).mockResolvedValueOnce(Response.json({ detail: { code: "GMAIL_BUSY" } }, { status: 409 }));
    await expect(send()).rejects.toThrow("Gmail is busy. Nothing was sent.");
  });
});

describe("files on a reply", () => {
  const file = (over: Record<string, unknown> = {}) => ({ id: `att_${"A".repeat(24)}`, name: "Plan.pdf", mime: "application/pdf", size: 18, sha256: "a".repeat(64), ...over });
  const confirmed = () => Response.json({ proposalId: PROPOSAL, kind: "gmail_mailbox", result: { status: "sent", message_id: "provider123", action: "send_email", source: sid("sent") } });

  it("holds a chosen file in the owner's own pod and trusts only what the pod names", async () => {
    pod.mockResolvedValueOnce(Response.json({ attachment: file() }));
    const chosen = new File(["%PDF-1.4 synthetic"], "Plan.pdf", { type: "application/pdf" });
    await expect(MailFollowupsService.attach(chosen, new AbortController().signal)).resolves.toEqual(file());
    const [path, init] = pod.mock.calls[0]!;
    expect(path).toBe("actions/gmail/attachments");
    expect(JSON.parse(String(init!.body))).toEqual({ name: "Plan.pdf", mime: "application/pdf", content: btoa("%PDF-1.4 synthetic") });
    pod.mockReset().mockResolvedValueOnce(Response.json({ attachment: { ...file(), sha256: "short" } }));
    await expect(MailFollowupsService.attach(chosen, new AbortController().signal)).rejects.toThrow("could not be attached");
  });

  it("says in words why a file was not kept, and when the private agent is too old for files", async () => {
    const chosen = new File(["x"], "Plan.pdf");
    pod.mockResolvedValueOnce(Response.json({ detail: { code: "GMAIL_ATTACHMENT_TYPE_REFUSED" } }, { status: 422 }));
    await expect(MailFollowupsService.attach(chosen, new AbortController().signal)).rejects.toThrow("does not accept this type of file");
    pod.mockReset().mockResolvedValueOnce(new Response("not found", { status: 404 }));
    await expect(MailFollowupsService.attach(chosen, new AbortController().signal)).rejects.toThrow("not available on your private agent yet");
    pod.mockReset().mockRejectedValueOnce(new Error("network"));
    await expect(MailFollowupsService.attach(chosen, new AbortController().signal)).rejects.toThrow("Try again");
  });

  it("sends the reviewed files by id and digest, and confirms only a prepared email that lists exactly them", async () => {
    pod.mockResolvedValueOnce(prepared({ attachments: [file()] })).mockResolvedValueOnce(confirmed());
    await expect(send({ attachments: [file()] })).resolves.toEqual({ proposalId: PROPOSAL, source: sid("sent") });
    const body = JSON.parse(String(pod.mock.calls[0]![1]!.body));
    expect(body.draft).toEqual({ body: draft.body, attachments: [{ id: file().id, sha256: file().sha256, size: 18 }] });
    expect(JSON.stringify(body)).not.toContain("Plan.pdf");

    for (const changed of [undefined, [], [file({ sha256: "b".repeat(64) })], [file({ size: 19 })], [file({ name: "Other.pdf" })], [file(), file({ id: `att_${"B".repeat(24)}` })]]) {
      pod.mockReset().mockResolvedValueOnce(prepared(changed ? { attachments: changed } : {}));
      await expect(send({ attachments: [file()] })).rejects.toBeInstanceOf(SendRefused);
      expect(pod).toHaveBeenCalledTimes(1);
    }
    // And a prepared email that quietly carries files nobody reviewed is not confirmed either.
    pod.mockReset().mockResolvedValueOnce(prepared({ attachments: [file()] }));
    await expect(send()).rejects.toBeInstanceOf(SendRefused);
    expect(pod).toHaveBeenCalledTimes(1);
  });

  it("is a refusal, with nothing sent, when a file expired or changed", async () => {
    for (const code of ["GMAIL_ATTACHMENT_EXPIRED", "GMAIL_ATTACHMENT_CHANGED"]) {
      pod.mockReset().mockResolvedValueOnce(Response.json({ detail: { code } }, { status: 409 }));
      await expect(send({ attachments: [file()] })).rejects.toThrow("Remove it, attach it again and send. Nothing was sent.");
    }
    pod.mockReset().mockResolvedValueOnce(prepared({ attachments: [file()] })).mockResolvedValueOnce(Response.json({ detail: { code: "GMAIL_ATTACHMENT_EXPIRED" } }, { status: 409 }));
    await expect(send({ attachments: [file()] })).rejects.toBeInstanceOf(SendRefused);
  });

  describe("when the pod lost the files (a restart)", () => {
    const bytes = "%PDF-1.4 synthetic";
    const ID_NEW = `att_${"N".repeat(24)}`;
    const expired = () => Response.json({ detail: { code: "GMAIL_ATTACHMENT_EXPIRED" } }, { status: 409 });
    async function digest(text: string) {
      const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
      return Array.from(new Uint8Array(hash)).map((b) => b.toString(16).padStart(2, "0")).join("");
    }

    it("puts the same file back once and sends the same reply, never losing the file", async () => {
      const sha = await digest(bytes);
      const old = file({ sha256: sha, size: bytes.length });
      const fresh = file({ id: ID_NEW, sha256: sha, size: bytes.length });
      chosenFiles.keep(old.id, new File([bytes], "Plan.pdf", { type: "application/pdf" }));
      pod.mockResolvedValueOnce(expired())
        .mockResolvedValueOnce(Response.json({ attachment: fresh }))
        .mockResolvedValueOnce(prepared({ attachments: [fresh] }))
        .mockResolvedValueOnce(confirmed());
      const restaged = vi.fn();
      await expect(MailFollowupsService.sendReply(box, { owner: "owner", source: sid("m"), draft: { ...draft, attachments: [old] }, onRestaged: restaged }, new AbortController().signal))
        .resolves.toEqual({ proposalId: PROPOSAL, source: sid("sent") });
      expect(pod.mock.calls.map(([path]) => path)).toEqual(["actions/gmail/proposals", "actions/gmail/attachments", "actions/gmail/proposals", `actions/${PROPOSAL}/confirm`]);
      expect(JSON.parse(String(pod.mock.calls[2]![1]!.body)).draft.attachments).toEqual([{ id: ID_NEW, sha256: sha, size: bytes.length }]);
      expect(restaged).toHaveBeenCalledWith([fresh]);
      chosenFiles.forget([old.id, ID_NEW]);
    });

    it("does not retry when this tab no longer has the file, and sends nothing", async () => {
      pod.mockResolvedValueOnce(expired());
      await expect(send({ attachments: [file({ id: `att_${"Z".repeat(24)}` })] })).rejects.toThrow("Remove it, attach it again and send. Nothing was sent.");
      expect(pod).toHaveBeenCalledTimes(1);
    });

    it("refuses when the file put back is not the same bytes", async () => {
      const old = file({ sha256: await digest(bytes), size: bytes.length });
      chosenFiles.keep(old.id, new File([bytes], "Plan.pdf", { type: "application/pdf" }));
      pod.mockResolvedValueOnce(expired()).mockResolvedValueOnce(Response.json({ attachment: file({ id: ID_NEW, sha256: "c".repeat(64), size: bytes.length }) })).mockResolvedValueOnce(Response.json({ discarded: 1 }));
      await expect(MailFollowupsService.sendReply(box, { owner: "owner", source: sid("m"), draft: { ...draft, attachments: [old] } }, new AbortController().signal)).rejects.toBeInstanceOf(SendRefused);
      expect(pod.mock.calls.map(([path]) => path)).not.toContain(`actions/${PROPOSAL}/confirm`);
      chosenFiles.forget([old.id]);
    });
  });

  it("asks the pod to count a sent email only when it carries the same files", async () => {
    pod.mockResolvedValueOnce(Response.json({ state: "not_found" }));
    await MailFollowupsService.reconcileSend(box, { source: sid("m"), body: draft.body, since: 1_800_000_000, files: [{ name: "Plan.pdf", size: 18 }] }, new AbortController().signal);
    expect(JSON.parse(String(pod.mock.calls[0]![1]!.body)).files).toEqual([{ name: "Plan.pdf", size: 18 }]);
    pod.mockReset().mockResolvedValueOnce(Response.json({ state: "not_found" }));
    await MailFollowupsService.reconcileSend(box, { source: sid("m"), body: draft.body, since: 1_800_000_000 }, new AbortController().signal);
    expect(JSON.parse(String(pod.mock.calls[0]![1]!.body))).not.toHaveProperty("files");
  });

  it("lets go of removed files quietly", async () => {
    pod.mockResolvedValueOnce(Response.json({ discarded: 1 }));
    await MailFollowupsService.discardAttachments([file().id]);
    expect(pod.mock.calls[0]![0]).toBe("actions/gmail/attachments/discard");
    pod.mockReset().mockRejectedValueOnce(new Error("offline"));
    await expect(MailFollowupsService.discardAttachments([file().id])).resolves.toBeUndefined();
    pod.mockReset();
    await MailFollowupsService.discardAttachments([]);
    expect(pod).not.toHaveBeenCalled();
  });
});
