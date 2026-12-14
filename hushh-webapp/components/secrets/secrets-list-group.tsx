"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { MoreHorizontal, Plus, Search } from "@/components/icons";
import { IdentityDocumentsFilingCard } from "./identity-documents-filing-card";
import { SecretItemsPanel } from "./secret-items-panel";
import { useSecretsListModel, type SecretsListModel } from "./use-secrets-list-model";
import { WebsiteLoginsWorkspace } from "./website-logins-workspace";
import { VaultWalletCardsSection } from "./vault-wallet-cards-section";
import {
  VaultManualSecretDialog,
  type ManualSecretDraft,
} from "./vault-manual-secret-dialog";
import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useAuth } from "@/hooks/use-auth";
import { morphyToast } from "@/lib/morphy-ux/morphy";
import { SegmentedTabs } from "@/lib/morphy-ux/ui/segmented-tabs";
import { SECRET_OFFER_ROUTES } from "@/lib/pkm/secret-offer-handoff";
import { SecretsVaultService } from "@/lib/pkm/secrets-vault-service";
import {
  normalizeVaultGovernance,
  vaultCategoryForSecretKind,
  type VaultItemGovernance,
} from "@/lib/pkm/vault-governance";
import { useVault } from "@/lib/vault/vault-context";

type SecretsSectionTab = "all" | "logins" | "cards" | "keys";

/** The Profile owner retains one feature model above renderer admission. */
export function SecretsListGroup({
  onUnlock,
  model,
}: {
  onUnlock: () => void;
  model?: SecretsListModel;
}) {
  const [section, setSection] = useState<SecretsSectionTab>("all");
  return model ? (
    <SecretsListBody
      onUnlock={onUnlock}
      model={model}
      section={section}
      onSectionChange={setSection}
    />
  ) : (
    <OwnedSecretsList
      onUnlock={onUnlock}
      section={section}
      onSectionChange={setSection}
    />
  );
}

function OwnedSecretsList({
  onUnlock,
  section,
  onSectionChange,
}: {
  onUnlock: () => void;
  section: SecretsSectionTab;
  onSectionChange: (next: SecretsSectionTab) => void;
}) {
  const model = useSecretsListModel({
    active: section === "all" || section === "keys",
    native: false,
    current: () => true,
  });
  return (
    <SecretsListBody
      onUnlock={onUnlock}
      model={model}
      section={section}
      onSectionChange={onSectionChange}
    />
  );
}

