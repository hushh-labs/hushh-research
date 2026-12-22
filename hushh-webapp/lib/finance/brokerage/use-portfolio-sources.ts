"use client";

import {
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { Capacitor } from "@capacitor/core";

import type { PortfolioData } from "@/components/finance/types/portfolio";
import {
  hasPortfolioHoldings,
  resolveAvailableSources,
  resolvePreferredPortfolioSource,
  resolvePortfolioFreshness,
  type PlaidPortfolioStatusResponse,
  type PortfolioFreshness,
  type PortfolioSource,
  type StatementSnapshotOption,
} from "@/lib/finance/brokerage/portfolio-sources";
import {
  buildFinancialDomainSummary,
  getStoredActiveSource,
  getActiveStatementSnapshotId,
  getPlaidPortfolio,
  getStatementPortfolio,
  getStatementSnapshotOptions,
  removeStatementSnapshot,
  setActivePlaidSource,
  setActiveStatementSnapshot,
} from "@/lib/finance/brokerage/financial-sources";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { CACHE_KEYS, CacheService } from "@/lib/services/cache-service";
import { trackGrowthFunnelStepCompleted } from "@/lib/observability/growth";
import { UnlockWarmOrchestrator } from "@/lib/services/unlock-warm-orchestrator";
import { PersonalKnowledgeModelService } from "@/lib/services/personal-knowledge-model-service";
import { PkmDomainResourceService } from "@/lib/pkm/pkm-domain-resource";
import { PkmWriteCoordinator } from "@/lib/services/pkm-write-coordinator";
import {
  buildVaultPlaidStatus,
  loadFinancialForVault,
  refreshVaultConnections,
} from "@/lib/finance/plaid-vault/vault-sync";
import { selectLinkedNetWorthScore } from "@/lib/finance/plaid-vault/nws";
import type { LinkedNetWorthScore } from "@/lib/finance/plaid-vault/types";
import {
  isVaultSessionEpochCurrent,
  snapshotVaultSessionEpoch,
  subscribeVaultSessionEpoch,
} from "@/lib/vault/session-epoch";

interface UsePortfolioSourcesParams {
  userId: string | null | undefined;
  vaultOwnerToken?: string | null;
  vaultKey?: string | null;
  initialStatementPortfolio?: PortfolioData | null;
  trackPortfolioReady?: boolean;
  requireCompatibleStoredSource?: boolean;
}

interface ReloadOptions {
  background?: boolean;
  force?: boolean;
}

interface PlaidRefreshActionResult {
  refreshed: number;
  needsRelink: string[];
}

export interface StatementDeletionReview {
  snapshotId: string;
  revision: number;
  statementLabel: string;
  nextActiveLabel: string | null;
}

function reviewedStatementLabel(option: StatementSnapshotOption): string {
  return option.fileName && option.statementPeriodEnd
    ? `${option.fileName} (${option.statementPeriodEnd})`
    : option.fileName || option.label;
}

export interface UsePortfolioSourcesResult {
  isLoading: boolean;
  error: string | null;
  plaidStatus: PlaidPortfolioStatusResponse | null;
  linkedNetWorthScore: LinkedNetWorthScore | null;
  statementPortfolio: PortfolioData | null;
  plaidPortfolio: PortfolioData | null;
  statementSnapshots: StatementSnapshotOption[];
  activeStatementSnapshotId: string | null;
  activeSource: PortfolioSource;
  availableSources: PortfolioSource[];
  activePortfolio: PortfolioData | null;
  freshness: PortfolioFreshness | null;
  isPlaidRefreshing: boolean;
  /** The active source remains the last confirmed source while this settles. */
  isChangingSource: boolean;
  /** A saved-statement selection is being durably persisted. */
  isChangingStatementSnapshot: boolean;
  /** Source and saved-statement changes require an unlocked Vault. */
  canChangePortfolioSource: boolean;
  changeActiveSource: (nextSource: PortfolioSource) => Promise<void>;
  changeActiveStatementSnapshot: (snapshotId: string) => Promise<void>;
  reviewStatementDeletion: (snapshotId: string) => Promise<StatementDeletionReview>;
  deleteStatementSnapshot: (snapshotId: string, reviewedRevision?: number) => Promise<void>;
  refreshPlaid: () => Promise<PlaidRefreshActionResult>;
  reload: (options?: ReloadOptions) => Promise<void>;
}

function pickPreferredSource(params: {
  preferred: PortfolioSource | string | null | undefined;
  availableSources: PortfolioSource[];
}): PortfolioSource {
  const preferred = params.preferred;
  if (
    (preferred === "statement" || preferred === "plaid") &&
    params.availableSources.includes(preferred)
  ) {
    return preferred;
  }
  if (params.availableSources.includes("statement")) return "statement";
  if (params.availableSources.includes("plaid")) return "plaid";
  return "statement";
}

function toFinancialDomain(
  value: unknown
): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Where an owner-confirmed portfolio change was made, for its receipt. */
function confirmationSurface(): "web" | "ios" | "android" {
  const platform = Capacitor.getPlatform();
  return platform === "ios" || platform === "android" ? platform : "web";
}

const REPLACE_FINANCIAL = { merge_mode: "replace_domain", target_domain: "financial" } as const;

function supportsSourceMutation(financial: Record<string, unknown> | null) {
  // The V7 sources contain artifact references, without a snapshot payload
  // from which the legacy source mutation can rebuild the active V7 core.
  return !String(financial?.pkm_contract_version ?? "").startsWith("7.");
}

function isFinancialDomainEnvelope(
  value: unknown,
): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const domain = value as Record<string, unknown>;
  return Boolean(
    domain.portfolio ||
      domain.documents ||
      domain.sources ||
      domain.financial_core_v7 ||
      domain.connections_v1 ||
      domain.profile ||
      domain.schema_version ||
      domain.domain_intent,
  );
}

