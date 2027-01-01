import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  accounts: vi.fn(), pod: vi.fn(), prepare: vi.fn(), send: vi.fn(), privateRead: vi.fn(), review: vi.fn(), confirmWorkspace: vi.fn(), confirmRsvp: vi.fn(), releaseHold: vi.fn(), holds: vi.fn(), custody: vi.fn(),
  order: [] as string[],
}));
vi.mock("@/lib/services/private-google-connections", () => ({ privateGoogleAccounts: mocks.accounts }));
vi.mock("@/lib/one/connector-custody", () => ({ sessionUsesPrivateConnectorCustody: mocks.custody }));
vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest: mocks.pod } }));
vi.mock("@/lib/services/email-delivery-service", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/services/email-delivery-service")>(),
  EmailDeliveryService: { prepare: mocks.prepare, send: mocks.send },
}));
vi.mock("@/lib/services/google-calendar-service", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/services/google-calendar-service")>(),
  privateScheduleRead: mocks.privateRead,
  GoogleCalendarService: { reviewWorkspaceAttendance: mocks.review, confirmWorkspaceAttendance: mocks.confirmWorkspace, confirmRsvp: mocks.confirmRsvp, releaseHold: mocks.releaseHold, holds: mocks.holds },
}));

import { answerPrivately, draftEmail, mailCannotSend, offerReason, outcomeNotice, ownerFirstName, sendEmailReply, signedBody, withdrawOffer, type EmailPlan, type ReplyContext } from "@/lib/calendar/calendar-invitation-replies";
import { readInvitationHolds } from "@/lib/calendar/calendar-invitation-reads";
import { EmailDeliveryError } from "@/lib/services/email-delivery-service";
import { GoogleCalendarError, type CalendarInvitation } from "@/lib/services/google-calendar-service";

const digest = "c".repeat(64);
const window = { startAt: "2030-10-14T00:00:00.000Z", endAt: "2030-12-13T00:00:00.000Z" };
const opening = { start_at: "2030-10-15T11:00:00Z", end_at: "2030-10-15T11:30:00Z" };
const event = { id: digest, calendar_id: "", title: "Design review", start: { dateTime: "2030-10-14T10:00:00Z" }, end: { dateTime: "2030-10-14T10:30:00Z" }, response_status: "needsAction", can_respond: true, conflicts: [] } as unknown as CalendarInvitation;
const ctx = (custody: "private" | "shared" = "private"): ReplyContext => ({ event: custody === "shared" ? { ...event, id: "evt", calendar_id: "primary" } as CalendarInvitation : event, custody, zone: "UTC", ...window, accountId: "default", expectedAccountEmail: "me@example.test", getIdToken: async () => "token" });
const plan = (over: Partial<EmailPlan> = {}): EmailPlan => ({
  draft: { recipient: "maya@example.test", subject: "Unable to attend: Design review", body: "Hi Maya, I can't make it.", senderLabel: "me@example.test" },
  reason: "I have another commitment.", opening: null, review: null, ...over,
});
const json = (body: unknown, status = 200) => Response.json(body, { status });
const declined = { calendar: "declined", email: "not_sent", calendar_error: null, email_error: null };

beforeEach(() => {
  vi.clearAllMocks(); mocks.order.length = 0;
  mocks.accounts.mockResolvedValue([{ email: "me@example.test", isDefault: true, status: "connected", capabilities: { manage: true } }]);
  mocks.custody.mockResolvedValue(true);
  mocks.prepare.mockImplementation(async () => { mocks.order.push("prepare"); return { actionId: "gmod_" + "a".repeat(20), expiresAt: null }; });
  mocks.send.mockImplementation(async () => { mocks.order.push("send"); return { messageId: "m" }; });
  mocks.pod.mockImplementation(async (path: string) => { mocks.order.push(path); return json(declined); });
});

