"use client";

import { Suspense, useLayoutEffect, useMemo, useRef } from "react";
import {
  SpinnerGapIcon as Loader2,
  LockIcon as Lock,
  ShieldWarningIcon as ShieldAlert,
} from "@/components/icons";

import { NativeTestBeacon } from "@/components/app-ui/native-test-beacon";
import {
  SettingsGroup,
  SettingsRow,
} from "@/components/app-ui/settings-ui";
import { LongListEnd, useLongList } from "@/components/app-ui/long-list";
import { SurfaceInset } from "@/components/app-ui/surfaces";
import { LocationMemoryView } from "@/components/profile/location-memory-view";
import { PkmMemoryDetail } from "@/components/profile/pkm-memory-detail";
import { PkmMemoryLevel } from "@/components/profile/pkm-memory-level";
import { PkmSavedSharing } from "@/components/profile/pkm-saved-sharing";
import { PkmDomainSharing } from "@/components/profile/pkm-domain-sharing";
import { MemoryCommerceSummary } from "@/components/profile/memory-commerce-summary";
import { ScopeTariffEditor } from "@/components/consent/scope-tariff-editor";
import { consentScopeForPermission } from "@/lib/personal-knowledge-model/slice-publishing";
import { useSealedDisplay } from "@/lib/cache/use-sealed-display";
import { useWikiProjectionStatus } from "@/lib/pkm/wiki-projection-status";
import { usePathname, useSearchParams } from "next/navigation";
import { Button } from "@hushh/morphy/ui/morphy";
import { ROUTES, normalizeStaticExportPathname } from "@/lib/navigation/routes";
import { buildPkmShareBundles } from "@/lib/profile/pkm-memory-tree";
import { sharingPriceTargets } from "@/lib/profile/pkm-sharing-price-review";

import { MemoryFilesHome } from "./memory-files-home";
import {
  cardImpactKey,
  usePkmNaturalModel,
  type PkmNaturalModel,
  type PkmNaturalModelOptions,
} from "./use-pkm-natural-model";
import type { MemoryCategoryPreview } from "./native-memory-saved";
import { NativeMemoryWorkspace, type NativeMemoryRetainedOwners } from "./native-memory-workspace";
import { MemoryCommerceSummaryView } from "./memory-commerce-summary";

function PkmCategoryUrlSync({ model }: { model: PkmNaturalModel }) {
  const searchParams = useSearchParams();
  const rawCategory = searchParams?.get("category")?.trim() || null;
  const urlCategory =
    rawCategory && rawCategory !== "location" ? rawCategory : null;
  const lastObservedRef = useRef<{
    initialized: boolean;
    category: string | null;
    identity: symbol;
  }>({
    initialized: false,
    category: null,
    identity: model.presentationIdentity,
  });

  useLayoutEffect(() => {
    const prev = lastObservedRef.current;
    const identityChanged = prev.identity !== model.presentationIdentity;
    const urlChanged = !prev.initialized || prev.category !== urlCategory;
    lastObservedRef.current = {
      initialized: true,
      category: urlCategory,
      identity: model.presentationIdentity,
    };
    if (urlChanged) {
      if (!prev.initialized && urlCategory === null) return;
      model.syncCategoryFromUrl(urlCategory);
      return;
    }
    if (identityChanged && urlCategory !== null) {
      model.syncCategoryFromUrl(urlCategory);
    }
  }, [urlCategory, model]);

  return null;
}