function peekCachedFinancialDomain(userId: string): {
  financial: Record<string, unknown> | null;
  dataVersion: number | undefined;
} {
  const cachedBlob = PersonalKnowledgeModelService.peekCachedFullBlob(userId);
  const fullBlobFinancial =
    cachedBlob?.blob &&
    typeof cachedBlob.blob.financial === "object" &&
    !Array.isArray(cachedBlob.blob.financial)
      ? (cachedBlob.blob.financial as Record<string, unknown>)
      : null;
  if (fullBlobFinancial) {
    return {
      financial: fullBlobFinancial,
      dataVersion:
        cachedBlob?.dataVersion ??
        PersonalKnowledgeModelService.peekCachedEncryptedBlob(userId)?.dataVersion,
    };
  }
  const peekedResource = PkmDomainResourceService.peek({
    userId,
    domain: "financial",
  })?.data;
  if (
    peekedResource?.data &&
    typeof peekedResource.data === "object" &&
    !Array.isArray(peekedResource.data)
  ) {
    return {
      financial: peekedResource.data,
      dataVersion:
        peekedResource.key?.contentRevision ??
        PersonalKnowledgeModelService.peekCachedEncryptedBlob(userId)?.dataVersion,
    };
  }
  const cachedDomain = CacheService.getInstance().peek<Record<string, unknown>>(
    CACHE_KEYS.DOMAIN_DATA(userId, "financial")
  )?.data;
  if (isFinancialDomainEnvelope(cachedDomain)) {
    return {
      financial: cachedDomain,
      dataVersion: PersonalKnowledgeModelService.peekCachedEncryptedBlob(userId)?.dataVersion,
    };
  }
  const cachedFinancialResource = CacheService.getInstance().peek<{
    financialDomain?: Record<string, unknown> | null;
  }>(CACHE_KEYS.KAI_FINANCIAL_RESOURCE(userId))?.data;
  if (isFinancialDomainEnvelope(cachedFinancialResource?.financialDomain)) {
    return {
      financial: cachedFinancialResource.financialDomain,
      dataVersion: PersonalKnowledgeModelService.peekCachedEncryptedBlob(userId)?.dataVersion,
    };
  }
  return {
    financial: null,
    dataVersion:
      cachedBlob?.dataVersion ??
      PersonalKnowledgeModelService.peekCachedEncryptedBlob(userId)?.dataVersion,
  };
}

