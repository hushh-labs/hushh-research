import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  isPrivate: vi.fn(),
  privateMailTasks: vi.fn(),
  apiFetch: vi.fn(),
}));

vi.mock("@/lib/one/connector-custody", () => ({
  hasPrivateConnectorCustody: vi.fn(() => false),
  ownerUsesPrivateConnectorCustody: mocks.isPrivate,
  rememberPrivateConnectorCustody: vi.fn(),
}));

vi.mock("@/lib/services/private-google-task-sources", async () => {
  const actual = await vi.importActual<typeof import("@/lib/services/private-google-task-sources")>(
    "@/lib/services/private-google-task-sources",
  );
  return {
    ...actual,
    privateMailTasks: mocks.privateMailTasks,
  };
});

vi.mock("@/lib/services/api-service", () => ({
  ApiService: { apiFetch: mocks.apiFetch },
}));

import { inboxSummary } from "@/lib/feed/for-you";
import { GmailReceiptsService } from "@/lib/services/gmail-receipts-service";
import { PrivateMailConnectionRequiredError } from "@/lib/services/private-google-task-sources";

describe("GmailReceiptsService.listNudges for Private Sandbox owners", () => {
  beforeEach(() => {
    mocks.isPrivate.mockReset().mockResolvedValue(true);
    mocks.privateMailTasks.mockReset();
    mocks.apiFetch.mockReset();
  });

  // Guards that Private Sandbox owners read Gmail reply nudges through the sandbox route so the Feed Inbox card can appear.
  it("reads reply nudges through privateMailTasks without touching the shared hub", async () => {
    mocks.privateMailTasks.mockResolvedValue({
      items: [
        { key: "a".repeat(64), title: "Reply to Priya: Re: Contract draft" },
        { key: "b".repeat(64), title: "Reply: Quarterly update" },
      ],
      complete: true,
      scope: "recent_threads",
    });

    const response = await GmailReceiptsService.listNudges({
      idToken: "id-tok",
      vaultOwnerToken: "vault-tok",
      userId: "owner-1",
      limit: 10,
    });

    expect(mocks.apiFetch).not.toHaveBeenCalled();
    expect(mocks.privateMailTasks).toHaveBeenCalledTimes(1);
    expect(inboxSummary(response.nudges)).toEqual({
      count: 2,
      lines: [
        { id: "a".repeat(64), from: "Priya", subject: "Re: Contract draft" },
        { id: "b".repeat(64), from: "Someone", subject: "Quarterly update" },
      ],
    });
  });

  // Guards that a disconnected sandbox mailbox returns empty nudges cleanly instead of refusing or failing.
  it("returns empty nudges cleanly when the sandbox mailbox is not connected", async () => {
    mocks.privateMailTasks.mockRejectedValue(new PrivateMailConnectionRequiredError());

    const response = await GmailReceiptsService.listNudges({
      idToken: "id-tok",
      vaultOwnerToken: "vault-tok",
      userId: "owner-1",
      limit: 10,
    });

    expect(mocks.apiFetch).not.toHaveBeenCalled();
    expect(response.nudges).toEqual([]);
  });
});
