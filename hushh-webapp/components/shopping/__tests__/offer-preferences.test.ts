import { beforeEach, expect, it, vi } from "vitest";
import { savePreference } from "../offer-preferences";

const io = vi.hoisted(() => ({ write: vi.fn(), epoch: 1 }));
vi.mock("@/lib/services/personal-knowledge-model-service", () => ({ PersonalKnowledgeModelService: {} }));
vi.mock("@/lib/services/pkm-write-coordinator", () => ({ PkmWriteCoordinator: {saveMergedDomain: io.write} }));
vi.mock("@/lib/vault/session-epoch", () => ({
  snapshotVaultSessionEpoch: () => io.epoch,
  isVaultSessionEpochCurrent: (epoch: number) => io.epoch === epoch,
}));
const session = { userId: "owner", vaultKey: "test-key", vaultOwnerToken: "test-grant" };
beforeEach(() => { io.write.mockReset(); io.epoch = 1; });

it("keeps saved preferences and their bounded activity inside the confirmed private domain", async () => {
  const previous = Array.from({length:20}, () => ({action:"saved", at:"2026-01-01T00:00:00Z"}));
  io.write.mockImplementation(async opts => {
    expect(opts.confirmation).toEqual({confirmedByUser:true,source:"shopping_card_preferences",surface:"web"});
    const plan = opts.build({currentDomainData:{legacy:"value",_private:{plan:"legacy",preference:"old",activity:previous}}});
    expect(plan.domainData.legacy).toBe("value");
    expect(plan.domainData._private.plan).toBe("legacy");
    expect(plan.summary).toEqual({});
    expect(plan.domainData._private.activity).toHaveLength(20);
    expect(plan.domainData._private.activity[0]).toEqual({action:"cleared",at:expect.any(String)});
    await opts.beforeEffect();
    return {success:true};
  });
  expect((await savePreference(session, "")).preference).toBe("");
});
it("refuses a queued preference write when the originating vault is locked", async () => {
  io.write.mockImplementation(async opts => {
    io.epoch += 1;
    expect(opts.mayPublish()).toBe(false);
    await opts.beforeEffect();
  });
  await expect(savePreference(session, "Compact products")).rejects.toThrow("Vault session changed");
});
