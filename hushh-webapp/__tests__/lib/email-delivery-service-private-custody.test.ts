import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  ownerPodRequest: vi.fn(),
  ownerUsesPrivateConnectorCustody: vi.fn(),
}));

vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    apiFetch: mocks.apiFetch,
    ownerPodRequest: mocks.ownerPodRequest,
  },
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

describe("EmailDeliveryService private connector custody guards", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.ownerUsesPrivateConnectorCustody.mockResolvedValue(true);
  });

  it("raises a typed EmailDeliveryError instead of PrivateGoogleUnsupportedError on scheduleSend", async () => {
    const caught = await EmailDeliveryService.scheduleSend({
      ...AUTH,
      draft: {
        to: "ravi@example.com",
        cc: "",
        bcc: "",
        subject: "Update",
        body: "Hello",
      },
      sendAt: "2026-12-05T03:30:00Z",
    }).catch((err: unknown) => err);

    expect(caught).toBeInstanceOf(EmailDeliveryError);
    expect(caught).not.toBeInstanceOf(PrivateGoogleUnsupportedError);
    expect((caught as EmailDeliveryError).status).toBe(422);
    expect((caught as EmailDeliveryError).code).toBe("SCHEDULE_SEND_UNAVAILABLE_ON_PRIVATE_AGENT");
    expect(mocks.apiFetch).not.toHaveBeenCalled();
  });

  it("raises a typed EmailDeliveryError instead of PrivateGoogleUnsupportedError on cancelScheduledSend", async () => {
    const caught = await EmailDeliveryService.cancelScheduledSend({
      ...AUTH,
      actionId: "sched-card-1",
    }).catch((err: unknown) => err);

    expect(caught).toBeInstanceOf(EmailDeliveryError);
    expect(caught).not.toBeInstanceOf(PrivateGoogleUnsupportedError);
    expect((caught as EmailDeliveryError).status).toBe(422);
    expect((caught as EmailDeliveryError).code).toBe("SCHEDULE_SEND_UNAVAILABLE_ON_PRIVATE_AGENT");
    expect(mocks.apiFetch).not.toHaveBeenCalled();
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
});
