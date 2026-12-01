import { beforeEach, describe, expect, it, vi } from "vitest";

const apiFetch = vi.hoisted(() => vi.fn());
const privateStatus = vi.hoisted(() => vi.fn());
const disconnectPrivate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/services/api-service", () => ({ ApiService: { apiFetch } }));
vi.mock("@/lib/services/private-google-connections", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/services/private-google-connections")>()),
  privateGoogleStatus: privateStatus,
  disconnectPrivateGoogle: disconnectPrivate,
}));

import { GoogleCalendarService } from "@/lib/services/google-calendar-service";

const shared = (body: object) => Response.json({ connected: false, status: "disconnected", accounts: [], ...body });

describe("Calendar when this owner's Google custody is the private agent", () => {
  beforeEach(() => {
    apiFetch.mockReset();
    privateStatus.mockReset();
    disconnectPrivate.mockReset();
  });

  it("reads and disconnects through the private agent once the hub says it holds no credential", async () => {
    apiFetch.mockResolvedValue(shared({ private_agent_required: true }));
    privateStatus.mockResolvedValue({ connectorId: "calendar", status: "connected", accessLevel: "manage", capabilities: { read: true, manage: true } });
    const status = await GoogleCalendarService.status("token", "custody-owner");
    expect(status).toMatchObject({ connected: true, status: "connected", access_level: "manage", private_agent_required: true });
    // Later reads stay with the agent without asking the hub again.
    privateStatus.mockResolvedValue({ connectorId: "calendar", status: "absent", accessLevel: null, capabilities: { read: false, manage: false } });
    await GoogleCalendarService.disconnect("token", "custody-owner");
    expect(disconnectPrivate).toHaveBeenCalledWith("calendar");
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });

  it("keeps the shared connection for an owner whose Google the hub holds", async () => {
    apiFetch.mockResolvedValue(shared({ connected: true, status: "connected" }));
    const status = await GoogleCalendarService.status("token", "shared-owner");
    expect(status).toMatchObject({ connected: true });
    expect(status.private_agent_required).toBeUndefined();
    expect(privateStatus).not.toHaveBeenCalled();
  });
});
