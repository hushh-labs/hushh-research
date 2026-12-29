import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  ownerPodRequest: vi.fn(),
  ownerUsesPrivateConnectorCustody: vi.fn(),
  admission: vi.fn(),
}));

vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    apiFetch: mocks.apiFetch,
    ownerPodRequest: mocks.ownerPodRequest,
    getComputerUseAdmission: mocks.admission,
  },
}));
vi.mock("@/lib/auth/session-owner", () => ({
  snapshotValidatedAuthSessionOwner: () => ({ userId: "private-owner-1" }),
  isValidatedAuthSessionOwnerCurrent: () => true,
}));
vi.mock("@/lib/vault/session-epoch", () => ({
  snapshotVaultSessionEpoch: () => 1,
  isVaultSessionEpochCurrent: () => true,
}));

vi.mock("@/lib/services/auth-service", () => ({
  AuthService: { getCurrentUser: () => ({ uid: "private-owner-1" }) },
}));

vi.mock("@/lib/one/connector-custody", () => ({
  ownerUsesPrivateConnectorCustody: mocks.ownerUsesPrivateConnectorCustody,
}));

import {
  EmailDeliveryError,
  EmailDeliveryService,
} from "@/lib/services/email-delivery-service";
import { PrivateGoogleUnsupportedError } from "@/lib/services/private-google-connections";

const AUTH = {
  firebaseIdToken: "synthetic-firebase",
  vaultOwnerToken: "synthetic-vault",
};

const DRAFT = { to: "ravi@example.com", cc: "", bcc: "", subject: "Update", body: "Hello" };
const due = Math.floor(Date.now() / 1000) + 86_400;
const sendAt = new Date(due * 1000).toISOString();
const PROPOSAL = `gmod_${"p".repeat(32)}`;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function row(changes: Record<string, unknown> = {}) {
  return {
    id: `schedule_${"a".repeat(32)}`, title: "Email to ravi@example.com: Update",
    capability: "agent_email.send_followup.v1", repeat: "once", timezone: "UTC", next_run_at: due,
    authorization_expires_at: due + 3600, revision: 2, state: "scheduled", last_run: null, ...changes,
  };
}

/** One private agent: what it lists, and how it answers each write. */
function tasksAnswer(status: Record<string, unknown> = {}, ...writes: Array<Response | Error>) {
  mocks.ownerPodRequest.mockImplementation(async (path: string, init: { method: string }) => {
    if (path === "actions/gmail/proposals") {
      return json({
        status: "confirmation_required", action: "send_email", proposal_id: PROPOSAL,
        expires_at: new Date(Date.now() + 600_000).toISOString(),
        preview: { ...DRAFT, to: ["ravi@example.com"], cc: [], bcc: [], html_body: "" },
      });
    }
    if (init.method === "GET") {
      return json({
        available: true, code: null, authorization_limit_at: due * 2, templates: ["agent_email.send_followup.v1"],
        mail_send_later: true, tasks: [], ...status,
      });
    }
    const answer = writes.shift();
    if (!answer || answer instanceof Error) throw answer ?? new Error("unexpected write");
    return answer;
  });
}

const posts = () => mocks.ownerPodRequest.mock.calls
  .filter(([, init]) => init.method === "POST")
  .map(([path, init]) => [path, JSON.parse(init.body)] as const);