function SecretsListBody({
  onUnlock,
  model,
  section,
  onSectionChange,
}: {
  onUnlock: () => void;
  model: SecretsListModel;
  section: SecretsSectionTab;
  onSectionChange: (next: SecretsSectionTab) => void;
}) {
  const router = useRouter();
  const { userId } = useAuth();
  const { vaultKey, vaultOwnerToken } = useVault();
  const lastOutcomeRef = useRef<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [walletCount, setWalletCount] = useState(0);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editorInitial, setEditorInitial] = useState<ManualSecretDraft | null>(null);
  const [savingManual, setSavingManual] = useState(false);
  const [govBusyId, setGovBusyId] = useState<string | null>(null);

  useEffect(() => {
    if (model.outcome && model.outcome !== lastOutcomeRef.current) {
      lastOutcomeRef.current = model.outcome;
      morphyToast.info(model.outcome);
    } else if (!model.outcome) {
      lastOutcomeRef.current = null;
    }
  }, [model.outcome]);

  if (model.locked) return null;

  const trimmedQuery = searchQuery.trim().toLowerCase();
  const nonLoginSummaries = model.items.filter((secret) => !secret.websiteLogin);
  const filteredSummaries = trimmedQuery
    ? nonLoginSummaries.filter(
        (secret) =>
          secret.label.toLowerCase().includes(trimmedQuery) ||
          secret.kind.toLowerCase().includes(trimmedQuery) ||
          (secret.notes ?? "").toLowerCase().includes(trimmedQuery),
      )
    : nonLoginSummaries;
  const allowedIds = new Set(filteredSummaries.map((item) => item.id));
  const nonLoginItems = model.panelItems.filter((item) => allowedIds.has(item.id));

  const openAddSecret = () => {
    setEditorInitial(null);
    setEditorOpen(true);
  };

  const openEditSecret = async (secretId: string) => {
    if (!userId || !vaultKey || !vaultOwnerToken) return;
    const summary = model.items.find((item) => item.id === secretId);
    if (!summary) return;
    const revealed = await SecretsVaultService.revealSecret({
      userId,
      vaultKey,
      vaultOwnerToken,
      secretId,
    }).catch(() => null);
    if (!revealed) {
      morphyToast.error("Could not unlock this secret for editing.");
      return;
    }
    const category = vaultCategoryForSecretKind(summary.kind, false);
    setEditorInitial({
      id: summary.id,
      label: summary.label,
      kind: summary.kind,
      value: revealed,
      notes: summary.notes ?? "",
      governance: normalizeVaultGovernance(summary.governance, category),
    });
    setEditorOpen(true);
  };

  const saveManualSecret = async (draft: ManualSecretDraft): Promise<boolean> => {
    if (!userId || !vaultKey || !vaultOwnerToken) return false;
    setSavingManual(true);
    try {
      const result = await SecretsVaultService.saveManualSecret(
        { userId, vaultKey, vaultOwnerToken },
        {
          id: draft.id,
          label: draft.label,
          kind: draft.kind,
          value: draft.value,
          notes: draft.notes,
          governance: draft.governance,
        },
      );
      if (!result.ok) {
        morphyToast.error("Could not save item to Vault.");
        return false;
      }
      morphyToast.info(draft.id ? "Vault item updated." : "Saved to Vault.");
      await model.refresh();
      return true;
    } catch {
      morphyToast.error("Could not save item to Vault.");
      return false;
    } finally {
      setSavingManual(false);
    }
  };

  const updateItemGovernance = async (
    secretId: string,
    patch: Partial<VaultItemGovernance>,
  ) => {
    if (!userId || !vaultKey || !vaultOwnerToken || govBusyId) return;
    setGovBusyId(secretId);
    try {
      const ok = await SecretsVaultService.updateSecretGovernance(
        { userId, vaultKey, vaultOwnerToken },
        secretId,
        patch,
      );
      if (ok) {
        morphyToast.info("Access policy updated.");
        await model.refresh();
      } else {
        morphyToast.error("Could not update access policy.");
      }
    } finally {
      setGovBusyId(null);
    }
  };

  return (
    <div className="space-y-4" aria-label="Secrets vault" data-testid="unified-pkm-vault">
      <div className="flex items-center gap-2">
        <label className="relative flex flex-1 items-center">
          <Search
            className="pointer-events-none absolute left-3 size-4 text-muted-foreground"
            aria-hidden="true"
          />
          <input
            type="search"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder="Search logins, cards, keys, or notes…"
            aria-label="Search Vault items"
            data-testid="vault-search-input"
            className="h-10 w-full rounded-full border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] pl-9 pr-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
          />
        </label>
        <Button
          type="button"
          size="compact"
          onClick={openAddSecret}
          data-testid="vault-add-secret-button"
          aria-label="Add key or note to Vault"
        >
          <Plus className="size-3.5" aria-hidden="true" />
          Add key
        </Button>
      </div>

      <SegmentedTabs
        value={section}
        onValueChange={(next) => onSectionChange(next as SecretsSectionTab)}
        ariaLabel="Secrets sections"
        options={[
          { value: "all", label: "All" },
          { value: "logins", label: "Logins" },
          {
            value: "cards",
            label: "Cards",
            ...(walletCount > 0 ? { badge: walletCount } : {}),
          },
          {
            value: "keys",
            label: "Keys & IDs",
            ...(nonLoginSummaries.length > 0 ? { badge: nonLoginSummaries.length } : {}),
          },
        ]}
      />

      {section === "all" || section === "logins" ? (
        <WebsiteLoginsWorkspace searchQuery={searchQuery} />
      ) : null}

      {section === "all" || section === "cards" ? (
        <VaultWalletCardsSection
          searchQuery={searchQuery}
          onCountChange={setWalletCount}
        />
      ) : null}

      {section === "all" || section === "keys" ? (
        <div className="space-y-4">
          {model.failed ? (
            <div className="flex items-center justify-between gap-3 px-1 text-xs text-muted-foreground">
              <span>Saved keys could not be refreshed.</span>
              <Button variant="ghost" size="compact" onClick={() => void model.refresh()}>
                Reload
              </Button>
            </div>
          ) : null}
          <IdentityDocumentsFilingCard model={model} />
          <SecretItemsPanel
            testId="profile-secrets-list"
            title="Keys, IDs, and secure notes"
            description="API keys, ID numbers, and private notes encrypted under your vault key. Values decrypt only here and auto-hide after 45s."
            items={nonLoginItems}
            revealed={model.revealed}
            locked={model.locked}
            busyId={model.busyId}
            onReveal={(id) => void model.reveal(id)}
            onHide={model.hide}
            onUnlock={onUnlock}
            onOffer={(item) => {
              const target = model.offer(item.id);
              if (target && target !== "kyc_identity_documents") {
                router.push(SECRET_OFFER_ROUTES[target]);
              }
            }}
            onRemove={(item) => model.askRemove(item.id)}
          />
          {filteredSummaries.length > 0 ? (
            <SettingsGroup
              title="Access & sharing policies"
              separatorInset
              testId="vault-keys-governance-group"
            >
              {filteredSummaries.map((item) => {
                const category = vaultCategoryForSecretKind(item.kind, false);
                const gov = normalizeVaultGovernance(item.governance, category);
                return (
                  <SettingsRow
                    key={item.id}
                    title={item.label}
                    description={[
                      gov.agentAccess === "blind_broker_only"
                        ? "Agent: Blind Broker"
                        : "Agent: Vault-only",
                      gov.shareable ? "Consent sharing: Opt-in" : "Private",
                    ].join(" · ")}
                    trailing={
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button
                            type="button"
                            variant="ghost"
                            size="compact"
                            className="px-2"
                            disabled={govBusyId === item.id}
                            aria-label={`Manage ${item.label}`}
                          >
                            <MoreHorizontal className="size-4" aria-hidden="true" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem onSelect={() => void openEditSecret(item.id)}>
                            Edit value or note
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            onSelect={() => {
                              void updateItemGovernance(item.id, {
                                agentAccess:
                                  gov.agentAccess === "blind_broker_only"
                                    ? "never"
                                    : "blind_broker_only",
                              });
                            }}
                          >
                            {gov.agentAccess === "blind_broker_only"
                              ? "Set to Vault-only (never)"
                              : "Allow Blind Broker access"}
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            onSelect={() => {
                              void updateItemGovernance(item.id, {
                                shareable: !gov.shareable,
                              });
                            }}
                          >
                            {gov.shareable
                              ? "Turn off Consent sharing"
                              : "Allow revocable Consent sharing"}
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    }
                  />
                );
              })}
            </SettingsGroup>
          ) : null}
        </div>
      ) : null}

      <VaultManualSecretDialog
        open={editorOpen}
        initial={editorInitial}
        busy={savingManual}
        onOpenChange={setEditorOpen}
        onSave={saveManualSecret}
      />

      <AlertDialog
        open={Boolean(model.target)}
        onOpenChange={(open) => {
          if (!open && !model.pending) model.askRemove(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove from Secrets?</AlertDialogTitle>
            <AlertDialogDescription>
              {model.target
                ? `${model.target.label} will be permanently deleted from your encrypted Vault.`
                : "This secret will be permanently deleted from your encrypted Vault."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={model.pending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={model.pending}
              onClick={() => void model.remove()}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
