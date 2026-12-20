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

  it("raises a typed EmailDeliveryError instead of PrivateGoogleUnsupportedError on revealEphemeralCode", async () => {
    const caught = await EmailDeliveryService.revealEphemeralCode({
      ...AUTH,
      revealRef: "otp_ref_123",
    }).catch((err: unknown) => err);

    expect(caught).toBeInstanceOf(EmailDeliveryError);
    expect(caught).not.toBeInstanceOf(PrivateGoogleUnsupportedError);
    expect((caught as EmailDeliveryError).status).toBe(422);
    expect((caught as EmailDeliveryError).code).toBe("EPHEMERAL_CODE_UNAVAILABLE_ON_PRIVATE_AGENT");
    expect(mocks.apiFetch).not.toHaveBeenCalled();
  });
});