describe("the owner's signature", () => {
  it("closes a drafted email once, under the first name, after the proposed time", () => {
    expect(ownerFirstName("SHARUKHAN Khan")).toBe("Sharukhan");
    expect(signedBody("Hi Maya,\n\nI can't make it.\n\nThanks,\nSam", "Sam Rao")).toBe("Hi Maya,\n\nI can't make it.\n\nBest regards,\nSam");
    const offered = signedBody("Hi Maya,\n\nCan we move it?\n\nBest regards,\nSam\n\nProposed time: Tue 15 Oct 2030, 11:00 – 11:30 (UTC), 30 minutes.", "Sam");
    expect(offered).toBe("Hi Maya,\n\nCan we move it?\n\nProposed time: Tue 15 Oct 2030, 11:00 – 11:30 (UTC), 30 minutes.\n\nBest regards,\nSam");
    expect(signedBody(offered, "Sam")).toBe(offered);
    // A sentence that only starts with thanks is part of the message, and no name means no signature.
    expect(signedBody("Thanks for understanding.", "")).toBe("Thanks for understanding.");
    expect(signedBody("Thanks for understanding.", "Sam")).toBe("Thanks for understanding.\n\nBest regards,\nSam");
  });

  it("is added to a private agent's draft, and asked of the hub for a shared one", async () => {
    mocks.privateRead.mockResolvedValue({ recipient: "maya@example.test", subject: "Another time", body: "Hi Maya,\n\nI can't make it.", reason: "Busy." });
    const mine = await draftEmail({ ...ctx(), ownerName: "Sam Rao" }, { reason: "Busy." });
    expect(mine.draft.body).toBe("Hi Maya,\n\nI can't make it.\n\nBest regards,\nSam");
    mocks.review.mockResolvedValue({ review_id: "r1", review_token: "t1", recipient: "maya@example.test", subject: "s", message: "Hi", conflicts: [], unchecked_calendars: [] });
    await draftEmail({ ...ctx("shared"), ownerName: "Sam Rao" }, { reason: "Busy." });
    expect(mocks.review.mock.calls[0]![0]).toMatchObject({ signature: "Sam" });
  });
});

describe("a private agent that forgot which invitation an id names", () => {
  const forgot = () => json({ detail: { code: "CALENDAR_EVENT_NOT_FOUND", reason_code: "calendar_event_not_found" } }, 404);

  it("is reminded by reading the invitation's own day, and answered once more", async () => {
    mocks.pod.mockResolvedValueOnce(forgot()).mockResolvedValueOnce(json({ ...declined, calendar: "accepted" }));
    mocks.privateRead.mockResolvedValue({});
    expect(await answerPrivately(ctx(), { response: "accepted" })).toMatchObject({ calendar: "accepted" });
    expect(mocks.privateRead.mock.calls.map(([path, body]) => [path, body])).toEqual([["calendar/schedule/today", { date: "2030-10-14", time_zone: "UTC" }]]);
    expect(mocks.pod.mock.calls[1]).toEqual(mocks.pod.mock.calls[0]);
  });

  it("tries only once more, says nothing was changed, and never repeats any other failure", async () => {
    mocks.pod.mockImplementation(async () => forgot());
    mocks.privateRead.mockResolvedValue({});
    await expect(answerPrivately(ctx(), { response: "accepted" })).rejects.toThrow(/so nothing was changed/);
    expect(mocks.pod).toHaveBeenCalledTimes(2);
    mocks.pod.mockClear();
    mocks.pod.mockImplementation(async () => json({}, 502));
    await expect(answerPrivately(ctx(), { response: "accepted" })).rejects.toThrow("Calendar could not save your response.");
    expect(mocks.pod).toHaveBeenCalledTimes(1);
  });
});

describe("a private agent's email draft", () => {
  it("keeps a proposal copy-only if the Calendar account has no matching sending grant", async () => {
    mocks.accounts.mockResolvedValue([{ email: "other@example.test", isDefault: true, status: "connected", capabilities: { manage: true } }]);
    await expect(draftEmail(ctx(), { reason: "Another meeting", opening })).rejects.toSatisfy(mailCannotSend);
    expect(mocks.privateRead).not.toHaveBeenCalled();
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.pod).not.toHaveBeenCalled();
  });

  it("is written by the agent from one line, for the organizer only, and sends nothing", async () => {
    mocks.privateRead.mockResolvedValue({ recipient: "maya@example.test", subject: "Another time for Design review", body: "Hi Maya", reason: "Another commitment." });
    const result = await draftEmail(ctx(), { reason: "  I have another commitment.  ", opening });
    expect(mocks.privateRead).toHaveBeenCalledWith("calendar/invitations/draft", {
      id: digest, time_zone: "UTC", start_at: window.startAt, end_at: window.endAt, reason: "I have another commitment.",
      offer_start: opening.start_at, offer_end: opening.end_at,
    }, expect.anything());
    expect(result).toMatchObject({ draft: { recipient: "maya@example.test", body: "Hi Maya" }, reason: "Another commitment.", opening });
    expect(mocks.pod).not.toHaveBeenCalled();
    await expect(draftEmail(ctx(), { reason: "   " })).rejects.toMatchObject({ reasonCode: "calendar_reason_required" });
  });
});

