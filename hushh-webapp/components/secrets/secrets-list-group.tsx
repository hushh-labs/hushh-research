"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { flushSync } from "react-dom";
import { Plus, Search } from "@/components/icons";
import { IdentityDocumentsFilingCard } from "./identity-documents-filing-card";
import { SecretItemsPanel } from "./secret-items-panel";
import { useSecretsListModel, type SecretsListModel } from "./use-secrets-list-model";
import { useWebsiteLogins } from "./use-website-logins";
import { WebsiteLoginsList, type WebsiteLoginsHandle } from "./website-logins-workspace";
import { VaultWalletCardsSection } from "./vault-wallet-cards-section";
import { VaultSharedLoginsSection } from "./login-cards/vault-shared-logins-section";
import {
  VaultManualSecretDialog,
  type ManualSecretDraft,
} from "./vault-manual-secret-dialog";
import { TopBarRouteExtension } from "@/components/app-ui/top-bar-route-extension";
import { TopShellTabs } from "@/components/app-ui/top-shell-tabs";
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
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { SegmentedTabs } from "@hushh/morphy/ui/segmented-tabs";
import { SWIPE_PANEL_GAP, SwipeViews } from "@hushh/morphy/ui/swipe-views";
import {
  buildOneVaultRoute,
  ROUTES,
  type OneVaultTab,
} from "@/lib/navigation/routes";
import { SECRET_OFFER_ROUTES } from "@/lib/pkm/secret-offer-handoff";
import { SecretsVaultService } from "@/lib/pkm/secrets-vault-service";
import {
  normalizeVaultGovernance,
  vaultCategoryForSecretKind,
  type VaultItemGovernance,
} from "@/lib/pkm/vault-governance";
import { cn } from "@/lib/utils";
import { useVault } from "@/lib/vault/vault-context";

export type SecretsSectionTab = OneVaultTab;

/** Vault filters and menus stay small beside a mouse and reach 44px on phones and touch screens. */
const vaultTouchTarget = "max-md:min-h-11 [@media(pointer:coarse)]:min-h-11";
const vaultTouchMenu =
  "max-md:[&_[data-slot=dropdown-menu-item]]:min-h-11 [@media(pointer:coarse)]:[&_[data-slot=dropdown-menu-item]]:min-h-11";

const filterLabels = { all: "All", logins: "Logins", cards: "Cards", keys: "Keys & IDs" };

function parseVaultTab(value: string | null | undefined): SecretsSectionTab {
  if (value === "logins" || value === "cards" || value === "keys" || value === "all") {
    return value;
  }
  return "all";
}

export interface SecretsListGroupProps {
  onUnlock?: () => void;
  model?: SecretsListModel;
  syncWithUrl?: boolean;
  useTopBarExtension?: boolean;
  /**
   * Filter one searchable list locally when the host owns the tab strip.
   */
  singleList?: boolean;
}

/** The Vault & Secrets surface supports both URL-backed `/one/vault` and standalone tests. */
export function SecretsListGroup({
  onUnlock,
  model,
  syncWithUrl = false,
  useTopBarExtension = false,
  singleList = false,
}: SecretsListGroupProps) {
  if (syncWithUrl) {
    return (
      <UrlSyncedSecretsListGroup
        onUnlock={onUnlock}
        model={model}
        useTopBarExtension={useTopBarExtension}
      />
    );
  }
  return (
    <LocalSecretsListGroup
      onUnlock={onUnlock}
      model={model}
      useTopBarExtension={useTopBarExtension}
      singleList={singleList}
    />
  );
}

function LocalSecretsListGroup({
  onUnlock,
  model,
  useTopBarExtension,
  singleList,
}: {
  onUnlock?: () => void;
  model?: SecretsListModel;
  useTopBarExtension: boolean;
  singleList: boolean;
}) {
  const [section, setSection] = useState<SecretsSectionTab>("all");
  return model ? (
    <SecretsListBody
      onUnlock={onUnlock}
      model={model}
      section={section}
      onSectionChange={setSection}
      useTopBarExtension={useTopBarExtension}
      singleList={singleList}
    />
  ) : (
    <OwnedSecretsList
      onUnlock={onUnlock}
      section={section}
      onSectionChange={setSection}
      useTopBarExtension={useTopBarExtension}
      singleList={singleList}
    />
  );
}

