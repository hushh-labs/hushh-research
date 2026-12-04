/**
 * Sending a reply now. The pod prepares the exact message, the browser checks it is what the owner
 * reviewed, and only then is it confirmed. Nothing is reported sent unless Gmail confirmed it, a
 * refusal and an unknown outcome are told apart, and the sent email is only ever named by a sealed id.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiService } from "@/lib/services/api-service";
import { MailFollowupsService, SendRefused, SendUnconfirmed } from "@/lib/services/mail-followups-service";

vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest: vi.fn(), apiFetch: vi.fn() } }));
vi.mock("@/lib/services/private-agent-specialist-chat", () => ({ ownerContentIsPrivate: async () => true }));

const pod = vi.mocked(ApiService.ownerPodRequest);
const sid = (name: string) => `ms1.${name.padEnd(24, "x")}`;
const box = { account: "a".repeat(32), connection: "11111111-1111-4111-8111-111111111111", address: "me@example.test" };
const draft = { to: "sharu@example.test", subject: "Re: WFH", body: "Hi Sharu,\n\nNoted.\n\nBest regards,\nJhumma" };
const PROPOSAL = "gmod_synthetic_proposal_001";
const prepared = (over: Record<string, unknown> = {}) =>
  Response.json({
    status: "confirmation_required", proposal_id: PROPOSAL, action: "send_email",
    preview: { to: [draft.to], cc: [], bcc: [], subject: draft.subject, body: draft.body, ...over },
  });
const send = (extra = {}) => MailFollowupsService.sendReply(box, { source: sid("m"), draft: { ...draft, ...extra } }, new AbortController().signal);

beforeEach(() => pod.mockReset());

describe("sending a reply now", () => {
  it("prepares the reviewed words, confirms, and returns the sent email's sealed pointer", async () => {
    pod.mockResolvedValueOnce(prepared()).mockResolvedValueOnce(Response.json({ proposalId: PROPOSAL, kind: "gmail_mailbox", result: { status: "sent", source: sid("sent") } }));
    await expect(send()).resolves.toEqual({ proposalId: PROPOSAL, source: sid("sent") });
    const [path, init] = pod.mock.calls[0]!;
    expect(path).toBe("actions/gmail/proposals");
    const body = JSON.parse(String(init!.body));
    // Only the words go; the recipient and subject are the email's own, derived by the pod.
    expect(body).toEqual({ action: "send_email", draft: { body: draft.body }, reply: { account: box.account, connection: box.connection, source: sid("m") } });
    expect(pod.mock.calls[1]![0]).toBe(`actions/${PROPOSAL}/confirm`);
  });

  it("carries Reply all, Cc and Bcc exactly as chosen, and only when chosen", async () => {
    pod.mockResolvedValueOnce(prepared({ cc: ["ankit@example.test"], bcc: ["audit@example.test"] }))
      .mockResolvedValueOnce(Response.json({ proposalId: PROPOSAL, kind: "gmail_mailbox", result: { status: "sent" } }));
    await expect(send({ cc: ["ankit@example.test"], bcc: ["audit@example.test"], replyAll: true })).resolves.toMatchObject({ source: null });
    const body = JSON.parse(String(pod.mock.calls[0]![1]!.body));
    expect(body.draft).toEqual({ body: draft.body, cc: ["ankit@example.test"], bcc: ["audit@example.test"] });
    expect(body.reply.reply_all).toBe(true);
  });

  it("confirms nothing when the prepared message is not what was reviewed", async () => {
    for (const changed of [{ to: ["someone@example.test"] }, { cc: ["extra@example.test"] }, { bcc: ["hidden@example.test"] }, { body: "Other words." }]) {
      pod.mockReset().mockResolvedValueOnce(prepared(changed));
      await expect(send()).rejects.toBeInstanceOf(SendRefused);
      expect(pod).toHaveBeenCalledTimes(1);
    }
    pod.mockReset().mockResolvedValueOnce(prepared({ subject: "Re: Something else" }));
    await expect(send()).rejects.toThrow(/subject follows the conversation/);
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

  it("never accepts a pointer to the sent email that is not a sealed id", async () => {
    pod.mockResolvedValueOnce(prepared()).mockResolvedValueOnce(Response.json({ proposalId: PROPOSAL, kind: "gmail_mailbox", result: { status: "sent", source: "18c3f0a1b2c3d4e5" } }));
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