describe("a private agent's decline with an email", () => {
  it("requires the reviewed sender to still match before any Calendar or Mail action", async () => {
    mocks.accounts.mockResolvedValue([]);
    await expect(sendEmailReply(ctx(), plan({ opening }), "Hi")).rejects.toSatisfy(mailCannotSend);
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.pod).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("prepares the exact email first, then answers Calendar, then sends it", async () => {
    const result = await sendEmailReply(ctx(), plan(), "Hi Maya, I cannot make it, sorry.");
    expect(mocks.order).toEqual(["prepare", "actions/calendar/invitation-response", "send"]);
    expect(mocks.prepare.mock.calls[0]![0].draft).toEqual({ to: "maya@example.test", cc: "", bcc: "", subject: "Unable to attend: Design review", body: "Hi Maya, I cannot make it, sorry." });
    expect(JSON.parse(mocks.pod.mock.calls[0]![1].body)).toMatchObject({ id: digest, response_status: "declined", reason: "I have another commitment." });
    expect(result).toMatchObject({ calendar: "declined", email: "sent" });
  });

  it("changes nothing when Mail cannot be prepared: no Calendar write and no email", async () => {
    mocks.prepare.mockRejectedValue(new EmailDeliveryError("Connect Gmail to continue.", 409, "GMAIL_NOT_CONNECTED"));
    await expect(sendEmailReply(ctx(), plan(), "Hi")).rejects.toSatisfy(mailCannotSend);
    expect(mocks.pod).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("reports an email that did not go out as such, and sends none when Calendar was not answered", async () => {
    mocks.send.mockRejectedValue(new Error("down"));
    expect(await sendEmailReply(ctx(), plan(), "Hi")).toMatchObject({ calendar: "declined", email: "failed", email_error: "The email was not sent." });
    mocks.send.mockReset().mockRejectedValue(new EmailDeliveryError("Check Sent Mail.", 502, "EMAIL_ACTION_OUTCOME_UNKNOWN"));
    expect(await sendEmailReply(ctx(), plan(), "Hi")).toMatchObject({ email: "unknown" });
    mocks.send.mockClear();
    mocks.pod.mockImplementation(async () => json({ ...declined, calendar: "unknown", calendar_error: "Calendar did not confirm" }));
    expect(await sendEmailReply(ctx(), plan(), "Hi")).toMatchObject({ calendar: "unknown", email: "not_sent" });
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("refuses to send an empty message", async () => {
    await expect(sendEmailReply(ctx(), plan(), "   ")).rejects.toMatchObject({ reasonCode: "calendar_reason_required" });
    expect(mocks.prepare).not.toHaveBeenCalled();
  });
});

describe("a private agent's offered time", () => {
  const offered = () => plan({ opening, reason: offerReason("Design review") });

  it("prepares the email, holds the time and declines in one owner action, then sends", async () => {
    mocks.pod.mockImplementation(async (path: string) => { mocks.order.push(path); return json({ ...declined, hold: { hold_id: "h".repeat(32), state: "active" } }); });
    const result = await sendEmailReply(ctx(), offered(), "Hi Maya, could we do 11?");
    expect(mocks.order).toEqual(["prepare", "actions/calendar/invitation-offer", "send"]);
    expect(JSON.parse(mocks.pod.mock.calls[0]![1].body)).toEqual({
      id: digest, time_zone: "UTC", start_at: window.startAt, end_at: window.endAt, offer_start: opening.start_at, offer_end: opening.end_at,
      reason: offerReason("Design review"), expected_account_email: "me@example.test",
    });
    expect(result).toMatchObject({ calendar: "declined", email: "sent", hold: { state: "active" } });
    expect(outcomeNotice(result, "Maya")).toEqual({ ok: true, text: "Suggestion sent to Maya. The time is held for you." });
  });

  it("sends no email for an offer the agent refused, such as a time that became busy", async () => {
    mocks.pod.mockImplementation(async () => json({ detail: { message: "That time is no longer free.", reason_code: "calendar_hold_conflict" } }, 409));
    await expect(sendEmailReply(ctx(), offered(), "Hi")).rejects.toMatchObject({ status: 409 });
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("says the time is held even when the email did not go, so the owner can withdraw or send it", async () => {
    mocks.pod.mockImplementation(async () => json({ ...declined, hold: { hold_id: "h".repeat(32), state: "active" } }));
    mocks.send.mockRejectedValue(new Error("down"));
    const result = await sendEmailReply(ctx(), offered(), "Hi");
    expect(outcomeNotice(result, "Maya")).toEqual({ ok: false, text: "Offered and held, but the email to Maya wasn’t sent. Send it from Mail." });
  });

  it("is withdrawn by releasing the hold on the agent, which leaves the invitation to answer", async () => {
    mocks.pod.mockImplementation(async () => json({ hold: { hold_id: "h".repeat(32), state: "released" } }));
    expect((await withdrawOffer(ctx(), "h".repeat(32))).state).toBe("released");
    expect(mocks.pod.mock.calls[0]![0]).toBe("actions/calendar/holds/release");
    expect(JSON.parse(mocks.pod.mock.calls[0]![1].body)).toEqual({ hold_id: "h".repeat(32) });
    mocks.pod.mockImplementation(async () => json({ hold: { hold_id: "x" } }));
    await expect(withdrawOffer(ctx(), "h".repeat(32))).rejects.toBeInstanceOf(GoogleCalendarError);
  });

  it("is read back as the owner's open offers, keyed by the invitation's digest", async () => {
    mocks.pod.mockImplementation(async () => json({ holds: [
      { hold_id: "h".repeat(32), state: "active", start_at: "2030-10-15T11:00:00Z", end_at: "2030-10-15T11:30:00Z", expires_at: "2030-10-15T23:00:00Z", invitation: { id: digest } },
      { hold_id: "g".repeat(32), state: "released", invitation: { id: "z".repeat(64) } },
    ], hold_hours: 24, enabled: true }));
    const { open, offersEnabled } = await readInvitationHolds({ firebaseIdToken: "t" });
    expect([...open.keys()]).toEqual([`:${digest}`]);
    expect(open.get(`:${digest}`)).toMatchObject({ holdId: "h".repeat(32) });
    expect(offersEnabled).toBe(true);
    expect(mocks.pod.mock.calls[0]![0]).toBe("actions/calendar/holds");
  });
});

describe("a shared owner's email", () => {
  const review = (over: object = {}) => ({ review_id: "r1", review_token: "t1", recipient: "maya@example.test", subject: "Unable to attend", message: "Hi Maya", sender_label: "Me", ...over });

  beforeEach(() => {
    mocks.custody.mockResolvedValue(false);
    mocks.confirmWorkspace.mockImplementation(async () => ({ ...declined, email: "sent" }));
  });

  it("confirms the reviewed email once when it was not edited, and reviews it again when it was", async () => {
    const shared = plan({ review: review() as never });
    await sendEmailReply(ctx("shared"), shared, "Hi Maya, I can't make it.");
    expect(mocks.review).not.toHaveBeenCalled();
    expect(mocks.confirmWorkspace).toHaveBeenCalledWith(expect.objectContaining({ reviewId: "r1", reviewToken: "t1" }));
    mocks.review.mockResolvedValue(review({ review_id: "r2", review_token: "t2", message: "Edited" }));
    await sendEmailReply(ctx("shared"), shared, "Edited");
    expect(mocks.review.mock.calls[0]![0]).toMatchObject({ composeMessage: false, message: "Edited", declineReason: "I have another commitment.", offerTimes: false });
    expect(mocks.confirmWorkspace).toHaveBeenLastCalledWith(expect.objectContaining({ reviewId: "r2" }));
  });

  const proposed = "Proposed time: 15 Oct 2030, 11:00 – 15 Oct 2030, 11:30 (UTC), 30 minutes.";
  const signed = `Hi\n\n${proposed}\n\nBest regards,\nSam`;
  const approvedOffer = () => plan({ review: review() as never, opening, draft: { recipient: "maya@example.test", subject: "Another time", body: signed, senderLabel: null } });
  /** As the hub writes it: the note it is given, the proposed time, then a closing only when a name came with it. */
  const hubWrites = () => mocks.review.mockImplementation(async (ask: { message: string; signature?: string }) => review({
    review_id: "r3", review_token: "t3", message: `${ask.message}\n\n${proposed}${ask.signature ? `\n\nBest regards,\n${ask.signature}` : ""}`,
  }));

  it("re-reviews an edited offer without the proposed-time paragraph the hub adds itself, and holds the time", async () => {
    hubWrites();
    await sendEmailReply(ctx("shared"), approvedOffer(), `Edited note\n\n${proposed}\n\nBest regards,\nSam R`);
    expect(mocks.review.mock.calls[0]![0]).toMatchObject({ message: "Edited note", signature: "Sam R", offerTimes: true, exactTime: true, hold: true, date: "2030-10-15", startTime: "11:00", endTime: "11:30" });
    expect(mocks.confirmWorkspace).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a different closing", `Hi\n\n${proposed}\n\nMany thanks,\nSam`],
    ["a line under the name", `${signed}\nSee you then.`],
    ["a rewritten proposed time", signed.replace("30 minutes.", "30 minutes, ideally.")],
  ])("sends nothing when the edit is %s, which the hub cannot carry", async (_what, body) => {
    hubWrites();
    await expect(sendEmailReply(ctx("shared"), approvedOffer(), body)).rejects.toMatchObject({ reasonCode: "calendar_message_changed" });
    expect(mocks.confirmWorkspace).not.toHaveBeenCalled();
  });

  it("drafts an offer as a held, composed review, and refuses a time that is no longer free", async () => {
    mocks.review.mockResolvedValue(review({ message: "Hi\n\nProposed time: ..." }));
    const result = await draftEmail(ctx("shared"), { reason: offerReason("Design review"), opening });
    expect(mocks.review.mock.calls[0]![0]).toMatchObject({ composeMessage: true, offerTimes: true, exactTime: true, hold: true, sendMessage: true });
    expect(result.opening).toEqual(opening);
    mocks.review.mockResolvedValue(review({ conflicts: [{ title: "Busy" }] }));
    await expect(draftEmail(ctx("shared"), { reason: "x", opening })).rejects.toMatchObject({ reasonCode: "calendar_hold_conflict" });
  });

  it("offers the length the owner typed, which need not be the invitation's own", async () => {
    mocks.review.mockResolvedValue(review());
    await draftEmail(ctx("shared"), { reason: "x", opening: { start_at: "2030-10-15T13:00:00Z", end_at: "2030-10-15T13:45:00Z" } });
    expect(mocks.review.mock.calls[0]![0]).toMatchObject({ date: "2030-10-15", startTime: "13:00", endTime: "13:45", durationMinutes: 45 });
  });

  it("ends a proposal at midnight as 24:00 of that day, in the review and in an edited re-review, and refuses one that runs past it", async () => {
    mocks.review.mockResolvedValue(review());
    const late = { start_at: "2030-10-15T23:30:00Z", end_at: "2030-10-16T00:00:00Z" };
    const drafted = await draftEmail(ctx("shared"), { reason: "x", opening: late });
    expect(mocks.review.mock.calls[0]![0]).toMatchObject({ date: "2030-10-15", startTime: "23:30", endTime: "24:00", durationMinutes: 30 });
    mocks.review.mockClear();
    await sendEmailReply(ctx("shared"), { ...drafted, opening: late }, "Edited note");
    expect(mocks.review.mock.calls[0]![0]).toMatchObject({ date: "2030-10-15", startTime: "23:30", endTime: "24:00", durationMinutes: 30 });
    await expect(draftEmail(ctx("shared"), { reason: "x", opening: { start_at: "2030-10-15T23:30:00Z", end_at: "2030-10-16T00:30:00Z" } })).rejects.toMatchObject({ reasonCode: "calendar_invalid_time" });
  });
});

describe("what counts as Mail being unable to send", () => {
  it("is a Mail delivery failure or a Mail reason from the hub, and nothing else", () => {
    expect(mailCannotSend(new EmailDeliveryError("x", 409, "GMAIL_NOT_CONNECTED"))).toBe(true);
    expect(mailCannotSend(new GoogleCalendarError("x", "GMAIL_REAUTH_REQUIRED", 409))).toBe(true);
    expect(mailCannotSend(new GoogleCalendarError("x", "calendar_mail_review_required", 409))).toBe(true);
    expect(mailCannotSend(new GoogleCalendarError("x", "calendar_event_changed", 409))).toBe(false);
    expect(mailCannotSend(new Error("x"))).toBe(false);
  });
});
