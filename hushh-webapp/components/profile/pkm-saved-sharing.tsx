"use client";

import { useRef, useState, type ReactNode } from "react";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";

import { SpinnerGapIcon as Loader2 } from "@/components/icons";
import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import type { DomainManifest } from "@/lib/personal-knowledge-model/manifest";

export type PkmSharingExpansion = { section: string; setSection: (value: string) => void };

/** The expansion state and its Back layer have one owner per Memory visit. */
export function usePkmSharingExpansion(userId: string, active: boolean, session: string | symbol = userId): PkmSharingExpansion {
  const currentOwner = useRef({ userId, session, token: Symbol("memory-sharing") });
  if (currentOwner.current.userId !== userId || currentOwner.current.session !== session) {
    currentOwner.current = { userId, session, token: Symbol("memory-sharing") };
  }
  const token = currentOwner.current.token;
  const [expanded, setExpanded] = useState({ token, value: "" });
  const section = expanded.token === token ? expanded.value : "";
  const setSection = (value: string) => {
    if (currentOwner.current.token === token) setExpanded({ token, value });
  };
  useBackLayer(ROUTES.PKM, active && section ? 1 : 0, () => {
    setSection("");
    return true;
  });
  return { section, setSection };
}

/**
 * The end of the Sharing list: Earnings and Export, then one place for every
 * sharing status. Sharing choices live with each category's own details.
 */
export function PkmSavedSharing({
  earnings, domains, sharingManifests, sharingManifestsLoading, sharingAccessFailed, retrySharing,
  isVaultUnlocked, exportBusy, exportStatus, exportError, handleExportMemory,
}: {
  earnings?: ReactNode;
  domains: ReadonlyArray<{ key: string }>;
  sharingManifests: Record<string, DomainManifest | null>;
  sharingManifestsLoading: boolean;
  /** Who can read each category could not be checked, so the rows show no state. */
  sharingAccessFailed?: boolean;
  retrySharing: () => void;
  isVaultUnlocked: boolean;
  exportBusy: boolean;
  exportStatus: string | null;
  exportError: string | null;
  handleExportMemory: () => Promise<void>;
}) {
  const unavailable = sharingAccessFailed || domains.some((domain) => !sharingManifests[domain.key]);
  // Settings already on screen stay there while newer ones are read.
  const checking = sharingManifestsLoading && !Object.values(sharingManifests).some(Boolean);
  return (
    <div className="space-y-4">
      <SettingsGroup separatorInset testId="memory-export-group">
        {earnings}
        <SettingsRow
          title="Export my memory"
          description={exportBusy
            ? "Preparing your file"
            : isVaultUnlocked
              ? "Readable file. Keep it private."
              : "Unlock to download."}
          onClick={() => void handleExportMemory()}
          disabled={!isVaultUnlocked || exportBusy}
          trailing={exportBusy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : undefined}
          chevron={!exportBusy}
          testId="memory-export-button"
        />
      </SettingsGroup>

      {exportStatus ? (
        <p className="px-1 text-sm text-muted-foreground" role="status">
          {exportStatus}
        </p>
      ) : null}
      {exportError ? (
        <p className="px-1 text-sm text-[color:var(--app-destructive)]" role="alert">
          {exportError}
        </p>
      ) : null}

      {checking ? (
        <p className="flex items-center gap-2 px-1 text-sm text-muted-foreground" role="status">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
          Checking sharing settings
        </p>
      ) : !sharingManifestsLoading && unavailable ? (
        <div className="px-1 text-sm text-muted-foreground" role="status">
          <p>Some sharing settings could not be checked. Try again before changing access.</p>
          <button type="button" data-pkm-utility="true" className="min-h-11 underline" onClick={retrySharing}>Retry sharing settings</button>
        </div>
      ) : null}
    </div>
  );
}