export function PkmNaturalPanel(
  options: PkmNaturalModelOptions & { onOpenExplorer?: () => void } = {},
) {
  const model = usePkmNaturalModel(options);
  const owner = (options.view ?? "home") === "home" && model.canOpen &&
    !model.authLoading && !model.sessionVerificationRequired ? model.ownerId : null;
  const live = useMemo(() => owner && model.metadata?.userId === owner
    ? model.categories.map(({ title, count }) => ({
        title, detail: `${count} ${count === 1 ? "memory" : "memories"}`,
      }))
    : null, [owner, model.metadata, model.categories]);
  const display = useSealedDisplay(owner, "memory", live);
  const preview = owner && !model.metadata ? display : null;
  const pathname = normalizeStaticExportPathname(usePathname() ?? "/");
  if (pathname === ROUTES.PKM && (options.view ?? "home") === "home") {
    return (
      <>
        <Suspense fallback={null}>
          <PkmCategoryUrlSync model={model} />
        </Suspense>
        <NativeMemoryWorkspace
          model={model}
          preview={preview}
          renderFallback={(owners) => (
            <PkmNaturalPanelBody
              model={model}
              view="home"
              locationMemoryId={null}
              preview={preview}
              retainedOwners={owners}
            />
          )}
        />
      </>
    );
  }
  return (
    <PkmNaturalPanelBody
      model={model}
      preview={preview}
      view={options.view ?? "home"}
      locationMemoryId={options.locationMemoryId ?? null}
    />
  );
}

