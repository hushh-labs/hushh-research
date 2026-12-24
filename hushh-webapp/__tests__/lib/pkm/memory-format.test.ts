import { beforeEach, describe, expect, it, vi } from "vitest";

const status = vi.hoisted(() => vi.fn());
const vault = vi.hoisted(() => ({ epoch: 1 }));
vi.mock("@/lib/services/api-service", () => ({ ApiService: { getPersonalAgentStatusForRouting: status } }));
vi.mock("@/lib/vault/session-epoch", () => ({ snapshotVaultSessionEpoch: () => vault.epoch }));

import {
  clearStickyMemoryV2,
  noteStoredMemoryV2,
  peekMemoryFormat,
  resolveMemoryFormat,
  resolveMemoryFormatForSaving,
} from "@/lib/pkm/memory-format";

const sandbox = { hostingMode: "hussh_pods", deploymentTarget: "ace" };

beforeEach(() => { status.mockReset(); vault.epoch += 1; });

describe("which memory an owner uses", () => {
  it("is the one memory.md only in the Confidential Sandbox", async () => {
    status.mockResolvedValueOnce(sandbox);
    expect(await resolveMemoryFormat("owner")).toBe("v2");
    expect(peekMemoryFormat("owner")).toBe("v2");
    expect(await resolveMemoryFormat("owner")).toBe("v2");
    expect(status).toHaveBeenCalledOnce();
    vault.epoch += 1;
    status.mockResolvedValueOnce({ hostingMode: "byoc", deploymentTarget: "gcp" });
    expect(await resolveMemoryFormat("owner")).toBe("v1");
  });

  it("asks again after an unfinished setup or a failed lookup", async () => {
    status.mockRejectedValueOnce(new Error("offline"));
    expect(await resolveMemoryFormat("owner")).toBe("v1");
    status.mockResolvedValueOnce({ hostingMode: "pending", deploymentTarget: null });
    expect(await resolveMemoryFormat("owner")).toBe("v1");
    expect(peekMemoryFormat("owner")).toBeNull();
    status.mockResolvedValueOnce(sandbox);
    expect(await resolveMemoryFormat("owner")).toBe("v2");
  });

  it("trusts a stored document over a failed lookup, for this unlock only", async () => {
    let fail!: (error: Error) => void;
    status.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; }));
    const asked = resolveMemoryFormat("owner");
    await vi.waitFor(() => expect(status).toHaveBeenCalled());
    noteStoredMemoryV2("owner");
    fail(new Error("offline"));
    expect(await asked).toBe("v2");
    expect(await resolveMemoryFormat("owner")).toBe("v2");
    vault.epoch += 1;
    expect(peekMemoryFormat("owner")).toBeNull();
  });

  it("tells chat saves to wait only when the lookup itself failed", async () => {
    status.mockRejectedValueOnce(new Error("offline"));
    expect(await resolveMemoryFormatForSaving("owner")).toBeNull();
    status.mockResolvedValueOnce({ hostingMode: "pending", deploymentTarget: null });
    expect(await resolveMemoryFormatForSaving("owner")).toBe("v1");
    status.mockResolvedValueOnce({ hostingMode: "byoc", deploymentTarget: "gcp" });
    expect(await resolveMemoryFormatForSaving("owner")).toBe("v1");
  });

  it("keeps v2 sticky across transient pod-restart errors after ACE settlement or stored v2 observation", async () => {
    clearStickyMemoryV2("sticky-owner");
    status.mockResolvedValueOnce(sandbox);
    expect(await resolveMemoryFormat("sticky-owner")).toBe("v2");

    // Simulate a new unlock epoch while the pod is restarting and status lookup fails.
    vault.epoch += 1;
    status.mockRejectedValueOnce(new Error("503 pod restarting"));
    expect(await resolveMemoryFormat("sticky-owner")).toBe("v2");

    // Authoritative BYOC settlement clears sticky v2 cleanly.
    vault.epoch += 1;
    status.mockResolvedValueOnce({ hostingMode: "byoc", deploymentTarget: "gcp" });
    expect(await resolveMemoryFormat("sticky-owner")).toBe("v1");
    vault.epoch += 1;
    status.mockRejectedValueOnce(new Error("offline"));
    expect(await resolveMemoryFormat("sticky-owner")).toBe("v1");
  });
});
