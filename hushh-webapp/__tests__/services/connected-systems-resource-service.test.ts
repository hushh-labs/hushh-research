import { beforeEach, describe, expect, it, vi } from "vitest";

import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { ConnectedSystemsResourceService } from "@/lib/services/connected-systems-resource-service";
import { ConnectedSystemsService } from "@/lib/services/connected-systems-service";
import { CacheService } from "@/lib/services/cache-service";
import { DeviceResourceCacheService } from "@/lib/services/device-resource-cache-service";

vi.mock("@/lib/services/connected-systems-service", () => ({
  ConnectedSystemsService: {
    getRegistry: vi.fn(),
    getSchema: vi.fn(),
    listRecordBindingStatuses: vi.fn(),
  },
}));

vi.mock("@/lib/services/device-resource-cache-service", () => ({
  DeviceResourceCacheService: {
    read: vi.fn(),
    write: vi.fn(),
  },
}));

describe("ConnectedSystemsResourceService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ConnectedSystemsResourceService.clearProtected("user-1");
    CacheService.getInstance().clear();
  });

  it("keeps registry and schema in memory only and retires late reads at lock", async () => {
    const params = { userId: "user-1", authToken: "auth-token" };
    const schema = { ...params, systemId: "crm-1", objectType: "Person", configurationRevision: 4, vaultOwnerToken: "owner-token" };
    const registry = { registryRevision: 3, systems: [] };
    const fields = {
      systemId: schema.systemId, target: "CRM", objectType: schema.objectType,
      supportedFields: ["Email"], schemaMappingStatus: "ready",
    };
    vi.mocked(ConnectedSystemsService.getRegistry).mockResolvedValue(registry);
    vi.mocked(ConnectedSystemsService.getSchema).mockResolvedValue(fields);
    await expect(ConnectedSystemsResourceService.hydrateRegistry(params.userId)).resolves.toBeNull();
    await ConnectedSystemsResourceService.loadRegistry(params);
    await ConnectedSystemsResourceService.loadSchema(schema);
    await expect(ConnectedSystemsResourceService.hydrateRegistry(params.userId)).resolves.toEqual(registry);
    await expect(ConnectedSystemsResourceService.hydrateSchema(schema)).resolves.toEqual(fields);

    const pending = ConnectedSystemsResourceService.loadRegistry(params);
    const pendingSchema = ConnectedSystemsResourceService.loadSchema(schema);
    advanceVaultSessionEpoch();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await expect(pendingSchema).rejects.toMatchObject({ name: "AbortError" });
    await expect(ConnectedSystemsResourceService.hydrateRegistry(params.userId)).resolves.toBeNull();
    await expect(ConnectedSystemsResourceService.hydrateSchema(schema)).resolves.toBeNull();
    expect(DeviceResourceCacheService.read).not.toHaveBeenCalled();
    expect(DeviceResourceCacheService.write).not.toHaveBeenCalled();
  });

  it("keeps binding status memory-only and clears it on vault lock", async () => {
    vi.mocked(ConnectedSystemsService.listRecordBindingStatuses).mockResolvedValue({
      bindings: [{ systemId: "crm-1", objectType: "Person", status: "active" }],
    });
    await ConnectedSystemsResourceService.warmBindingStatuses({
      userId: "user-1",
      vaultOwnerToken: "owner-token",
    });
    expect(ConnectedSystemsResourceService.getBindingStatuses("user-1")).toHaveLength(1);
    expect(DeviceResourceCacheService.write).not.toHaveBeenCalled();

    ConnectedSystemsResourceService.clearProtected("user-1");
    expect(ConnectedSystemsResourceService.getBindingStatuses("user-1")).toEqual([]);
  });

  it("keeps a loaded CRM record in protected L1 with refresh metadata", () => {
    const record = { systemId: "crm-1", records: [{ Id: "record-1" }] };
    ConnectedSystemsResourceService.rememberLiveRecord("user-1", "crm-1", record);

    expect(
      ConnectedSystemsResourceService.getLiveRecordSnapshot("user-1", "crm-1"),
    ).toEqual({ record, cachedAt: expect.any(Number) });
    expect(DeviceResourceCacheService.write).not.toHaveBeenCalled();

    ConnectedSystemsResourceService.clearProtected("user-1");
    expect(
      ConnectedSystemsResourceService.getLiveRecordSnapshot("user-1", "crm-1"),
    ).toBeNull();
  });

  it("removes only the recovered CRM record and updates its list status", async () => {
    vi.mocked(ConnectedSystemsService.listRecordBindingStatuses).mockResolvedValue({
      bindings: [
        { systemId: "crm-1", objectType: "Person", status: "active" },
        { systemId: "crm-2", objectType: "Contact", status: "active" },
      ],
    });
    await ConnectedSystemsResourceService.warmBindingStatuses({
      userId: "user-1",
      vaultOwnerToken: "owner-token",
    });
    ConnectedSystemsResourceService.rememberLiveRecord("user-1", "crm-1", {
      systemId: "crm-1",
      target: "CRM 1",
      objectType: "Person",
      resultClass: "succeeded",
      records: [],
    });
    ConnectedSystemsResourceService.rememberLiveRecord("user-1", "crm-2", {
      systemId: "crm-2",
      target: "CRM 2",
      objectType: "Contact",
      resultClass: "succeeded",
      records: [],
    });

    ConnectedSystemsResourceService.forgetLiveRecord("user-1", "crm-1");
    ConnectedSystemsResourceService.rememberBindingStatus("user-1", {
      systemId: "crm-1",
      objectType: "Person",
      status: "unbound",
    });

    expect(
      ConnectedSystemsResourceService.getLiveRecord("user-1", "crm-1"),
    ).toBeNull();
    expect(
      ConnectedSystemsResourceService.getLiveRecord("user-1", "crm-2"),
    ).not.toBeNull();
    expect(
      ConnectedSystemsResourceService.getBindingStatuses("user-1"),
    ).toEqual([
      { systemId: "crm-2", objectType: "Contact", status: "active" },
      { systemId: "crm-1", objectType: "Person", status: "unbound" },
    ]);
  });
});