function buildInitialPortfolioSourcesSeed(params: {
  userId: string | null | undefined;
  vaultOwnerToken?: string | null;
  vaultKey?: string | null;
  initialStatementPortfolio: PortfolioData | null;
  vaultEpoch: number;
}) {
  if (!params.userId || !params.vaultKey || !params.vaultOwnerToken) {
    return null;
  }
  const financial = toFinancialDomain(peekCachedFinancialDomain(params.userId).financial);
  if (!financial) return null;
  const plaidStatus = buildVaultPlaidStatus(financial, params.userId);
  const statementPortfolio =
    getStatementPortfolio(financial) ??
    (params.initialStatementPortfolio && hasPortfolioHoldings(params.initialStatementPortfolio)
      ? params.initialStatementPortfolio
      : null);
  const statementSnapshots = getStatementSnapshotOptions(financial);
  const activeStatementSnapshotId = getActiveStatementSnapshotId(financial);
  const plaidPortfolio =
    getPlaidPortfolio(financial) ??
    ((plaidStatus?.aggregate?.portfolio_data as PortfolioData | null | undefined) ?? null);
  const availableSources = resolveAvailableSources({
    statementPortfolio,
    plaidPortfolio,
  });
  const desiredSource = resolvePreferredPortfolioSource({
    storedActiveSource: getStoredActiveSource(financial),
    backendPreferredSource: plaidStatus?.source_preference,
    hasStatementPortfolio: hasPortfolioHoldings(statementPortfolio),
    hasPlaidPortfolio: hasPortfolioHoldings(plaidPortfolio),
  });
  const activeSource = pickPreferredSource({
    preferred: desiredSource,
    availableSources,
  });
  const score = selectLinkedNetWorthScore(financial);
  return {
    statementPortfolio,
    plaidStatus,
    nwsSnapshot: score
      ? { ownerId: params.userId, epoch: params.vaultEpoch, value: score }
      : null,
    plaidPortfolio,
    statementSnapshots,
    activeStatementSnapshotId,
    activeSource,
    sourceMutationSupported: supportsSourceMutation(financial),
  };
}