function UrlSyncedSecretsListGroup({
  onUnlock,
  model,
  useTopBarExtension,
}: {
  onUnlock?: () => void;
  model?: SecretsListModel;
  useTopBarExtension: boolean;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const urlTab = parseVaultTab(searchParams?.get("tab"));
  const [section, setSection] = useState<SecretsSectionTab>(urlTab);
  const lastUrlTabRef = useRef<SecretsSectionTab>(urlTab);

  useEffect(() => {
    if (lastUrlTabRef.current === urlTab) return;
    lastUrlTabRef.current = urlTab;
    setSection(urlTab);
  }, [urlTab]);

  const handleSectionChange = useCallback(
    (next: SecretsSectionTab) => {
      setSection(next);
      lastUrlTabRef.current = next;
      const params = new URLSearchParams(searchParams?.toString() ?? "");
      if (next === "all") {
        params.delete("tab");
      } else {
        params.set("tab", next);
      }
      const query = params.toString();
      const nextHref = query ? `${ROUTES.ONE_VAULT}?${query}` : buildOneVaultRoute("all");
      router.replace(nextHref, { scroll: false });
    },
    [router, searchParams],
  );

  return model ? (
    <SecretsListBody
      onUnlock={onUnlock}
      model={model}
      section={section}
      onSectionChange={handleSectionChange}
      useTopBarExtension={useTopBarExtension}
    />
  ) : (
    <OwnedSecretsList
      onUnlock={onUnlock}
      section={section}
      onSectionChange={handleSectionChange}
      useTopBarExtension={useTopBarExtension}
    />
  );
}

function OwnedSecretsList({
  onUnlock,
  section,
  onSectionChange,
  useTopBarExtension,
  singleList = false,
}: {
  onUnlock?: () => void;
  section: SecretsSectionTab;
  onSectionChange: (next: SecretsSectionTab) => void;
  useTopBarExtension: boolean;
  singleList?: boolean;
}) {
  const model = useSecretsListModel({
    active: true,
    native: false,
    current: () => true,
  });
  return (
    <SecretsListBody
      key={model.lifetime.id}
      onUnlock={onUnlock}
      model={model}
      section={section}
      onSectionChange={onSectionChange}
      useTopBarExtension={useTopBarExtension}
      singleList={singleList}
    />
  );
}

function SecretsListBody({
  onUnlock,
  model,
  section,
  onSectionChange,
  useTopBarExtension,
  singleList = false,
}: {
  onUnlock?: () => void;
  model: SecretsListModel;
  section: SecretsSectionTab;
  onSectionChange: (next: SecretsSectionTab) => void;
  useTopBarExtension: boolean;
  singleList?: boolean;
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

  const handleUnlock = useCallback(() => {
    if (onUnlock) {
      onUnlock();
      return;
    }
    router.push(ROUTES.PROFILE_SECURITY_VAULT);
  }, [onUnlock, router]);

  useEffect(() => {
    if (model.outcome && model.outcome !== lastOutcomeRef.current) {
      lastOutcomeRef.current = model.outcome;
      morphyToast.info(model.outcome);
    } else if (!model.outcome) {
      lastOutcomeRef.current = null;
    }
  }, [model.outcome]);

  const nonLoginSummaries = useMemo(
    () => model.items.filter((secret) => !secret.websiteLogin),
    [model.items],
  );

  const tabOptions = useMemo(
    () => [
      { value: "all" as const, label: "All", href: buildOneVaultRoute("all") },
      { value: "logins" as const, label: "Logins", href: buildOneVaultRoute("logins") },
      {
        value: "cards" as const,
        label: walletCount > 0 ? `Cards (${walletCount})` : "Cards",
        href: buildOneVaultRoute("cards"),
      },
      {
        value: "keys" as const,
        label:
          nonLoginSummaries.length > 0
            ? `Keys & IDs (${nonLoginSummaries.length})`
            : "Keys & IDs",
        compactLabel: nonLoginSummaries.length > 0 ? `Keys (${nonLoginSummaries.length})` : "Keys",
        href: buildOneVaultRoute("keys"),
      },
    ],
    [walletCount, nonLoginSummaries.length],
  );

  // Keep pending writes and reconciliation in one owner across filter changes.
  // The editor and file picker, by contrast, retire with the visible panel.
  const loginModel = useWebsiteLogins();
  const logins = useRef<WebsiteLoginsHandle>(null);
  const [loginAvailable, setLoginAvailable] = useState(false);
  const showLogins = section === "all" || section === "logins";
  const showKeys = section === "all" || section === "keys";
  const loginDisabled = loginModel.locked || loginModel.busy || loginModel.uncertain ||
    (showLogins && !loginAvailable);

  const trimmedQuery = searchQuery.trim().toLowerCase();
  const filteredSummaries = useMemo(() => trimmedQuery
    ? nonLoginSummaries.filter(
        (secret) =>
          secret.label.toLowerCase().includes(trimmedQuery) ||
          secret.kind.toLowerCase().includes(trimmedQuery) ||
          (secret.notes ?? "").toLowerCase().includes(trimmedQuery),
      )
    : nonLoginSummaries, [nonLoginSummaries, trimmedQuery]);
  const allowedIds = useMemo(
    () => new Set(filteredSummaries.map((item) => item.id)),
    [filteredSummaries],
  );
  const previousSection = useRef(section);
  const nonLoginItems = model.panelItems.filter((item) => allowedIds.has(item.id));

  // A filtered-out row no longer owns an auto-hide timer. Cancel its pending
  // decrypt as well, so returning to the category cannot expose a stale value.
  useEffect(() => {
    const changed = previousSection.current !== section;
    previousSection.current = section;
    if (model.locked) return;
    const ids = new Set(Object.keys(model.revealed));
    if (model.busyId) ids.add(model.busyId);
    for (const id of ids) {
      if (changed || !showKeys || !allowedIds.has(id)) model.hide(id);
    }
  }, [allowedIds, model, section, showKeys]);

  if (model.locked) return null;

  const openLogin = (action: keyof WebsiteLoginsHandle) => {
    // Keep the CSV picker in the original user gesture even from Cards/Keys.
    if (!showLogins) flushSync(() => onSectionChange("logins"));
    logins.current?.[action]();
  };

  const openAddSecret = () => {
    if (!showKeys) onSectionChange("keys");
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
    if (!model.current()) return;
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
        await model.refresh();
      } else {
        morphyToast.error("Could not update access policy.");
      }
    } finally {
      setGovBusyId(null);
    }
  };

  const handleTabChange = (next: SecretsSectionTab) => {
    onSectionChange(next);
  };

  const searchAndAddRow = (
    <div className="flex items-center gap-2">
      <label className="relative flex min-w-0 flex-1 items-center">
        <Search
          className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground/75"
          aria-hidden="true"
        />
        <input
          type="search"
          value={searchQuery}
          onChange={(event) => setSearchQuery(event.target.value)}
          placeholder="Search Vault"
          aria-label="Search Vault items"
          data-testid="vault-search-input"
          className="h-11 w-full rounded-[14px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-neutral-fill)] pl-9 pr-3 text-base sm:text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
        />
      </label>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" size="action" data-testid="vault-add-secret-button" aria-label="Add to Vault">
            <Plus className="size-4" aria-hidden="true" />
            Add
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className={vaultTouchMenu}>
          <DropdownMenuItem
            data-voice-control-id="website-login-add"
            aria-label="Add website login"
            disabled={loginDisabled}
            onSelect={() => openLogin("add")}
          >
            Website login
          </DropdownMenuItem>
          <DropdownMenuItem
            data-testid="vault-wallet-add-card"
            onSelect={() => router.push(ROUTES.ONE_WALLET)}
          >
            Payment card
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={openAddSecret}>Key, ID, or note</DropdownMenuItem>
          <DropdownMenuItem
            data-testid="website-login-import-csv"
            disabled={loginDisabled}
            onSelect={() => openLogin("importCsv")}
          >
            Import logins CSV
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );

  // "None yet" is only true once the saved list has loaded.
  const keysEmptyLabel = model.failed
    ? "Keys, IDs, and notes are not available right now"
    : model.loading
      ? "Loading keys, IDs, and notes"
      : trimmedQuery
        ? "No matching keys, IDs, or notes"
        : "No keys, IDs, or notes yet";

  // With no visible rows the panel already explains the failure.
  const retryBelowKeys = singleList && !nonLoginItems.length;
  const reloadKeys = model.failed ? (
    <Button
      type="button"
      variant="ghost"
      size="compact"
      className={singleList ? vaultTouchTarget : undefined}
      onClick={() => void model.refresh()}
    >
      {retryBelowKeys ? "Reload keys, IDs, and notes" : "Reload"}
    </Button>
  ) : null;

  const keysSection = (
    <div className="space-y-4">
      {model.failed && !retryBelowKeys ? (
        <div className="flex items-center justify-between gap-3 px-1 text-xs text-muted-foreground">
          <span>Saved keys could not be refreshed.</span>
          {reloadKeys}
        </div>
      ) : null}
      {!trimmedQuery && <IdentityDocumentsFilingCard compact model={model} />}
      <SecretItemsPanel
        testId="profile-secrets-list"
        title="Keys & IDs"
        vault={{
          summaries: filteredSummaries,
          busyId: govBusyId,
          onEdit: openEditSecret,
          onUpdate: updateItemGovernance,
          testId: "vault-keys-governance-group",
          emptyLabel: keysEmptyLabel,
        }}
        items={nonLoginItems}
        revealed={model.revealed}
        locked={model.locked}
        busyId={model.busyId}
        onReveal={(id) => void model.reveal(id)}
        onHide={model.hide}
        onUnlock={handleUnlock}
        onOffer={(item) => {
          const target = model.offer(item.id);
          if (target && target !== "kyc_identity_documents") {
            router.push(SECRET_OFFER_ROUTES[target]);
          }
        }}
        onRemove={(item) => model.askRemove(item.id)}
      />
      {retryBelowKeys && reloadKeys}
    </div>
  );

  const activeList = (
    <div className={singleList ? "space-y-4" : "space-y-3"} data-testid={`vault-tab-panel-${section}`}>
      {(section === "all" || section === "logins") && !trimmedQuery && <VaultSharedLoginsSection />}
      {showLogins && (
        <WebsiteLoginsList
          model={loginModel}
          compact
          ref={logins}
          onAvailabilityChange={setLoginAvailable}
          searchQuery={searchQuery}
        />
      )}
      {(section === "all" || section === "cards") && (
        <VaultWalletCardsSection compact searchQuery={searchQuery} onCountChange={setWalletCount} />
      )}
      {showKeys && keysSection}
    </div>
  );

  return (
    <div
      className="space-y-3"
      data-profile-type-scale="page"
      aria-label="Secrets vault"
      data-testid="unified-pkm-vault"
      data-top-extension-tight={useTopBarExtension ? "true" : undefined}
    >
      {singleList ? (
        <div className="space-y-2" data-testid="vault-section-switcher">
          {searchAndAddRow}
          <div role="group" aria-label="Filter Vault" className="flex flex-wrap gap-1">
            {tabOptions.map(({ value }) => (
              <Button
                key={value}
                type="button"
                size="compact"
                className={cn("rounded-full px-3", vaultTouchTarget)}
                variant={section === value ? "secondary" : "ghost"}
                aria-pressed={section === value}
                onClick={() => handleTabChange(value)}
              >
                {filterLabels[value]}
              </Button>
            ))}
          </div>
        </div>
      ) : useTopBarExtension ? (
        <TopBarRouteExtension width="agent" className="pb-0">
          <div
            data-testid="vault-section-switcher"
            data-top-chrome-collapse-consumer=""
            className="space-y-1"
          >
            <TopShellTabs
              tabSet={{
                id: "vault",
                label: "Vault sections",
                queryParam: "tab",
                activeValue: section,
                tabs: tabOptions,
              }}
              onValueChange={(next) => handleTabChange(next as SecretsSectionTab)}
            />
            {searchAndAddRow}
          </div>
        </TopBarRouteExtension>
      ) : (
        <>
          {searchAndAddRow}
          <SegmentedTabs
            value={section}
            onValueChange={(next) => handleTabChange(next as SecretsSectionTab)}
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
        </>
      )}

      {singleList ? activeList : (
        <SwipeViews
          options={tabOptions}
          tabSetId="vault"
          activeValue={section}
          onSelectionChange={(next) => handleTabChange(next as SecretsSectionTab)}
          panelInset={useTopBarExtension ? "page" : "none"}
          panelGap={useTopBarExtension ? 0 : SWIPE_PANEL_GAP}
          viewportMinHeight={useTopBarExtension ? "fill" : "0px"}
          heightMode="active"
          holdHeightDuringTransition={false}
        >
          {tabOptions.map(({ value }) => (
            <div key={value}>{section === value ? activeList : null}</div>
          ))}
        </SwipeViews>
      )}

      {editorOpen && (
        <VaultManualSecretDialog
          open
          initial={editorInitial}
          busy={savingManual}
          onOpenChange={(open) => {
            setEditorOpen(open);
            if (!open) setEditorInitial(null);
          }}
          onSave={saveManualSecret}
        />
      )}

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