/** Shared web fallback; the retained feature model lives above renderer selection. */
export function PkmNaturalPanelBody({
  model,
  view,
  locationMemoryId,
  preview,
  retainedOwners,
  locationSearch,
}: {
  model: PkmNaturalModel;
  view: NonNullable<PkmNaturalModelOptions["view"]>;
  locationMemoryId: string | null;
  preview?: MemoryCategoryPreview | null;
  retainedOwners?: NativeMemoryRetainedOwners;
  locationSearch?: { query: string; setQuery: (value: string) => void };
}) {
  const {
    authLoading,
    sessionVerificationRequired,
    isVaultUnlocked,
    locationView,
    setSelectedDomainKey,
    setPathStack,
    metadata,
    bootstrapLoading,
    bootstrapError,
    setRefreshNonce,
    pathStack,
    locationPresentation,
    locationField,
    selectedCard,
    unwindMemory,
    setMemoryCardsNonce,
    memoryActionId,
    memoryActionError,
    sharingImpacts,
    sharingImpactError,
    exportBusy,
    exportStatus,
    exportError,
    handleExportMemory,
    memoryScopeShareBundle,
    ownerId,
    sharingManifests,
    sharingManifestsLoading,
    sharingActionKey,
    memorySharingActionId,
    memorySharingError,
    setMemorySharingError,
    memoryCards,
    memoryCardsLoading,
    memoryCardsLoadError,
    visibleMetadataDomains,
    selectedMetadataDomain,
    sharingCategories,
    sharingAccessFailed,
    persistMemoryCardChange,
    updateSharingBundles,
    memorySharingState,
    memorySharingPosture,
    updateMemoryScopeSharing,
    openMemory,
    canOpen,
    signedIn,
    locationLoading,
    domainDetail,
    navigate,
    replaceRoute,
  } = model;
  const { nativeDataState } = model;
  const projection = useWikiProjectionStatus(ownerId);
  const rows = useLongList(preview?.length || sharingCategories?.length || 0, ownerId);
  const nativeBeacon = (
    <NativeTestBeacon
      routeId={
        view === "location-detail"
          ? ROUTES.PKM_LOCATION_DETAIL
          : view === "location"
            ? ROUTES.PKM_LOCATION
            : ROUTES.PKM
      }
      marker={
        view === "location-detail"
          ? "native-route-pkm-location-detail"
          : view === "location"
            ? "native-route-pkm-location"
            : "native-route-pkm"
      }
      authState={
        signedIn ? "authenticated" : authLoading ? "pending" : "anonymous"
      }
      dataState={nativeDataState}
      errorCode={nativeDataState === "error" ? "pkm_memory_unavailable" : null}
    />
  );

  function renderCategoryRow(domain: PkmNaturalModel["sharingCategories"][number]) {
    const bundles = buildPkmShareBundles(sharingManifests[domain.key] ?? null);
    const enabledCount = bundles.filter((bundle) => bundle.enabled).length;
    const details = [
      domain.count > 0
        ? `${domain.count} ${domain.count === 1 ? "memory" : "memories"}`
        : "Nothing saved yet",
      // What people may ask for. Who can read it now is the state on the right.
      ...(enabledCount === 0
        ? []
        : [enabledCount === bundles.length
            ? "Ask first"
            : `${enabledCount} of ${bundles.length} ask first`]),
    ];
    return (
      <SettingsRow
        key={domain.key}
        title={domain.title}
        description={details.join(" · ")}
        trailing={domain.access ?? undefined}
        onClick={() =>
          domain.key === "location"
            ? navigate(ROUTES.PKM_LOCATION)
            : setSelectedDomainKey(domain.key)
        }
        chevron
        ariaLabel={`Open category: ${domain.title}${domain.access ? `, ${domain.access}` : ""}`}
        testId={`memory-category-${domain.key}`}
      />
    );
  }

  /** A category's sharing choices always open with its details. */
  function renderDomainSharing(
    domain: { key: string; displayName: string },
    sections?: { sectionCounts: ReadonlyMap<string, number>; onOpenSection: (segment: string) => void },
  ) {
    const manifest = sharingManifests[domain.key];
    if (manifest) {
      return (
        <PkmDomainSharing
          key={`${ownerId}:${domain.key}`}
          userId={ownerId}
          title={domain.displayName}
          manifest={manifest}
          pendingKey={sharingActionKey}
          onChange={updateSharingBundles}
          {...sections}
        />
      );
    }
    return (
      <SurfaceInset className="space-y-2 p-4 text-sm text-muted-foreground">
        <p>
          {sharingManifestsLoading
            ? "Checking sharing and prices"
            : "Sharing and prices could not be checked."}
        </p>
        {!sharingManifestsLoading ? (
          <Button
            variant="none"
            effect="fade"
            size="compact"
            data-pkm-action="compact"
            onClick={() => setRefreshNonce((value) => value + 1)}
          >
            Retry sharing settings
          </Button>
        ) : null}
      </SurfaceInset>
    );
  }

  if (authLoading) {
    return (
      <>
        {nativeBeacon}
        <SurfaceInset className="flex items-center gap-2 px-4 py-4 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
          Opening Memory
        </SurfaceInset>
      </>
    );
  }

  if (!signedIn || (locationView && sessionVerificationRequired)) {
    return (
      <>
        {nativeBeacon}
        <SurfaceInset className="space-y-2 px-4 py-4 text-sm text-muted-foreground">
          <div className="flex items-center gap-2 font-semibold text-foreground">
            <ShieldAlert className="h-4 w-4" aria-hidden />
            Sign in to open Memory
          </div>
          <p data-pkm-body="true">Your saved details stay connected to your account.</p>
        </SurfaceInset>
      </>
    );
  }

  if (!canOpen) {
    return (
      <>
        {nativeBeacon}
        <SurfaceInset className="space-y-2 px-4 py-4 text-sm text-muted-foreground">
          <div className="flex items-center gap-2 font-semibold text-foreground">
            <Lock className="h-4 w-4" aria-hidden />
            Unlock your vault to open Memory
          </div>
          <p data-pkm-body="true">
            Your saved details are decrypted only for this unlocked session.
          </p>
        </SurfaceInset>
      </>
    );
  }

  if (locationView && (view === "location" || !selectedCard)) {
    const missingDetail =
      view === "location-detail" &&
      !locationLoading &&
      !bootstrapError &&
      !domainDetail.error;
    return (
      <>
        {nativeBeacon}
        {missingDetail ? (
          <SurfaceInset className="space-y-3 p-4" data-pkm-location-view="true">
            <p>This detail is no longer available.</p>
            <Button
              variant="none"
              effect="fade"
              size="compact"
              data-pkm-action="compact"
              onClick={() => replaceRoute(ROUTES.PKM_LOCATION)}
            >
              Open Location memory
            </Button>
          </SurfaceInset>
        ) : (
          <div className="space-y-5">
            {selectedMetadataDomain ? renderDomainSharing(selectedMetadataDomain) : null}
            <LocationMemoryView
              presentation={locationPresentation}
              search={locationSearch}
              loading={locationLoading}
              error={bootstrapError || domainDetail.error}
              onRetry={() => {
                setRefreshNonce((value) => value + 1);
                setMemoryCardsNonce((value) => value + 1);
              }}
              onOpen={(field) =>
                navigate(`${ROUTES.PKM_LOCATION_DETAIL}?memory=${field.selector}`)
              }
            />
          </div>
        )}
      </>
    );
  }

  if (selectedCard) {
    const priceSection = memoryScopeShareBundle(selectedCard);
    return (
      <>
        {nativeBeacon}
        <PkmMemoryDetail
          key={locationView ? locationMemoryId : selectedCard.id}
          card={selectedCard}
          displayLabel={locationField?.label}
          displayValue={locationField?.value}
          displayContext={locationField?.context}
          hideBack={locationView}
          sharingState={memorySharingState(selectedCard)}
          sharingPosture={memorySharingPosture(selectedCard)}
          sharingBusy={memorySharingActionId === cardImpactKey(selectedCard)}
          sharingError={memorySharingError}
          sharingPriceControl={priceSection?.scopeHandle ? <div className="space-y-2 border-t pt-4">
            <p className="text-xs text-muted-foreground">Price applies to requests for the entire {priceSection.label} section. You review the requested scope before approval.</p>
            <ScopeTariffEditor key={`${ownerId}:${priceSection.scopeHandle}:${selectedCard.domain}:${priceSection.topLevelScopePath}`} scopeHandle={priceSection.scopeHandle} machineScope={consentScopeForPermission(selectedCard.domain, priceSection.topLevelScopePath)} label={priceSection.label} showSavedPrice />
          </div> : null}
          canMutate={
            selectedCard.editable &&
            Boolean(sharingImpacts[cardImpactKey(selectedCard)])
          }
          saving={memoryActionId === `${selectedCard.id}:edited`}
          deleting={memoryActionId === `${selectedCard.id}:deleted`}
          actionError={memoryActionError}
          onBack={() => {
            if (locationView) navigate(ROUTES.PKM_LOCATION);
            else unwindMemory();
          }}
          onSharingChange={(nextPosture) =>
            void updateMemoryScopeSharing(selectedCard, nextPosture)
          }
          onSharingOpenChange={(open) => {
            if (!open) setMemorySharingError(null);
          }}
          onSave={(nextValue) =>
            void persistMemoryCardChange({
              card: selectedCard,
              action: "edited",
              nextValue,
            })
          }
          onForget={() =>
            void persistMemoryCardChange({
              card: selectedCard,
              action: "deleted",
            })
          }
          onOpenOwner={(routePattern) => navigate(routePattern)}
        />
      </>
    );
  }

  if (selectedMetadataDomain) {
    const domainManifest = sharingManifests[selectedMetadataDomain.key];
    const coveredRootSegments = new Set(
      (domainManifest ? buildPkmShareBundles(domainManifest) : [])
        .filter((bundle) =>
          sharingPriceTargets(domainManifest!).some(
            (target) =>
              target.scopeHandle === bundle.scopeHandle &&
              target.machineScope ===
                `attr.${domainManifest!.domain}.${bundle.topLevelScopePath}.*`,
          ),
        )
        .map((bundle) => bundle.topLevelScopePath),
    );
    return (
      <>
        {nativeBeacon}
        <PkmMemoryLevel
          domainKey={selectedMetadataDomain.key}
          domainTitle={selectedMetadataDomain.displayName}
          data={domainDetail.data}
          pathStack={pathStack}
          loading={domainDetail.loading || memoryCardsLoading}
          error={domainDetail.error}
          sharingImpactError={sharingImpactError}
          sourceLabel={selectedMetadataDomain.readableSourceLabel || undefined}
          updatedAt={
            selectedMetadataDomain.readableUpdatedAt ||
            selectedMetadataDomain.lastUpdated ||
            null
          }
          onDrill={(segment) => setPathStack((stack) => [...stack, segment])}
          onBack={unwindMemory}
          onOpenLeaf={openMemory}
          coveredRootSegments={coveredRootSegments}
          renderSharingControls={(sections) => renderDomainSharing(selectedMetadataDomain, sections)}
        />
      </>
    );
  }

  return (
    <>
      {nativeBeacon}
      <MemoryFilesHome
        ownerId={ownerId}
        sharing={
      <div className="space-y-3 pb-1 pr-px" data-pkm-saved-panel="true" data-pkm-memory-sharing="true">
        {preview?.length ? (
          <SettingsGroup title="Categories" separatorInset className="[&>[data-settings-group-header]]:mt-0">
            {preview.slice(0, rows.count).map(({ title, detail }, index) => (
              <SettingsRow key={index} title={title} description={detail} />
            ))}
          </SettingsGroup>
        ) : preview ? (
          <SurfaceInset className="px-4 py-4 text-sm text-muted-foreground">
            No categories saved yet.
          </SurfaceInset>
        ) : (bootstrapLoading ||
          (!metadata && !bootstrapError) ||
          memoryCardsLoading) &&
        memoryCards.length === 0 && sharingCategories.length === 0 ? (
          <SurfaceInset className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
            Opening Memory
          </SurfaceInset>
        ) : memoryCardsLoadError && memoryCards.length === 0 && sharingCategories.length === 0 ? (
          <SurfaceInset className="space-y-3 p-4 text-sm text-muted-foreground">
            <p>Some saved details couldn’t be opened.</p>
            <Button
              size="compact"
              variant="none"
              effect="fade"
              data-pkm-action="compact"
              onClick={() => setMemoryCardsNonce((current) => current + 1)}
            >
              Try again
            </Button>
          </SurfaceInset>
        ) : (
          <>
            {sharingCategories.length > 0 ? (
              <SettingsGroup
                title="Categories"
                separatorInset
                testId="memory-categories"
                className="[&>[data-settings-group-header]]:mt-0"
              >
                {sharingCategories.slice(0, rows.count).map(renderCategoryRow)}
              </SettingsGroup>
            ) : metadata &&
              projection === "idle" &&
              !bootstrapLoading &&
              !bootstrapError &&
              !memoryCardsLoading &&
              !memoryCardsLoadError ? (
              <SurfaceInset
                className="px-4 py-4 text-sm text-muted-foreground"
                data-testid="memory-scopes-empty"
              >
                No categories saved yet.
              </SurfaceInset>
            ) : null}

            {bootstrapError ? (
              <div className="flex items-center justify-between gap-3 px-1 text-sm text-muted-foreground">
                <p>Some saved details couldn’t be loaded.</p>
                <Button
                  size="compact"
                  variant="none"
                  effect="fade"
                  data-pkm-action="compact"
                  onClick={() => setRefreshNonce((current) => current + 1)}
                >
                  Try again
                </Button>
              </div>
            ) : null}
            {memoryCardsLoadError ? (
              <div className="flex items-center justify-between gap-3 px-1 text-sm text-muted-foreground">
                <p>
                  Some saved details couldn’t be refreshed. Your available
                  details are still here.
                </p>
                <Button
                  size="compact"
                  variant="none"
                  effect="fade"
                  data-pkm-action="compact"
                  onClick={() => setMemoryCardsNonce((current) => current + 1)}
                >
                  Retry
                </Button>
              </div>
            ) : null}
          </>
        )}
        <LongListEnd shown={rows.count} hasMore={rows.hasMore} onMore={rows.showMore} />
        <PkmSavedSharing
          earnings={retainedOwners ? (
            <MemoryCommerceSummaryView model={retainedOwners.commerce} />
          ) : (
            <MemoryCommerceSummary />
          )}
          domains={visibleMetadataDomains}
          sharingManifests={sharingManifests}
          sharingManifestsLoading={sharingManifestsLoading}
          sharingAccessFailed={sharingAccessFailed}
          retrySharing={() => setRefreshNonce((value) => value + 1)}
          isVaultUnlocked={isVaultUnlocked}
          exportBusy={exportBusy}
          exportStatus={exportStatus}
          exportError={exportError}
          handleExportMemory={handleExportMemory}
        />
        {projection === "compiling" ? (
          <p role="status" className="flex items-center gap-2 px-1 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" aria-hidden />
            Preparing sharing choices from your Personal wiki
          </p>
        ) : projection === "error" ? (
          <p role="status" className="px-1 text-sm text-muted-foreground">
            Some Personal wiki pages could not be prepared for sharing. Your saved pages are still available.
          </p>
        ) : null}
      </div>
        }
      />
    </>
  );
}