export function usePortfolioSources({
  userId,
  vaultOwnerToken,
  vaultKey,
  initialStatementPortfolio = null,
  trackPortfolioReady = true,
  requireCompatibleStoredSource = false,
}: UsePortfolioSourcesParams): UsePortfolioSourcesResult {
  const vaultEpoch = useSyncExternalStore(
    subscribeVaultSessionEpoch,
    snapshotVaultSessionEpoch,
    snapshotVaultSessionEpoch,
  );
  const [initialSeed] = useState(() =>
    buildInitialPortfolioSourcesSeed({
      userId,
      vaultOwnerToken,
      vaultKey,
      initialStatementPortfolio,
      vaultEpoch,
    })
  );
  const [statementPortfolio, setStatementPortfolio] = useState<PortfolioData | null>(
    () => initialSeed?.statementPortfolio ?? initialStatementPortfolio
  );
  const [plaidStatus, setPlaidStatus] = useState<PlaidPortfolioStatusResponse | null>(
    () => initialSeed?.plaidStatus ?? null
  );
  const [nwsSnapshot, setNwsSnapshot] = useState<{
    ownerId: string;
    epoch: number;
    value: LinkedNetWorthScore;
  } | null>(() => initialSeed?.nwsSnapshot ?? null);
  const [plaidPortfolio, setPlaidPortfolio] = useState<PortfolioData | null>(
    () => initialSeed?.plaidPortfolio ?? null
  );
  const [statementSnapshots, setStatementSnapshots] = useState<StatementSnapshotOption[]>(
    () => initialSeed?.statementSnapshots ?? []
  );
  const [activeStatementSnapshotId, setActiveStatementSnapshotId] = useState<string | null>(
    () => initialSeed?.activeStatementSnapshotId ?? null
  );
  const [activeSource, setActiveSource] = useState<PortfolioSource>(
    () => initialSeed?.activeSource ?? "statement"
  );
  const [sourceMutationSupported, setSourceMutationSupported] = useState(
    () => initialSeed?.sourceMutationSupported ?? false
  );
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(() => !initialSeed);
  const seededSessionKeyRef = useRef<string | null>(
    initialSeed && userId ? `${userId}:${vaultEpoch}` : null
  );
  const [isPlaidRefreshing, setIsPlaidRefreshing] = useState(false);
  const [isChangingSource, setIsChangingSource] = useState(false);
  const [isChangingStatementSnapshot, setIsChangingStatementSnapshot] =
    useState(false);
  const reloadRef = useRef<{
    ownerId: typeof userId;
    epoch: number;
    startedAt: number;
    request: Promise<void> | null;
  } | null>(null);
  const sourceChangeInflightRef = useRef<Promise<void> | null>(null);
  const statementSnapshotChangeInflightRef = useRef<Promise<void> | null>(null);
  const growthPortfolioReadyKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (initialStatementPortfolio && hasPortfolioHoldings(initialStatementPortfolio)) {
      setStatementPortfolio(initialStatementPortfolio);
    }
  }, [initialStatementPortfolio]);

  const loadFinancialContext = useCallback(async () => {
    if (!userId || !vaultKey || !vaultOwnerToken) {
      return {
        fullBlob: {} as Record<string, unknown>,
        financial: null as Record<string, unknown> | null,
        expectedDataVersion: undefined as number | undefined,
      };
    }

    const cached = peekCachedFinancialDomain(userId);
    const financial =
      cached.financial ??
      (await PersonalKnowledgeModelService.loadDomainData({
        userId,
        domain: "financial",
        vaultKey,
        vaultOwnerToken: vaultOwnerToken || undefined,
      }));

    const expectedDataVersion = cached.dataVersion;

    return {
      fullBlob: financial ? { financial } : ({} as Record<string, unknown>),
      financial: toFinancialDomain(financial),
      expectedDataVersion,
    };
  }, [userId, vaultKey, vaultOwnerToken]);

  const applyFinancialSnapshot = useCallback(
    (params: {
      financial: Record<string, unknown> | null;
      plaidStatus: PlaidPortfolioStatusResponse | null;
      preferredSource?: PortfolioSource | string | null;
    }) => {
      const loadedStatement = params.financial
        ? getStatementPortfolio(params.financial)
        : initialStatementPortfolio && hasPortfolioHoldings(initialStatementPortfolio)
          ? initialStatementPortfolio
          : null;
      const loadedStatementSnapshots = params.financial
        ? getStatementSnapshotOptions(params.financial)
        : [];
      const loadedActiveStatementSnapshotId = params.financial
        ? getActiveStatementSnapshotId(params.financial)
        : null;
      const mirroredPlaidPortfolio = params.financial ? getPlaidPortfolio(params.financial) : null;
      const loadedPlaidPortfolio =
        mirroredPlaidPortfolio ??
        (params.plaidStatus?.aggregate?.portfolio_data as PortfolioData | null | undefined) ??
        null;
      const nextAvailableSources = resolveAvailableSources({
        statementPortfolio: loadedStatement,
        plaidPortfolio: loadedPlaidPortfolio,
      });
      const nextActiveSource = pickPreferredSource({
        preferred:
          params.preferredSource ??
          getStoredActiveSource(params.financial) ??
          params.plaidStatus?.source_preference,
        availableSources: nextAvailableSources,
      });

      startTransition(() => {
        const score = selectLinkedNetWorthScore(params.financial);
        if (isVaultSessionEpochCurrent(vaultEpoch)) {
          setNwsSnapshot(userId && vaultKey && vaultOwnerToken && score
            ? { ownerId: userId, epoch: vaultEpoch, value: score }
            : null);
        }
        setStatementPortfolio(loadedStatement);
        setStatementSnapshots(loadedStatementSnapshots);
        setActiveStatementSnapshotId(loadedActiveStatementSnapshotId);
        setPlaidStatus(params.plaidStatus);
        setPlaidPortfolio(loadedPlaidPortfolio);
        setActiveSource(nextActiveSource);
        setSourceMutationSupported(supportsSourceMutation(params.financial));
      });
    },
    [initialStatementPortfolio, userId, vaultKey, vaultOwnerToken, vaultEpoch]
  );

  const refreshDerivedMarketCaches = useCallback(async () => {
    if (!userId) return;
    CacheSyncService.onPlaidSourceProjected(userId);
    // The sync above drops the warm result through a lazy import, which lands
    // after the run below; without this the run returns the pre-change warm.
    UnlockWarmOrchestrator.invalidateForUser(userId);
    if (!vaultKey || !vaultOwnerToken) return;
    await UnlockWarmOrchestrator.run({
      userId,
      vaultKey,
      vaultOwnerToken,
      routePath:
        typeof window !== "undefined"
          ? `${window.location.pathname}${window.location.search}`
          : undefined,
    }).catch(() => undefined);
  }, [userId, vaultKey, vaultOwnerToken]);

  const reload = useCallback(async function reload(options?: ReloadOptions): Promise<void> {
    if (!isVaultSessionEpochCurrent(vaultEpoch)) return;
    const isBackground = options?.background === true;
    const previous = reloadRef.current;
    const sameSession = previous?.ownerId === userId && previous?.epoch === vaultEpoch;
    if (sameSession && previous.request) {
      if (!options?.force) return previous.request;
      await previous.request;
      if (reloadRef.current?.request) return reloadRef.current.request;
      return reload(options);
    }
    const now = Date.now();
    const minReloadGapMs = isBackground ? 2000 : 400;
    if (!options?.force && sameSession && now - previous.startedAt < minReloadGapMs) return;

    const request = (async () => {
      if (!userId || !vaultOwnerToken) {
        startTransition(() => {
          setPlaidStatus(null);
          setPlaidPortfolio(null);
          setStatementSnapshots([]);
          setActiveStatementSnapshotId(null);
          setIsLoading(false);
        });
        return;
      }

      if (!isBackground) {
        setIsLoading(true);
      }
      setError(null);
      try {
        // Reading is all a reload does. Plaid connections live sealed in the
        // vault, so memory is the only source of their status; the retired
        // server copy used to be re-saved here without a change plan, which
        // the server refused (428) on every unlock.
        const financialContext = await loadFinancialContext();
        if (!isVaultSessionEpochCurrent(vaultEpoch)) return;
        const nextFinancial = financialContext.financial;
        const nextPlaidStatus = buildVaultPlaidStatus(nextFinancial, userId);
        const storedStatementPortfolio = getStatementPortfolio(nextFinancial);
        const desiredSource: PortfolioSource = resolvePreferredPortfolioSource({
          storedActiveSource: getStoredActiveSource(nextFinancial),
          backendPreferredSource: nextPlaidStatus?.source_preference,
          hasStatementPortfolio: hasPortfolioHoldings(storedStatementPortfolio),
          hasPlaidPortfolio: hasPortfolioHoldings(getPlaidPortfolio(nextFinancial)),
        });

        applyFinancialSnapshot({
          financial: nextFinancial,
          plaidStatus: nextPlaidStatus,
          preferredSource: desiredSource,
        });
      } catch {
        startTransition(() => {
          if (isVaultSessionEpochCurrent(vaultEpoch)) setNwsSnapshot(null);
          setError("Portfolio sources are unavailable right now. Please try again.");
        });
      } finally {
        if (!isBackground) {
          startTransition(() => {
            setIsLoading(false);
          });
        }
      }
    })();

    const reloadEntry = { ownerId: userId, epoch: vaultEpoch, startedAt: now, request };
    reloadRef.current = reloadEntry;
    try {
      await request;
    } finally {
      if (reloadRef.current === reloadEntry) {
        reloadRef.current = { ...reloadEntry, request: null };
      }
    }
  }, [applyFinancialSnapshot, loadFinancialContext, userId, vaultOwnerToken, vaultEpoch]);

  useEffect(() => {
    const currentKey = userId ? `${userId}:${vaultEpoch}` : null;
    const background = Boolean(currentKey && seededSessionKeyRef.current === currentKey);
    if (background) {
      seededSessionKeyRef.current = null;
    }
    void reload({ background });
  }, [reload, userId, vaultEpoch]);

  const availableSources = useMemo(
    () =>
      resolveAvailableSources({
        statementPortfolio,
        plaidPortfolio,
      }),
    [plaidPortfolio, statementPortfolio]
  );

  useEffect(() => {
    setActiveSource((current) => pickPreferredSource({ preferred: current, availableSources }));
  }, [availableSources]);

  const freshness = useMemo(
    () => resolvePortfolioFreshness(plaidStatus),
    [plaidStatus]
  );

  const activePortfolio = useMemo(() => {
    if (activeSource === "statement") return statementPortfolio;
    return plaidPortfolio;
  }, [activeSource, plaidPortfolio, statementPortfolio]);
  const canChangePortfolioSource = Boolean(userId && vaultOwnerToken && vaultKey &&
    (!requireCompatibleStoredSource || sourceMutationSupported));

  /**
   * Saves an owner-confirmed change to the financial memory: the change is
   * computed against the latest memory inside the write, and the write
   * replaces the domain so the sealed vault tiers are carried whole.
   */
  const saveFinancialChange = useCallback(
    async (params: {
      source: string;
      transform: (financial: Record<string, unknown>) => Record<string, unknown> | null;
      notReadyMessage: string;
      failureMessage: string;
      reviewedRevision?: number;
    }) => {
      if (!userId || !vaultOwnerToken || !vaultKey) {
        throw new Error("Unlock your Vault before changing your portfolio.");
      }
      const isCurrent = () => isVaultSessionEpochCurrent(vaultEpoch);
      const requireCurrentVault = () => {
        if (!isCurrent()) throw new Error("Unlock your Vault before changing your portfolio.");
      };
      requireCurrentVault();
      let notReady = false;
      const result = await PkmWriteCoordinator.saveMergedDomain({
        userId,
        domain: "financial",
        vaultKey,
        vaultOwnerToken,
        beforeEffect: async () => requireCurrentVault(),
        mayPublish: isCurrent,
        confirmation: {
          confirmedByUser: true,
          surface: confirmationSurface(),
          source: params.source,
        },
        build: (context) => {
          if (requireCompatibleStoredSource && !supportsSourceMutation(context.currentDomainData)) {
            throw new Error("This saved portfolio cannot be changed from Chat.");
          }
          const revision = context.currentEncryptedDomain?.dataVersion ?? context.expectedDataVersion;
          if (params.reviewedRevision !== undefined && params.reviewedRevision !== revision) {
            throw new Error("Your portfolio changed. Review the statement again.");
          }
          const next = params.transform(context.currentDomainData);
          if (!next) {
            notReady = true;
            return {
              domainData: context.currentDomainData,
              summary: buildFinancialDomainSummary(context.currentDomainData),
              mergeDecision: REPLACE_FINANCIAL,
              unchanged: true,
            };
          }
          return {
            domainData: next,
            summary: buildFinancialDomainSummary(next),
            mergeDecision: REPLACE_FINANCIAL,
          };
        },
      });
      requireCurrentVault();
      if (notReady) throw new Error(params.notReadyMessage);
      if (!result.success) {
        throw new Error(
          result.conflict ? "Your portfolio changed elsewhere. Please try again." : params.failureMessage
        );
      }
      return toFinancialDomain(result.fullBlob.financial);
    },
    [userId, vaultKey, vaultOwnerToken, vaultEpoch, requireCompatibleStoredSource]
  );

  useEffect(() => {
    if (!trackPortfolioReady || !userId || isLoading || !activePortfolio || !hasPortfolioHoldings(activePortfolio)) {
      return;
    }

    const nextKey = `${activeSource}:${availableSources.join(",")}`;
    if (growthPortfolioReadyKeyRef.current === nextKey) {
      return;
    }
    growthPortfolioReadyKeyRef.current = nextKey;

    trackGrowthFunnelStepCompleted({
      journey: "investor",
      step: "portfolio_ready",
      portfolioSource: activeSource,
      dedupeKey: `growth:investor:portfolio_ready:${nextKey}`,
      dedupeWindowMs: 5_000,
    });
  }, [activePortfolio, activeSource, availableSources, isLoading, trackPortfolioReady, userId]);

  const changeActiveSource = useCallback(
    async (nextSource: PortfolioSource) => {
      if (nextSource === activeSource) return;
      if (!userId || !vaultOwnerToken || !vaultKey) {
        throw new Error("Unlock your Vault before changing the portfolio source.");
      }
      if (!availableSources.includes(nextSource)) {
        throw new Error("That portfolio source is not ready yet.");
      }
      if (statementSnapshotChangeInflightRef.current) {
        throw new Error("Finish changing the saved statement before selecting another source.");
      }
      if (sourceChangeInflightRef.current) {
        return sourceChangeInflightRef.current;
      }

      const previousSource = activeSource;
      const request = (async () => {
        setIsChangingSource(true);
        try {
          const savedFinancial = await saveFinancialChange({
            source: "portfolio_source_change",
            notReadyMessage: "That portfolio source is not ready yet.",
            failureMessage: "Your portfolio source could not be saved. Please try again.",
            transform: (financial) => {
              const nowIso = new Date().toISOString();
              if (nextSource === "plaid") return setActivePlaidSource(financial, nowIso);
              const snapshotId = getActiveStatementSnapshotId(financial);
              return snapshotId ? setActiveStatementSnapshot(financial, snapshotId, nowIso) : null;
            },
          });

          applyFinancialSnapshot({
            financial: savedFinancial,
            plaidStatus,
            preferredSource: nextSource,
          });
          // Durable vault write and in-memory state are already settled; warm
          // derived market caches and background-reconcile without blocking UI.
          void refreshDerivedMarketCaches().catch(() => undefined);
          void reload({ background: true }).catch(() => undefined);
        } catch (selectionError) {
          // The visible source stays confirmed until the durable write succeeds.
          setActiveSource(previousSource);
          void reload({ background: true });
          throw selectionError;
        } finally {
          setIsChangingSource(false);
        }
      })();

      sourceChangeInflightRef.current = request;
      try {
        await request;
      } finally {
        if (sourceChangeInflightRef.current === request) {
          sourceChangeInflightRef.current = null;
        }
      }
    },
    [
      activeSource,
      applyFinancialSnapshot,
      availableSources,
      plaidStatus,
      saveFinancialChange,
      refreshDerivedMarketCaches,
      reload,
      userId,
      vaultKey,
      vaultOwnerToken,
    ]
  );

  const changeActiveStatementSnapshot = useCallback(
    async (snapshotId: string) => {
      if (!userId || !vaultOwnerToken || !vaultKey) {
        throw new Error("Unlock your Vault to switch statements.");
      }
      if (!statementSnapshots.some((snapshot) => snapshot.id === snapshotId)) {
        throw new Error("That statement snapshot is no longer available.");
      }
      if (sourceChangeInflightRef.current) {
        throw new Error("Finish changing the portfolio source before selecting another statement.");
      }
      if (statementSnapshotChangeInflightRef.current) {
        return statementSnapshotChangeInflightRef.current;
      }

      const request = (async () => {
        setIsChangingStatementSnapshot(true);
        try {
          const savedFinancial = await saveFinancialChange({
            source: "portfolio_statement_change",
            notReadyMessage: "That statement snapshot is no longer available.",
            failureMessage: "Your saved statement could not be selected. Please try again.",
            transform: (financial) =>
              setActiveStatementSnapshot(financial, snapshotId, new Date().toISOString()),
          });
          applyFinancialSnapshot({
            financial: savedFinancial,
            plaidStatus,
            preferredSource: "statement",
          });
          void refreshDerivedMarketCaches().catch(() => undefined);
          void reload({ background: true }).catch(() => undefined);
        } catch (selectionError) {
          void reload({ background: true });
          throw selectionError;
        } finally {
          setIsChangingStatementSnapshot(false);
        }
      })();

      statementSnapshotChangeInflightRef.current = request;
      try {
        await request;
      } finally {
        if (statementSnapshotChangeInflightRef.current === request) {
          statementSnapshotChangeInflightRef.current = null;
        }
      }
    },
    [
      applyFinancialSnapshot,
      plaidStatus,
      saveFinancialChange,
      refreshDerivedMarketCaches,
      reload,
      statementSnapshots,
      userId,
      vaultKey,
      vaultOwnerToken,
    ]
  );

  const reviewStatementDeletion = useCallback(async (snapshotId: string): Promise<StatementDeletionReview> => {
    if (!userId || !vaultOwnerToken || !vaultKey || !isVaultSessionEpochCurrent(vaultEpoch)) {
      throw new Error("Unlock your Vault to review this statement.");
    }
    const context = await PkmDomainResourceService.prepareDomainWriteContext({
      userId, domain: "financial", vaultKey, vaultOwnerToken,
    });
    const revision = context.encryptedDomain?.dataVersion ?? context.expectedDataVersion;
    const statement = getStatementSnapshotOptions(context.domainData).find(option => option.id === snapshotId);
    const next = removeStatementSnapshot(context.domainData, snapshotId, new Date().toISOString());
    if (!isVaultSessionEpochCurrent(vaultEpoch) || revision === undefined || !statement || !next) {
      throw new Error("That statement is unavailable. Choose a saved statement to review.");
    }
    const nextId = getActiveStatementSnapshotId(next);
    const nextStatement = getStatementSnapshotOptions(next).find(option => option.id === nextId);
    return {
      snapshotId, revision,
      statementLabel: reviewedStatementLabel(statement),
      nextActiveLabel: getStoredActiveSource(next) === "plaid" ? "Linked brokerage portfolio" :
        nextStatement ? reviewedStatementLabel(nextStatement) : null,
    };
  }, [userId, vaultKey, vaultOwnerToken, vaultEpoch]);

  const deleteStatementSnapshot = useCallback(
    async (snapshotId: string, reviewedRevision?: number) => {
      if (!userId || !vaultOwnerToken || !vaultKey) {
        throw new Error("Unlock your Vault to delete this statement.");
      }
      if (sourceChangeInflightRef.current || statementSnapshotChangeInflightRef.current) {
        throw new Error("Finish the current portfolio change before deleting a statement.");
      }
      await saveFinancialChange({
        source: "portfolio_statement_delete",
        notReadyMessage: "That statement snapshot is no longer available.",
        failureMessage: "Your saved statement could not be deleted. Please try again.",
        reviewedRevision,
        transform: (financial) =>
          removeStatementSnapshot(financial, snapshotId, new Date().toISOString()),
      });
      await refreshDerivedMarketCaches();
      await reload();
    },
    [refreshDerivedMarketCaches, reload, saveFinancialChange, userId, vaultKey, vaultOwnerToken]
  );

  /** Refreshes every sealed connection now, through the stateless relay. */
  const refreshPlaid = useCallback(async (): Promise<PlaidRefreshActionResult> => {
    if (!userId || !vaultKey || !vaultOwnerToken) {
      throw new Error("Unlock your Vault to refresh your connected accounts.");
    }
    setIsPlaidRefreshing(true);
    try {
      const outcome = await refreshVaultConnections({
        userId,
        vaultKey,
        vaultOwnerToken,
        financial: await loadFinancialForVault({ userId, vaultKey, vaultOwnerToken }),
        force: true,
      });
      if (outcome.saved) await refreshDerivedMarketCaches();
      await reload();
      if (!outcome.saved && (outcome.failed > 0 || outcome.refreshed > 0)) {
        throw new Error("Could not refresh your connected accounts.");
      }
      return { refreshed: outcome.refreshed, needsRelink: outcome.needsRelink };
    } finally {
      setIsPlaidRefreshing(false);
    }
  }, [refreshDerivedMarketCaches, reload, userId, vaultKey, vaultOwnerToken]);

  return {
    isLoading,
    error,
    plaidStatus,
    linkedNetWorthScore: vaultKey && vaultOwnerToken && nwsSnapshot?.ownerId === userId &&
      nwsSnapshot?.epoch === vaultEpoch ? nwsSnapshot.value : null,
    statementPortfolio,
    plaidPortfolio,
    statementSnapshots,
    activeStatementSnapshotId,
    activeSource,
    availableSources,
    activePortfolio,
    freshness,
    isChangingSource,
    isChangingStatementSnapshot,
    canChangePortfolioSource,
    changeActiveSource,
    changeActiveStatementSnapshot,
    deleteStatementSnapshot,
    reviewStatementDeletion,
    refreshPlaid,
    reload,
    isPlaidRefreshing,
  };
}
