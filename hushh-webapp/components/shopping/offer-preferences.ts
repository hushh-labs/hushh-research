import { PersonalKnowledgeModelService } from "@/lib/services/personal-knowledge-model-service";
import { PkmWriteCoordinator } from "@/lib/services/pkm-write-coordinator";
import {
  snapshotVaultSessionEpoch,
  isVaultSessionEpochCurrent,
} from "@/lib/vault/session-epoch";
import type { SharingPlan } from "./sharing-plan";

const domain = "card_offer_preferences";
type Session = { userId: string; vaultKey: string; vaultOwnerToken: string };
type Preferences = { saved: string[]; plan?: SharingPlan };
function unpack(blob: Record<string, unknown> | null): Preferences {
  const values = blob?._private as Partial<Preferences> | undefined;
  return {
    saved: Array.isArray(values?.saved)
      ? values.saved.filter((x): x is string => typeof x === "string")
      : [],
    plan:
      values?.plan &&
      Array.isArray(values.plan.fields) &&
      values.plan.fields.every((x) => typeof x === "string") &&
      Number.isSafeInteger(values.plan.askingCents)
        ? values.plan
        : undefined,
  };
}
export async function readPreferences(session: Session) {
  return unpack(
    await PersonalKnowledgeModelService.loadDomainData({ ...session, domain }),
  );
}
export async function changePreferences(
  session: Session,
  edit: (value: Preferences) => Preferences,
) {
  const epoch = snapshotVaultSessionEpoch();
  let next: Preferences | undefined;
  const result = await PkmWriteCoordinator.saveMergedDomain({
    ...session,
    domain,
    confirmation: {
      confirmedByUser: true,
      source: "shopping_card_preferences",
      surface: "web",
    },
    beforeEffect: async () => {
      if (!isVaultSessionEpochCurrent(epoch))
        throw new Error("Vault session changed");
    },
    mayPublish: () => isVaultSessionEpochCurrent(epoch),
    build: ({ currentDomainData }) => {
      next = edit(unpack(currentDomainData));
      return {
        domainData: {
          ...currentDomainData,
          _private: { ...(currentDomainData._private as object), ...next },
        },
        summary: {},
      };
    },
  });
  if (!result.success || !next || !isVaultSessionEpochCurrent(epoch))
    throw new Error("Private preference update unavailable");
  return next;
}
