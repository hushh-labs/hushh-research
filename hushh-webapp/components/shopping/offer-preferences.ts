import { PersonalKnowledgeModelService } from "@/lib/services/personal-knowledge-model-service";
import { PkmWriteCoordinator } from "@/lib/services/pkm-write-coordinator";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

export type ShoppingSession = { userId: string; vaultKey: string; vaultOwnerToken: string };
type Change = { action: "saved" | "cleared"; at: string };
export type ShoppingPreference = { preference: string; activity: Change[] };
const domain = "card_offer_preferences";
function unpack(data: Record<string, unknown> | null): ShoppingPreference {
  const current = data?._private as Partial<ShoppingPreference> | null;
  return {
    preference: typeof current?.preference === "string" ? current.preference : "",
    activity: Array.isArray(current?.activity) ? current.activity.slice(0, 20).filter(row =>
      row && ["saved", "cleared"].includes(row.action) && Number.isFinite(Date.parse(row.at))) : [],
  };
}
export async function readPreference(session: ShoppingSession) {
  return unpack(await PersonalKnowledgeModelService.loadDomainData({ ...session, domain }));
}
export async function savePreference(session: ShoppingSession, input: string) {
  const preference = input.trim();
  if (preference.length > 160) throw new Error("Preference is too long");
  const epoch = snapshotVaultSessionEpoch();
  const current = () => isVaultSessionEpochCurrent(epoch);
  let next: ShoppingPreference | undefined;
  const result = await PkmWriteCoordinator.saveMergedDomain({
    ...session, domain,
    confirmation: { confirmedByUser: true, source: "shopping_card_preferences", surface: "web" },
    beforeEffect: async () => { if (!current()) throw new Error("Vault session changed"); },
    mayPublish: current,
    build: ({ currentDomainData }) => {
      const previous = unpack(currentDomainData);
      const activity: Change[] = previous.preference === preference ? previous.activity : [
        { action: preference ? "saved" : "cleared", at: new Date().toISOString() }, ...previous.activity.slice(0, 19),
      ];
      next = { preference, activity };
      return { unchanged: previous.preference === preference, domainData: { ...currentDomainData, _private: { ...currentDomainData._private as object, ...next } }, summary: {} };
    },
  });
  if (!result.success || !next || !current()) throw new Error("Could not save preference");
  return next;
}
