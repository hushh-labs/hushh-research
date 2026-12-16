import { describe, expect, it, vi } from "vitest";
import { ApiService } from "@/lib/services/api-service";
import {
  disconnectPrivateGoogleAccount, privateGoogleAccounts, privateMailAccounts,
} from "@/lib/services/private-google-connections";

vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest: vi.fn() } }));

const local = {
  accountId: "a".repeat(32), credentialId: "12345678-1234-4abc-8abc-123456789abc",
  provider: "google", status: "connected", isDefault: true, email: "primary@example.test",
  capabilities: { read: true, manage: true },
};
const hub = { ...local, custody: "hub", credentialId: null };
const legacy = "hub-calendar:default:0123456789abcdef";
const serve = (...accounts: unknown[]) => vi.mocked(ApiService.ownerPodRequest)
  .mockResolvedValueOnce(Response.json({ accounts }));

describe("owner Google account inventory", () => {
  it("reads both hosted Calendar generations without accepting a broker reference for deletion", async () => {
    serve({ ...local, credentialId: legacy });
    serve(hub);
    const first = await privateGoogleAccounts("calendar");
    expect(first).toMatchObject([hub]);
    expect(await privateGoogleAccounts("calendar")).toEqual(first);
    await expect(disconnectPrivateGoogleAccount("calendar", local.accountId, legacy)).rejects.toThrow("Unsupported");
    expect(ApiService.ownerPodRequest).toHaveBeenCalledTimes(2);
  });

  it.each([
    [{ ...hub, credentialId: local.credentialId }], [{ ...hub, isDefault: false }],
    [{ ...local, credentialId: null }], [{ ...local, credentialId: "hub-drive:1" }],
    [{ ...local, credentialId: "hub-calendar:default:reauth" }],
    [{ ...local, credentialId: legacy + ":extra" }],
    [hub, { ...local, accountId: "b".repeat(32), isDefault: false }],
  ])("rejects malformed or ambiguous inventory %#", async (...rows) => {
    serve(...rows);
    await expect(privateGoogleAccounts("calendar")).rejects.toThrow("Unsupported");
  });

  it("drops stale capabilities on reauth and never supplies hosted grants to local mailbox operations", async () => {
    serve({ ...local, credentialId: "hub-calendar:default:reauth", status: "needs_reauth" });
    expect(await privateGoogleAccounts("calendar")).toMatchObject([{
      custody: "hub", credentialId: null, capabilities: { read: false, manage: false },
    }]);
    serve(hub);
    await expect(privateMailAccounts()).rejects.toThrow("private agent");
    serve(local);
    expect(await privateMailAccounts()).toMatchObject([local]);
  });
});
