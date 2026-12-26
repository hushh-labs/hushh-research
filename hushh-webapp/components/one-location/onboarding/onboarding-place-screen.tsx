"use client";

import { useId, useState, type ReactNode } from "react";
import { ArrowLeft, Loader2, MapPin, Pencil } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { SHELL_ICON_BUTTON_CLASSNAME } from "@/components/app-ui/shell-action-surface-base";
import { OnboardingOptionSheet } from "./onboarding-option-sheet";
import { LocationPermissionRecoveryCard } from "../location-permission-recovery-card";
import {
  COMPACT_ONBOARDING_INNER_RADIUS_CLASSNAME,
  COMPACT_ONBOARDING_INSETS_CLASSNAME,
} from "./save-location-sheet-layout";
import { cn } from "@/lib/utils";

export const ONBOARDING_PLACE_TITLE = "Save your first place";
export const ONBOARDING_PLACE_SUBTITLE =
  "Save places like home and work. Then you can share your location and check in with one tap.";

export function OnboardingPlaceScreen({
  map,
  routeId,
  nativeMapShowing = false,
  onEditingChange,
  address,
  loadingAddress,
  categoryPicker,
  details,
  hasPoint,
  canSave,
  busy,
  capturing,
  saved,
  error,
  saveFailed,
  locationAccessBlocked,
  locationBlocked,
  lastLocationCheckedMessage,
  saveBlockedReason,
  onOpenLocationSettings,
  onBack,
  onRequestLocation,
  onSave,
  onLater,
}: {
  map: ReactNode;
  routeId?: string;
  nativeMapShowing?: boolean;
  onEditingChange?: (editing: boolean) => void;
  address: string;
  loadingAddress: boolean;
  categoryPicker: ReactNode;
  details: ReactNode;
  hasPoint: boolean;
  canSave: boolean;
  busy: boolean;
  capturing: boolean;
  saved: boolean;
  error: string | null;
  saveFailed: boolean;
  locationAccessBlocked: boolean;
  locationBlocked?: boolean;
  lastLocationCheckedMessage?: string | null;
  saveBlockedReason?: string | null;
  onOpenLocationSettings?: () => void;
  onBack: () => void;
  onRequestLocation?: () => void;
  onSave: () => void;
  onLater: () => void;
}) {
  const [editing, setEditingState] = useState(false);
  const setEditing = (next: boolean) => {
    setEditingState(next);
    onEditingChange?.(next);
  };
  const addressSummaryId = useId();
  const isLocationBlocked = Boolean(locationBlocked ?? locationAccessBlocked);
  return (
    <div
      data-testid="one-location-onboarding-place-screen"
      className={cn(
        "flex h-full min-h-0 flex-col overflow-y-auto",
        COMPACT_ONBOARDING_INSETS_CLASSNAME,
        nativeMapShowing ? "bg-transparent" : "bg-[color:var(--app-grouped-background)]",
      )}
    >
      <header className="flex min-h-11 shrink-0 items-center justify-between gap-2 bg-[color:var(--app-grouped-background)] sm:gap-3">
        <button type="button" aria-label="Go back" onClick={onBack} disabled={busy} className={cn(SHELL_ICON_BUTTON_CLASSNAME, "!h-11 !w-11 shrink-0")}>
          <ArrowLeft className="h-5 w-5" aria-hidden />
        </button>
        <h1 data-location-type-role="overlay-title" className="min-w-0 flex-1 truncate text-center text-[color:var(--app-label)]">{ONBOARDING_PLACE_TITLE}</h1>
        <div aria-hidden="true" className="flex shrink-0 items-center justify-end gap-1.5 sm:w-11">
          <span className="h-1.5 w-5 rounded-full bg-[color:var(--app-accent)]" />
          <span className="h-1.5 w-1.5 rounded-full bg-[color:var(--app-tertiary-label)]" />
        </div>
      </header>
      <p data-location-type-role="row-description" className="mb-2.5 mt-1.5 shrink-0 bg-[color:var(--app-grouped-background)] text-center text-muted-foreground">{ONBOARDING_PLACE_SUBTITLE}</p>
      <div
        className={cn(
          "grid min-h-0 flex-1 grid-cols-1 gap-3",
          isLocationBlocked && !hasPoint
            ? "grid-rows-[minmax(76px,auto)_auto]"
            : "grid-rows-[minmax(132px,1fr)_auto]",
        )}
      >
        <div inert={busy && !capturing} className={cn("relative min-h-0 overflow-hidden border border-black/[0.06] dark:border-white/[0.08]", COMPACT_ONBOARDING_INNER_RADIUS_CLASSNAME)} data-testid="onboarding-place-map">
          {hasPoint ? (
            <>
              {map}
              {capturing ? (
                <div role="status" aria-live="polite" className={cn("absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-[color:var(--app-secondary-surface)]/90 px-5 text-center text-muted-foreground backdrop-blur-[2px]", COMPACT_ONBOARDING_INNER_RADIUS_CLASSNAME)}>
                  <Loader2 className="h-7 w-7 animate-spin" aria-hidden />
                  <p data-location-type-role="row-description">Finding your location…</p>
                </div>
              ) : null}
            </>
          ) : (
            <div
              role="status"
              aria-live="polite"
              className={cn(
                "flex h-full min-h-0 flex-col items-center justify-center bg-[color:var(--app-secondary-surface)] px-5 text-center text-muted-foreground",
                COMPACT_ONBOARDING_INNER_RADIUS_CLASSNAME,
                isLocationBlocked ? "gap-1.5 py-3" : "gap-2",
              )}
            >
              {capturing ? (
                <Loader2 className={isLocationBlocked ? "h-5 w-5 animate-spin" : "h-7 w-7 animate-spin"} aria-hidden />
              ) : (
                <MapPin className={isLocationBlocked ? "h-5 w-5" : "h-7 w-7"} aria-hidden />
              )}
              <p data-location-type-role="row-description">{capturing ? "Finding your location…" : "Allow location access to find your place."}</p>
            </div>
          )}
        </div>
        <div className="bg-[color:var(--app-grouped-background)] flex min-h-0 flex-col gap-2" data-testid="onboarding-place-controls">
          <button
            type="button"
            aria-label="Edit address details"
            aria-describedby={addressSummaryId}
            disabled={busy || saved}
            onClick={() => setEditing(true)}
            className="flex min-h-11 w-full items-center gap-3 rounded-[16px] border border-[color:var(--app-separator)] bg-[color:var(--app-primary-surface)] px-3.5 py-2.5 text-left transition-colors hover:bg-[color:var(--app-secondary-surface)] disabled:opacity-60"
          >
            <MapPin className="h-5 w-5 shrink-0 text-[color:var(--app-accent)]" aria-hidden />
            <span className="min-w-0 flex-1">
              <span data-location-type-role="row-description" className="block text-muted-foreground">Address</span>
              <span id={addressSummaryId} data-location-type-role="row-title" className="line-clamp-2 leading-snug" title={address}>
                {address || (loadingAddress ? "Finding this address…" : hasPoint ? "Add an address" : "Not found yet")}
              </span>
            </span>
            <Pencil className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
          </button>
          {!saved && hasPoint ? categoryPicker : null}
          {saved ? <p data-location-type-role="row-description" className="text-center text-muted-foreground">Place saved.</p> : null}
          {error ? <p role="status" data-location-type-role="status" className="text-left text-[color:var(--app-destructive)]">{error}</p> : null}
          {!error && !saved && hasPoint && !canSave && saveBlockedReason ? (
            <p role="status" data-location-type-role="helper" className="text-left text-one-caption text-muted-foreground">
              {saveBlockedReason}
            </p>
          ) : null}
          {isLocationBlocked ? (
            <LocationPermissionRecoveryCard
              blocked={isLocationBlocked}
              retryOnGrant={false}
              busy={capturing}
              compact
              hideRetryButton={!hasPoint && Boolean(onRequestLocation)}
              onRetry={() => onRequestLocation?.()}
              onOpenSettings={onOpenLocationSettings}
              lastCheckedMessage={lastLocationCheckedMessage}
            />
          ) : null}
          <footer className="shrink-0 pt-1">
            <Button
              type="button"
              size="prominent"
              data-location-type-role="primary-action"
              onClick={!hasPoint ? onRequestLocation : onSave}
              disabled={busy || (!hasPoint && !onRequestLocation) || (hasPoint && !saved && !canSave)}
              aria-busy={busy || undefined}
              className="flex min-h-11 w-full rounded-full"
            >
              {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
              {capturing ? "Finding location…" : busy ? "Saving…" : saved ? "Continue" : !hasPoint ? (error ? "Retry location capture" : "Use my location") : saveFailed ? "Try saving again" : "Save & continue"}
            </Button>
            <button type="button" onClick={onLater} disabled={busy} data-location-type-role="utility-action" className="mx-auto block min-h-11 px-5 text-[color:var(--app-accent)] disabled:opacity-50">Set up later</button>
          </footer>
        </div>
      </div>
      <OnboardingOptionSheet routeId={routeId} overPlace open={editing} onClose={() => setEditing(false)} title="Address details" busy={busy}>
        <div className="space-y-4">{details}</div>
        <footer className="mt-5 shrink-0 pt-1">
          <Button
            type="button"
            size="prominent"
            data-location-type-role="primary-action"
            className="flex min-h-11 w-full rounded-full"
            onClick={() => setEditing(false)}
          >
            Done
          </Button>
        </footer>
      </OnboardingOptionSheet>
    </div>
  );
}