describe("EmailDeliveryService private connector custody guards", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.ownerUsesPrivateConnectorCustody.mockResolvedValue(true);
    mocks.admission.mockResolvedValue({ ownerId: "private-owner-1", podId: "pod-1" });
  });

  it("says scheduling is unavailable, and prepares nothing, on an agent that cannot do it yet", async () => {
    tasksAnswer({ mail_send_later: undefined });
    const caught = await EmailDeliveryService.scheduleSend({ ...AUTH, draft: DRAFT, sendAt }).catch((err: unknown) => err);

    expect(caught).toBeInstanceOf(EmailDeliveryError);
    expect(caught).not.toBeInstanceOf(PrivateGoogleUnsupportedError);
    expect((caught as EmailDeliveryError).code).toBe("SCHEDULE_SEND_UNAVAILABLE_ON_PRIVATE_AGENT");
    expect(posts()).toEqual([]);
    expect(mocks.apiFetch).not.toHaveBeenCalled();
  });

  it("prepares nothing when the agent is too old to keep the email's files", async () => {
    const prepare = vi.fn(async () => ({ proposalId: PROPOSAL }));
    const later = () => EmailDeliveryService.schedulePrepared({ sendAt, recipient: "ravi@example.com", subject: "Update", files: true, prepare });
    tasksAnswer();
    await expect(later()).rejects.toThrow("Your private agent needs an update to schedule an email with files.");
    expect(prepare).not.toHaveBeenCalled();
    tasksAnswer({ mail_send_later_files: true }, json(row()));
    await expect(later()).resolves.toMatchObject({ state: "scheduled" });
  });

  it("explains a changed session in plain words, and prepares nothing", async () => {
    tasksAnswer();
    mocks.admission.mockResolvedValue({ ownerId: "someone-else", podId: "pod-1" });
    await expect(EmailDeliveryService.scheduleSend({ ...AUTH, draft: DRAFT, sendAt })).rejects.toMatchObject({
      message: "Sending is not available right now. Try again soon.", code: "SCHEDULE_OWNER_POD_REQUIRED",
    });
    expect(posts()).toEqual([]);
  });

  it.each([
    ["the chat's draft", `gmod_${"d".repeat(32)}`, `gmod_${"d".repeat(32)}`],
    ["no draft of the chat's", undefined, undefined],
  ])("names %s when it asks to send, so one draft can only go out once", async (_, proposalId, key) => {
    mocks.ownerPodRequest.mockResolvedValue(new Response("{}", { status: 503 }));
    await EmailDeliveryService.prepare({
      ...AUTH,
      draft: { to: "ravi@example.com", cc: "", bcc: "", subject: "Update", body: "Hello", proposalId },
      idempotencyKey: "one",
    }).catch(() => undefined);

    const [route, init] = mocks.ownerPodRequest.mock.calls[0];
    expect(route).toBe("actions/gmail/proposals");
    expect(JSON.parse(init.body).draft_key).toBe(key);
    expect(mocks.ownerPodRequest).toHaveBeenCalledTimes(1);
  });

  it("never retries a Calendar proposal without its send key", async () => {
    mocks.ownerPodRequest.mockResolvedValue(new Response("{}", { status: 422 }));
    await expect(EmailDeliveryService.prepare({
      ...AUTH, requireDraftKey: true, idempotencyKey: "calendar-offer",
      draft: { to: "ravi@example.com", cc: "", bcc: "", subject: "Time", body: "Hello", proposalId: `gmod_${"d".repeat(40)}` },
    })).rejects.toMatchObject({ status: 422 });
    expect(mocks.ownerPodRequest).toHaveBeenCalledTimes(1);
  });

  it("still sends from an agent that does not know the draft field yet", async () => {
    mocks.ownerPodRequest.mockResolvedValue(new Response("{}", { status: 422 }));
    await EmailDeliveryService.prepare({
      ...AUTH,
      draft: { to: "ravi@example.com", cc: "", bcc: "", subject: "Update", body: "Hello", proposalId: `gmod_${"d".repeat(32)}` },
      idempotencyKey: "one",
    }).catch(() => undefined);

    const sent = mocks.ownerPodRequest.mock.calls.map(([, init]) => "draft_key" in JSON.parse(init.body));
    expect(sent).toEqual([true, false]);
  });

  it.each([
    ["the chat's draft", `gmod_${"d".repeat(32)}`, `gmod_${"d".repeat(32)}`],
    ["no draft of the chat's", undefined, undefined],
  ])("names %s when it asks to send, so one draft can only go out once", async (_, proposalId, key) => {
    mocks.ownerPodRequest.mockResolvedValue(new Response("{}", { status: 503 }));
    await EmailDeliveryService.prepare({
      ...AUTH,
      draft: { to: "ravi@example.com", cc: "", bcc: "", subject: "Update", body: "Hello", proposalId },
      idempotencyKey: "one",
    }).catch(() => undefined);

    const [route, init] = mocks.ownerPodRequest.mock.calls[0];
    expect(route).toBe("actions/gmail/proposals");
    expect(JSON.parse(init.body).draft_key).toBe(key);
    expect(mocks.ownerPodRequest).toHaveBeenCalledTimes(1);
  });

  it("still sends from an agent that does not know the draft field yet", async () => {
    mocks.ownerPodRequest.mockResolvedValue(new Response("{}", { status: 422 }));
    await EmailDeliveryService.prepare({
      ...AUTH,
      draft: { to: "ravi@example.com", cc: "", bcc: "", subject: "Update", body: "Hello", proposalId: `gmod_${"d".repeat(32)}` },
      idempotencyKey: "one",
    }).catch(() => undefined);

    const sent = mocks.ownerPodRequest.mock.calls.map(([, init]) => "draft_key" in JSON.parse(init.body));
    expect(sent).toEqual([true, false]);
  });

  it("asks the private agent, never the hub, to reveal a held-back code", async () => {
    mocks.ownerPodRequest.mockResolvedValue(
      new Response(
        JSON.stringify({
          kind: "otp",
          codes: ["482913"],
          sender: "Bank",
          subject: "Your code",
          received_at: "2026-12-20T10:00:00Z",
          auto_clear_seconds: 60,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const revealed = await EmailDeliveryService.revealEphemeralCode({
      ...AUTH,
      revealRef: "otp1.synthetic_reference_0001",
    });

    expect(mocks.ownerPodRequest).toHaveBeenCalledTimes(1);
    const [route, init] = mocks.ownerPodRequest.mock.calls[0];
    expect(route).toBe("gmail/reveal-ephemeral");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ reveal_ref: "otp1.synthetic_reference_0001" });
    expect(revealed.codes).toEqual(["482913"]);
    expect(revealed.autoClearSeconds).toBe(60);
    expect(mocks.apiFetch).not.toHaveBeenCalled();
  });

  it("reports an expired or already revealed code from the private agent as unavailable", async () => {
    mocks.ownerPodRequest.mockResolvedValue(
      new Response(JSON.stringify({ detail: { code: "EPHEMERAL_CODE_UNAVAILABLE" } }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const caught = await EmailDeliveryService.revealEphemeralCode({
      ...AUTH,
      revealRef: "otp1.synthetic_reference_0002",
    }).catch((err: unknown) => err);

    expect(caught).toBeInstanceOf(EmailDeliveryError);
    expect((caught as EmailDeliveryError).status).toBe(404);
    expect(mocks.apiFetch).not.toHaveBeenCalled();
  });

  it("schedules the exact approved email on the private agent", async () => {
    tasksAnswer({}, json(row()));
    const scheduled = await EmailDeliveryService.scheduleSend({ ...AUTH, draft: DRAFT, sendAt });

    expect(scheduled).toMatchObject({ actionId: row().id, state: "scheduled", sendAt, recipientDisplay: "ravi@example.com" });
    const [, [path, body]] = posts();
    expect(path).toBe("tasks");
    expect(body).toMatchObject({
      request_id: PROPOSAL, first_run_at: due, repeat: "once", confirmed: true,
      parameters: { proposal: PROPOSAL, due },
    });
    expect(mocks.apiFetch).not.toHaveBeenCalled();
  });

  it("asks again with the same request when the answer is lost, so nothing is scheduled twice", async () => {
    tasksAnswer({}, new Error("lost"), json(row()));
    await expect(EmailDeliveryService.scheduleSend({ ...AUTH, draft: DRAFT, sendAt })).resolves.toMatchObject({ actionId: row().id });
    const [, first, second] = posts();
    expect(first).toEqual(second);
  });

  it("never calls a schedule refused once an earlier answer was lost", async () => {
    tasksAnswer({}, new Error("lost"), json({ detail: { code: "SCHEDULE_MAIL_APPROVAL_INVALID" } }, 409));
    await expect(EmailDeliveryService.scheduleSend({ ...AUTH, draft: DRAFT, sendAt }))
      .rejects.toMatchObject({ code: "SCHEDULE_SEND_UNCONFIRMED" });
  });

  it.each([
    ["SCHEDULE_AUTHORIZATION_HORIZON_REFUSED", "Choose an earlier time"],
    ["SCHEDULE_DRAFT_ALREADY_SCHEDULED", "already scheduled"],
    ["SCHEDULE_DRAFT_ALREADY_SENT", "already sent"],
    ["SCHEDULE_OUTCOME_UNCERTAIN", "Check Sent Mail"],
  ])("gives the agent's own reason, once, when it refuses (%s)", async (code, reason) => {
    tasksAnswer({}, json({ detail: { code } }, 409));
    await expect(EmailDeliveryService.scheduleSend({ ...AUTH, draft: DRAFT, sendAt }))
      .rejects.toMatchObject({ message: expect.stringContaining(reason) });
    expect(posts()).toHaveLength(2);
  });

  it("lists what is still waiting and cancels it", async () => {
    const other = row({ id: `schedule_${"b".repeat(32)}`, state: "completed" });
    tasksAnswer({ tasks: [row(), other] }, json(row({ state: "cancelled", revision: 3 })));
    expect(await EmailDeliveryService.listScheduledSends(AUTH)).toEqual([
      expect.objectContaining({ actionId: row().id, subject: "Email to ravi@example.com: Update", sendAt }),
    ]);
    expect(await EmailDeliveryService.cancelScheduledSend({ ...AUTH, actionId: row().id }))
      .toMatchObject({ cancelled: true, state: "cancelled" });
    expect(posts()).toEqual([["tasks/control", expect.objectContaining({ operation: "cancel", revision: 2 })]]);
  });

  it("does not call an email cancelled once it is being sent", async () => {
    tasksAnswer({ tasks: [row({ state: "running", last_run: { state: "running", started_at: due } })] },
      json(row({ state: "cancelling", revision: 3, last_run: { state: "running", started_at: due } })));
    await expect(EmailDeliveryService.cancelScheduledSend({ ...AUTH, actionId: row().id }))
      .rejects.toMatchObject({ code: "SCHEDULE_SEND_STARTED" });
  });

  it.each([
    ["completed", "completed", "sent"],
    ["cancelled", "completed", "sent"],
    ["needs_review", "outcome_uncertain", "outcome_unknown"],
    ["needs_review", "needs_review", "failed"],
  ])("reports a %s schedule whose run ended %s as %s", async (state, run, expected) => {
    tasksAnswer({ tasks: [row({ state, last_run: { state: run, started_at: due } })] });
    expect(await EmailDeliveryService.sendStatus({ ...AUTH, actionId: row().id })).toEqual({ actionId: row().id, state: expected });
  });
});
