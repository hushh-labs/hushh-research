"use client";
import { isNetworkOnline } from "@/lib/runtime/network-status";
import { NativeMailLayer, useNativeMailPaneActive, type MailNativeSection } from "./native-mail-workspace";

import { snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { forgetUnlockedDisplay, keepUnlockedDisplay, peekUnlockedDisplay } from "@/lib/cache/use-sealed-display";
import { accessEnded } from "@/lib/goals/planning-display";
import { withDeadline } from "@/lib/utils/with-deadline";
import mailStyles from "./mail-workspace.module.css";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { ReceiptScrollContinuity } from "./receipt-scroll-continuity";
import { ReceiptCollectionOverview, receiptCollectionOverview } from "./receipt-collection-overview";
import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import { MailActionButton as Button } from "./mail-action-button";
import { Button as MorphyButton } from "@hushh/morphy/ui/button";
import { ChevronRight, Loader2, ScanSearch } from "@/components/icons";
import { SectionHeader } from "@/components/app-ui/page-sections";
import { surfaceDataTableShellClassName } from "@hushh/morphy/ui/surfaces";
import {
  DEFAULT_FILTERS,
  TYPE_FILTERS,
  buildDynamicCategoryOptions,
  filterReceiptRows,
  loadFilterSelection,
  saveFilterSelection,
  type ReceiptFilterSelection,
} from "@/lib/mail/receipt-filters";
import {
  getReceiptCategoryVisual,
  merchantMonogram,
  resolveReceiptIconHint,
  type ReceiptIconHint,
} from "@/lib/mail/receipt-icon-system";
import {
  applyReceiptPreferencesToRows,
  loadReceiptPreferencesWithRevision,
  readCachedReceiptPreferences,
  saveReceiptPreferencesWithRevision,
  upsertReceiptCategoryOverride,
  type ReceiptPreferencesV1,
  type ReceiptPrefsSession,
} from "@/lib/mail/receipt-preferences";
import { ReceiptCategoryPicker, type CategoryPickerOption } from "./receipts/receipt-category-picker";
import type { ReceiptInsight } from "@/lib/mail/receipt-insights";
import { summarizeMonth } from "@/lib/mail/receipt-month-summary";
import { calendarDatePattern, parseReceiptDate } from "@/lib/mail/receipt-date";
import { InsightCard, InsightReviewSheet, InsightsSheet, useCancellationConfirmation, useNoticeInsights } from "./receipts/receipt-insights-ui";
import { ReceiptInvoice } from "./receipts/receipt-invoice";
import { MonthHeader, ReceiptControls, ReceiptRowButton } from "./receipts/receipt-list-ui";
import {
  useReceiptAutoEnrich,
  type ReceiptResolveOutcome,
  type ResolveReceiptHandler,
} from "./receipts/use-receipt-auto-enrich";
import { useReceiptTracking } from "./receipts/receipt-tracking-context";
import { pendingCancellations, setReceiptFiled } from "@/lib/mail/receipt-tracking";
import {
  buildReceiptLogoUrl,
  buildRecentReceiptRows,
  formatReceiptAmount,
  receiptAmountProvenanceLabel,
  receiptSelectionKey,
  receiptStatusLabel,
  receiptAttentionLabel,
  receiptDocumentLabel,
  receiptIdentifierLabel,
  resolveReceiptMerchant,
  formatReceiptPassage,
  type RecentReceiptRow,
  type ReceiptTimelineEvent,
} from "@/lib/profile/gmail-receipt-presentation";
import type {
  ReceiptCategory,
  GmailReceiptSourceEvidence,
  ReceiptListItem,
} from "@/lib/services/gmail-receipts-service";
import { cn } from "@/lib/utils";
import { openExternalUrl } from "@/lib/utils/browser-navigation";
import { getVerifiedReceiptMerchant, resolveVerifiedReceiptMerchantBrand } from "@/lib/mail/receipt-merchant-registry";

const RECEIPT_LOGO_TIMEOUT_MS = 5000;

function resolveFailureCopy(error: unknown): string {
  const code = typeof (error as { code?: unknown })?.code === "string"
    ? (error as { code: string }).code
    : null;
  const status = typeof (error as { status?: unknown })?.status === "number"
    ? (error as { status: number }).status
    : null;
  if (code === "GMAIL_RECEIPT_RESOLVE_BUSY" || status === 503) {
    return "Deep receipt resolution is busy. Please try again shortly.";
  }
  if (
    (error instanceof DOMException && error.name === "TimeoutError") ||
    (error instanceof Error && error.name === "TimeoutError") ||
    code === "GMAIL_RECEIPT_EXTRACTION_TIMEOUT" ||
    code === "GMAIL_RECEIPT_SCAN_TIMEOUT" ||
    status === 504
  ) {
    return "Checking receipt details took too long. Please try again.";
  }
  return "Couldn’t check receipt details right now.";
}

function subscribeToConnectivity(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

function getConnectivitySnapshot(): boolean {
  return isNetworkOnline();
}

export function ReceiptMerchantLogo({
  merchantName,
  logoDomain,
  providerUrlTemplate,
  category = null,
  iconHint = null,
  displayKind = "merchant",
}: {
  merchantName: string;
  logoDomain: string | null;
  providerUrlTemplate?: string | null;
  category?: ReceiptCategory | null;
  iconHint?: ReceiptIconHint | null;
  displayKind?: "merchant" | "category" | "generic";
}) {
  const [failedLogoUrl, setFailedLogoUrl] = useState<string | null>(null);
  const [loadedLogoUrl, setLoadedLogoUrl] = useState<string | null>(null);
  const online = useSyncExternalStore(
    subscribeToConnectivity,
    getConnectivitySnapshot,
    () => true,
  );
  const configuredTemplate =
    providerUrlTemplate === undefined
      ? process.env.NEXT_PUBLIC_RECEIPT_LOGO_URL_TEMPLATE
      : providerUrlTemplate;
  // Privacy gate: buildReceiptLogoUrl allows ONLY reviewed domains in VERIFIED_LOGO_DOMAINS.
  const logoUrl = buildReceiptLogoUrl(configuredTemplate, logoDomain);
  const requestLogo = online && Boolean(logoUrl) && failedLogoUrl !== logoUrl;
  const showFallback = !requestLogo || loadedLogoUrl !== logoUrl;
  // A reviewed brand fallback affects the icon only, never receipt grouping or labels.
  const hasSpecificCategory = Boolean(
    category && category !== "Other" && category !== "Uncategorized",
  );
  const fallbackCategory = hasSpecificCategory
    ? category
    : (logoDomain
        ? resolveVerifiedReceiptMerchantBrand({ merchantName, merchantDomain: logoDomain })?.categoryFallback
        : null) ?? category;
  const hasSpecificVisualCategory = Boolean(
    fallbackCategory && fallbackCategory !== "Other" && fallbackCategory !== "Uncategorized",
  );
  const effectiveHint =
    iconHint && iconHint !== "general"
      ? iconHint
      : resolveReceiptIconHint(null, fallbackCategory);
  const visual = getReceiptCategoryVisual(effectiveHint, fallbackCategory);
  const FallbackIcon = visual.icon;
  const monogramText =
    showFallback &&
    !logoDomain &&
    displayKind === "merchant" &&
    !hasSpecificVisualCategory &&
    effectiveHint === "general"
      ? merchantMonogram(merchantName)
      : null;

  useEffect(() => {
    if (!requestLogo || loadedLogoUrl === logoUrl) return;
    const timeout = window.setTimeout(() => setFailedLogoUrl(logoUrl), RECEIPT_LOGO_TIMEOUT_MS);
    return () => window.clearTimeout(timeout);
  }, [requestLogo, loadedLogoUrl, logoUrl]);

  const logoKind = !showFallback
    ? "brand"
    : monogramText
      ? "monogram"
      : hasSpecificVisualCategory || effectiveHint !== "general"
        ? "category"
        : "fallback";

  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative inline-flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-[10px] border border-[color:var(--app-card-border-standard)] shadow-[var(--shadow-xs)]",
        monogramText
          ? visual.monogramBgClass
          : "bg-[color:var(--app-card-surface-compact)] text-muted-foreground",
      )}
      data-logo-kind={logoKind}
      data-receipt-category={category || undefined}
      data-slot="receipt-merchant-logo"
      title={showFallback ? undefined : merchantName}
    >
      {showFallback ? (
        monogramText ? (
          <span className="text-[12px] font-semibold tracking-tight">{monogramText}</span>
        ) : (
          <FallbackIcon
            className={`size-[18px] ${visual.toneClass}`}
            weight="regular"
          />
        )
      ) : null}
      {requestLogo ? (
        // A repeated merchant uses an identical domain-only URL so the
        // browser/WebView and provider can reuse their normal HTTP caches.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          alt=""
          aria-hidden="true"
          className={cn("absolute inset-0 h-full w-full bg-white object-contain p-1.5", showFallback && "opacity-0")}
          decoding="async"
          loading="eager"
          onError={() => setFailedLogoUrl(logoUrl)}
          onLoad={() => setLoadedLogoUrl(logoUrl)}
          referrerPolicy="no-referrer"
          src={logoUrl!}
        />
      ) : null}
    </span>
  );
}

function ReceiptResolveAction({
  online,
  resolving,
  error,
  note,
  onResolve,
}: {
  online: boolean;
  resolving: boolean;
  error: string | null;
  note: string | null;
  onResolve: () => void;
}) {
  return (
    <div
      className={cn(
        "space-y-2",
        error &&
          "rounded-[var(--app-card-radius-standard)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-compact)] px-4 py-3 text-sm",
      )}
      data-testid="receipt-resolve-section"
    >
      {error ? (
        <p className="text-muted-foreground" role="status">
          {error}
        </p>
      ) : null}
      <Button
        className={`${mailStyles.wideAction} min-h-11 w-full`}
        data-testid="receipt-resolve-button"
        aria-busy={resolving}
        disabled={!online || resolving}
        type="button"
        variant="outline"
        onClick={onResolve}
      >
        {resolving ? (
          <>
            <Loader2 aria-hidden="true" className="mr-2 size-4 animate-spin" />
            Checking details
          </>
        ) : error ? (
          "Try again"
        ) : (
          <>
            <ScanSearch aria-hidden="true" className="mr-2 size-4" />
            Resolve details
          </>
        )}
      </Button>
      {!online ? (
        <p className="text-xs text-muted-foreground" role="status">
          Connect to the internet to check attachments or thread details.
        </p>
      ) : !error && note ? (
        <p className="text-xs text-muted-foreground" role="status">
          {note}
        </p>
      ) : null}
    </div>
  );
}

function ReceiptMerchantVisit({ homepageUrl }: { homepageUrl: string }) {
  const [openError, setOpenError] = useState(false);
  return (
    <div className="space-y-2">
      <Button
        className={`${mailStyles.wideAction} min-h-11 w-full`}
        data-voice-control-id="visit_receipt_merchant"
        type="button"
        variant="outline"
        onClick={() => {
          setOpenError(false);
          try {
            openExternalUrl(homepageUrl);
          } catch {
            setOpenError(true);
          }
        }}
      >
        Visit merchant
      </Button>
      {openError ? (
        <p className="text-xs text-muted-foreground" role="status">
          We couldn’t open the merchant website. Please try again.
        </p>
      ) : null}
    </div>
  );
}

function receiptTimestamp(row: RecentReceiptRow): number {
  const timestamp = row.receiptDate ? parseReceiptDate(row.receiptDate).getTime() : NaN;
  return Number.isNaN(timestamp) ? Number.NEGATIVE_INFINITY : timestamp;
}

function formatReceiptRowDate(value: string | null): string | null {
  if (!value) return null;
  const date = parseReceiptDate(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat(undefined, {
    day: "numeric",
    month: "short",
  }).format(date);
}

function receiptSecondaryLabel(row: RecentReceiptRow): string | null {
  const category = row.displayKind === "merchant" ? row.secondaryDetail : null;
  const date = formatReceiptRowDate(row.receiptDate);
  return [category, date].filter(Boolean).join(" · ") || null;
}

type ReceiptMonthGroup = {
  key: string;
  label: string;
  rows: RecentReceiptRow[];
};

function groupReceiptRowsByMonth(
  rows: readonly RecentReceiptRow[],
): ReceiptMonthGroup[] {
  const groups = new Map<string, ReceiptMonthGroup>();
  const monthFormat = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" });

  for (const row of rows) {
    const date = row.receiptDate ? parseReceiptDate(row.receiptDate) : null;
    const validDate = date && !Number.isNaN(date.getTime()) ? date : null;
    const key = validDate
      ? `${validDate.getFullYear()}-${String(validDate.getMonth() + 1).padStart(2, "0")}`
      : "date-unavailable";
    const existing = groups.get(key);
    if (existing) {
      existing.rows.push(row);
    } else {
      groups.set(key, { key, label: validDate ? monthFormat.format(validDate) : "Date unavailable", rows: [row] });
    }
  }

  return [...groups.values()];
}

function receiptTimelineLabel(event: ReceiptTimelineEvent): string {
  return receiptStatusLabel(event.status) ||
    receiptDocumentLabel(event.documentKind) ||
    {
      purchase: "Purchase update",
      fulfillment: "Fulfilment update",
      refund: "Refund",
      cancellation: "Cancellation",
      unknown: "Receipt update",
    }[event.eventKind];
}

export function GmailRecentReceipts({
  accountKey,
  headingId,
  receipts,
  savedRows,
  sourceKeyAliases,
  loadReceiptDetail,
  mailboxEmail,
  onReceiptDetailLoaded,
  title = "Recent receipts",
  showOverview = false,
  nativePresentation = true,
  openRequest = null,
  reviewRequest = null,
  showInsights = true,
  prefsSession = null,
  onSaveCategoryOverride,
  resolvingKeys,
  onResolveReceipt,
  isScanning = false,
  autoEnrichActive = true,
}: {
  accountKey: string | null | undefined;
  /** Renders a section heading; the current receipts view shows its own header instead. */
  headingId?: string;
  title?: string;
  showOverview?: boolean;
  nativePresentation?: boolean;
  /** Opens one receipt's detail, for example from a recurring bill's evidence. */
  openRequest?: { key: string; nonce: number } | null;
  /** Opens one finding's review, for example from the Overview's "Open in Receipts". Handled once per request. */
  reviewRequest?: { id: string; nonce: number } | null;
  /** Earlier saved history belongs to another Mail account, so it never raises current insights. */
  showInsights?: boolean;
  prefsSession?: ReceiptPrefsSession | null;
  onSaveCategoryOverride?: (choice: {
    category: string;
    iconHint: ReceiptIconHint;
    scope: "merchant" | "receipt";
    merchantName: string | null;
    receiptKey: string;
  }) => Promise<void> | void;
  /** Source keys currently undergoing on-demand deep resolution. */
  resolvingKeys?: ReadonlySet<string> | readonly string[];
  /** On-demand deep resolver for receipts with resolvable signals. */
  onResolveReceipt?: ResolveReceiptHandler;
  /** Pauses frugal background auto-enrich while a live scan is running. */
  isScanning?: boolean;
  /** Gates frugal background auto-enrich to when Receipts is active. */
  autoEnrichActive?: boolean;
  receipts: readonly ReceiptListItem[];
  savedRows?: readonly RecentReceiptRow[];
  sourceKeyAliases?: Readonly<Record<string, string>>;
  mailboxEmail?: string | null;
  loadReceiptDetail: (
    sourceId: string,
    signal: AbortSignal,
    invoiceIndex?: number,
  ) => Promise<{
    invoice_pdf?: { index: number; base64: string };
    item: ReceiptListItem;
    email_excerpt?: {
      kind?: string;
      label: string;
      text: string;
      truncated?: boolean;
    } | null;
    source_evidence?: GmailReceiptSourceEvidence[];
    live_unavailable?: string;
  }>;
  onReceiptDetailLoaded?: (item: ReceiptListItem) => void;
}) {
  const nativePaneActive = useNativeMailPaneActive("receipts");
  const nativeActive = nativePresentation && nativePaneActive;
  const [selectedRowId, setSelectedRowId] = useState<string | null>(null);
  const [selectedReceiptKey, setSelectedReceiptKey] = useState<string | null>(
    null,
  );
  const selectedRowTriggerRef = useRef<HTMLElement | null>(null);
  const [receiptDetail, setReceiptDetail] = useState<ReceiptListItem | null>(
    null,
  );
  const [emailExcerpt, setEmailExcerpt] = useState<{
    label: string;
    text: string;
  } | null>(null);
  const [sourceEvidence, setSourceEvidence] = useState<
    GmailReceiptSourceEvidence[]
  >([]);
  const [detailLoading, setDetailLoading] = useState(false);
  // False while the last answer stands in for the current one. Changes wait for the current one.
  const [detailCurrent, setDetailCurrent] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [liveUnavailable, setLiveUnavailable] = useState<string | null>(null);
  const [detailAttempt, setDetailAttempt] = useState(0);
  const online = useSyncExternalStore(
    subscribeToConnectivity,
    getConnectivitySnapshot,
    () => true,
  );
  const [autoResolvingKeys, setAutoResolvingKeys] = useState<readonly string[]>([]);
  const [manualResolvingKeys, setManualResolvingKeys] = useState<readonly string[]>([]);
  const [localResolvedEnrichment, setLocalResolvedEnrichment] = useState<
    Readonly<Record<string, "resolved" | "unavailable">>
  >({});
  const [resolveError, setResolveError] = useState<string | null>(null);
  const [resolveNote, setResolveNote] = useState<string | null>(null);
  const activeDetailKeyRef = useRef<string | null>(null);
  activeDetailKeyRef.current = selectedReceiptKey;
  const manualResolveAbortRef = useRef<{ controller: AbortController; key: string } | null>(null);
  const setAutoResolving = useCallback((key: string, active: boolean) => {
    setAutoResolvingKeys((prev) => {
      const has = prev.includes(key);
      if (active === has) return prev;
      return active ? [...prev, key] : prev.filter((item) => item !== key);
    });
  }, []);
  const setManualResolving = useCallback((key: string, active: boolean) => {
    setManualResolvingKeys((prev) => {
      const has = prev.includes(key);
      if (active === has) return prev;
      return active ? [...prev, key] : prev.filter((item) => item !== key);
    });
  }, []);
  const abortManualResolve = useCallback(() => {
    const activeResolve = manualResolveAbortRef.current;
    if (!activeResolve) return;
    manualResolveAbortRef.current = null;
    activeResolve.controller.abort();
    setManualResolving(activeResolve.key, false);
  }, [setManualResolving]);
  const resolvingSet = useMemo(() => {
    const set = new Set<string>([...autoResolvingKeys, ...manualResolvingKeys]);
    if (resolvingKeys) {
      for (const key of resolvingKeys) set.add(key);
    }
    return set;
  }, [autoResolvingKeys, manualResolvingKeys, resolvingKeys]);
  const isRowResolving = useCallback(
    (row: RecentReceiptRow) =>
      resolvingSet.has(row.primaryReceiptKey) ||
      row.sourceReceiptKeys.some((key) => resolvingSet.has(key)),
    [resolvingSet],
  );
  const tracking = useReceiptTracking();
  // Live source IDs can rotate. Persist the same event reference used when
  // the encrypted snapshot replaces a live row, and project it back in memory.
  const eventBySource = useMemo(() => {
    const keys = new Map(Object.entries(sourceKeyAliases ?? {}).map(([event, source]) => [source, event]));
    for (const item of receipts) if (item.event_id && item.source_id) keys.set(item.source_id, item.event_id);
    return keys;
  }, [sourceKeyAliases, receipts]);
  const filed = useMemo(() => {
    const keys = new Set(showInsights ? tracking?.doc?.filed : undefined);
    for (const [source, event] of eventBySource) if (keys.has(event)) keys.add(source);
    return keys;
  }, [showInsights, tracking?.doc?.filed, eventBySource]);
  const [filingFailed, setFilingFailed] = useState(false);
  const [search, setSearch] = useState("");
  const [selection, setSelection] = useState<ReceiptFilterSelection>(DEFAULT_FILTERS);
  const [preferences, setPreferences] = useState<ReceiptPreferencesV1 | null>(null);
  const prefsRevisionRef = useRef(0);
  const [categoryPending, setCategoryPending] = useState(false);
  const prefsMutationEpochRef = useRef(0);
  const [categoryPickerOpen, setCategoryPickerOpen] = useState(false);
  const [categorySaveError, setCategorySaveError] = useState<string | null>(null);
  const prefsUserId = prefsSession?.userId ?? null;
  const prefsVaultKey = prefsSession?.vaultKey ?? null;
  const prefsOwnerToken = prefsSession?.vaultOwnerToken ?? null;
  const prefsMailbox = prefsSession?.privateMailbox;
  const prefsMailboxKey = prefsMailbox ? `${prefsMailbox.accountId}:${prefsMailbox.credentialId}` : "";
  const prefsSessionRef = useRef(prefsSession);
  prefsSessionRef.current = prefsSession;
  const filterScope =
    prefsUserId || accountKey ? `${prefsUserId ?? ""}\u0000${accountKey ?? ""}` : null;
  useEffect(() => {
    setSelection(loadFilterSelection(filterScope));
  }, [filterScope]);
  const previousAccountKeyRef = useRef(accountKey);
  useEffect(() => {
    setLocalResolvedEnrichment({});
    if (previousAccountKeyRef.current === accountKey) return;
    previousAccountKeyRef.current = accountKey;
    abortManualResolve();
    setAutoResolvingKeys([]);
    setManualResolvingKeys([]);
    setSelectedRowId(null);
    setSelectedReceiptKey(null);
    setCategoryPickerOpen(false);
    setCategorySaveError(null);
    setResolveError(null);
    setResolveNote(null);
    setReceiptDetail(null);
    setEmailExcerpt(null);
    setSourceEvidence([]);
    setDetailError(null);
    setLiveUnavailable(null);
  }, [accountKey, abortManualResolve]);
  useEffect(() => {
    let active = true;
    const loadEpoch = ++prefsMutationEpochRef.current;
    setCategoryPending(false);
    let remoteLoaded = false;
    if (!prefsUserId || !prefsVaultKey || !prefsOwnerToken || !accountKey) {
      setPreferences(null);
      prefsRevisionRef.current = 0;
      return () => { active = false; };
    }
    const session: ReceiptPrefsSession = {
      userId: prefsUserId,
      vaultKey: prefsVaultKey,
      vaultOwnerToken: prefsOwnerToken,
      privateMailbox: prefsMailbox,
      isCurrent: () => active && (prefsSessionRef.current?.isCurrent?.() ?? true),
    };
    void readCachedReceiptPreferences(session, accountKey).then((cached) => {
      if (active && !remoteLoaded && prefsMutationEpochRef.current === loadEpoch && cached?.prefs) {
        setPreferences(cached.prefs);
        prefsRevisionRef.current = cached.revision;
      }
    });
    void loadReceiptPreferencesWithRevision(session, accountKey).then((loaded) => {
      if (active && prefsMutationEpochRef.current === loadEpoch) {
        remoteLoaded = true;
        setPreferences(loaded.prefs);
        prefsRevisionRef.current = loaded.revision;
      }
    });
    return () => { active = false; };
  }, [prefsUserId, prefsVaultKey, prefsOwnerToken, prefsMailboxKey, prefsMailbox, accountKey]);
  const [pageNavigation, setPageNavigation] = useState({ page: 1, revision: 0 });
  const displayPage = pageNavigation.page;
  const setDisplayPage = (page: number) => setPageNavigation(previous => ({ page, revision: previous.revision + 1 }));
  const rawMailRows = useMemo(
    () => savedRows ?? buildRecentReceiptRows(receipts, accountKey),
    [accountKey, receipts, savedRows],
  );
  const mailRows = useMemo(
    () => applyReceiptPreferencesToRows(rawMailRows, preferences),
    [rawMailRows, preferences],
  );
  const rows = mailRows;
  const categoryOptions = useMemo(() => buildDynamicCategoryOptions(rows), [rows]);
  useEffect(() => {
    const selectedCategory = selection.category ?? "all";
    if (
      selectedCategory !== "all" &&
      rows.length > 0 &&
      !categoryOptions.some((opt) => opt.value.toLowerCase() === selectedCategory.toLowerCase())
    ) {
      const healed = { ...selection, category: "all" };
      setSelection(healed);
      saveFilterSelection(healed, filterScope);
    }
  }, [categoryOptions, filterScope, rows.length, selection]);
  const pickerOptions = useMemo<CategoryPickerOption[]>(() => {
    const byKey = new Map<string, CategoryPickerOption>();
    for (const opt of categoryOptions) {
      byKey.set(opt.value.toLowerCase(), {
        label: opt.label,
        count: opt.count,
        iconHint: opt.iconHint,
      });
    }
    for (const custom of preferences?.custom_categories ?? []) {
      const key = custom.label.toLowerCase();
      if (!byKey.has(key)) {
        byKey.set(key, { label: custom.label, count: 0, iconHint: custom.icon_hint });
      }
    }
    return [...byKey.values()].sort(
      (a, b) => b.count - a.count || a.label.localeCompare(b.label),
    );
  }, [categoryOptions, preferences]);
  const selectedRow = useMemo(
    () => rows.find((row) => row.id === selectedRowId || Boolean(selectedReceiptKey && row.sourceReceiptKeys.includes(sourceKeyAliases?.[selectedReceiptKey] ?? selectedReceiptKey))) || null,
    [rows, selectedRowId, selectedReceiptKey, sourceKeyAliases],
  );
  const canEditCategory = Boolean(prefsSession || onSaveCategoryOverride);
  const selectedMerchantCount = useMemo(() => {
    if (!selectedRow || selectedRow.displayKind !== "merchant") return 0;
    const key = selectedRow.merchantName.trim().toLowerCase();
    return rows.filter(
      (row) => row.displayKind === "merchant" && row.merchantName.trim().toLowerCase() === key,
    ).length;
  }, [rows, selectedRow]);
  const handleSaveCategoryChoice = useCallback(
    async (choice: { category: string; iconHint: ReceiptIconHint; scope: "merchant" | "receipt" }) => {
      if (!selectedRow) return;
      const targetReceiptKey = selectedRow.primaryReceiptKey;
      const merchantName = selectedRow.displayKind === "merchant" ? selectedRow.merchantName : null;
      const previousPrefs = preferences;
      const previousDetail = receiptDetail;
      const nextPrefs = upsertReceiptCategoryOverride(previousPrefs, {
        scope: choice.scope,
        merchantName,
        receiptKey: targetReceiptKey,
        category: choice.category,
        iconHint: choice.iconHint,
      });
      const mutationEpoch = ++prefsMutationEpochRef.current;
      setCategoryPending(true);
      // Frame-1 optimistic update: apply category & close picker at 0ms, persist in background.
      setCategorySaveError(null);
      setCategoryPickerOpen(false);
      setPreferences(nextPrefs);
      setReceiptDetail((prev) =>
        prev ? { ...prev, category: choice.category, icon_hint: choice.iconHint } : prev,
      );
      try {
        if (prefsSession && accountKey) {
          const saved = await saveReceiptPreferencesWithRevision(prefsSession, accountKey, nextPrefs, {
            expectedRevision: prefsRevisionRef.current,
            previous: previousPrefs,
          });
          if (prefsMutationEpochRef.current === mutationEpoch) {
            prefsRevisionRef.current = saved.revision;
            setPreferences(saved.prefs);
          }
        } else if (onSaveCategoryOverride) {
          await onSaveCategoryOverride({
            ...choice,
            merchantName,
            receiptKey: targetReceiptKey,
          });
        }
      } catch (err) {
        if (prefsMutationEpochRef.current === mutationEpoch) {
          setPreferences(previousPrefs);
          if (activeDetailKeyRef.current === targetReceiptKey) {
            setReceiptDetail(previousDetail);
            setCategorySaveError(
              err instanceof Error && err.message ? err.message : "Could not save category.",
            );
            setCategoryPickerOpen(true);
          }
        }
      } finally {
        if (prefsMutationEpochRef.current === mutationEpoch) setCategoryPending(false);
      }
    },
    [accountKey, onSaveCategoryOverride, preferences, prefsSession, receiptDetail, selectedRow],
  );
  const filteredRows = useMemo(
    () => filterReceiptRows(rows, selection, search, new Date(), filed).sort((left, right) => receiptTimestamp(right) - receiptTimestamp(left)),
    [rows, search, selection, filed],
  );
  const changeSelection = (next: ReceiptFilterSelection) => {
    setSelection(next);
    saveFilterSelection(next, filterScope);
    setDisplayPage(1);
  };
  const { insights, caption: insightCaption, canRetry: insightCanRetry, retry: retryInsights } = useNoticeInsights(mailRows);
  useCancellationConfirmation(mailRows);
  const waiting = tracking?.doc ? pendingCancellations(tracking.doc) : [];
  const [insightsOpen, setInsightsOpen] = useState(false);
  const [reviewing, setReviewing] = useState<ReceiptInsight | null>(null);
  const monthSummaries = useMemo(() => {
    return new Map(groupReceiptRowsByMonth(filteredRows).map(({ key, rows }) => [key, summarizeMonth(rows)]));
  }, [filteredRows]);
  const openReceipt = useCallback((receiptKey: string) => {
    const row = rows.find((item) => item.sourceReceiptKeys.includes(sourceKeyAliases?.[receiptKey] ?? receiptKey));
    if (!row) return;
    selectedRowTriggerRef.current = null;
    setInsightsOpen(false);
    setReviewing(null);
    setSelectedRowId(row.id);
    setSelectedReceiptKey(sourceKeyAliases?.[receiptKey] ?? receiptKey);
  }, [rows, sourceKeyAliases]);
  useEffect(() => { if (openRequest) openReceipt(openRequest.key); }, [openRequest]); // eslint-disable-line react-hooks/exhaustive-deps
  // The finding may not be loaded yet when the request arrives, so this waits for it and then opens it once.
  const handledReview = useRef<number | null>(null);
  useEffect(() => {
    if (!reviewRequest || handledReview.current === reviewRequest.nonce) return;
    const match = insights.find((insight) => insight.id === reviewRequest.id);
    if (!match) return;
    handledReview.current = reviewRequest.nonce;
    setInsightsOpen(false);
    setReviewing(match);
  }, [reviewRequest, insights]);
  const pageCount = Math.max(1, Math.ceil(filteredRows.length / 10));
  const requestedPage = Math.min(displayPage, pageCount);
  const scope = `${search}\u0000${selection.date}:${selection.type}:${selection.category ?? "all"}\u0000${requestedPage}\u0000${pageNavigation.revision}`;
  const [windowState, setWindowState] = useState({ rows: filteredRows, scope, first: filteredRows[0]?.id, start: 0 });
  let start = windowState.start;
  if (windowState.rows !== filteredRows || windowState.scope !== scope) {
    const root = typeof document === "undefined" ? null : document.querySelector('[data-app-scroll-root="true"]') ?? document.scrollingElement;
    const priorPosition = windowState.first ? filteredRows.findIndex(row => row.id === windowState.first) : -1;
    start = windowState.scope === scope && root && root.scrollTop > 0 && priorPosition >= 0 ? priorPosition : (requestedPage - 1) * 10;
    setWindowState({ rows: filteredRows, scope, first: filteredRows[start]?.id, start });
  }
  const currentPage = Math.floor(start / 10) + 1;
  const visibleRows = filteredRows.slice(start, start + 10);

  const visibleGroups = useMemo(
    () => groupReceiptRowsByMonth(visibleRows),
    [visibleRows],
  );
  const handleAutoResolvedItem = useCallback(
    (key: string, result: ReceiptResolveOutcome) => {
      if (result.status === "resolved" && result.item) {
        setLocalResolvedEnrichment((prev) => ({ ...prev, [key]: "resolved" }));
        if (activeDetailKeyRef.current === key) {
          setReceiptDetail(result.item);
          onReceiptDetailLoaded?.(result.item);
        }
      } else {
        setLocalResolvedEnrichment((prev) => ({ ...prev, [key]: "unavailable" }));
      }
    },
    [onReceiptDetailLoaded],
  );
  useReceiptAutoEnrich({
    enabled: Boolean(autoEnrichActive && online && !isScanning && onResolveReceipt),
    visibleRows,
    accountKey,
    onResolveReceipt,
    onResolvingChange: setAutoResolving,
    onResolvedItem: handleAutoResolvedItem,
  });
  const selectedListReceipt = useMemo(
    () =>
      receipts.find(
        (receipt) => receiptSelectionKey(receipt) === selectedReceiptKey,
      ) || null,
    [receipts, selectedReceiptKey],
  );
  const selectedReceiptAvailable = Boolean(selectedListReceipt || (savedRows && selectedRow?.sourceReceiptKeys.includes(selectedReceiptKey ?? "")));

  useEffect(() => {
    if (selectedRow && selectedReceiptKey && !selectedRow.sourceReceiptKeys.includes(selectedReceiptKey))
      setSelectedReceiptKey(sourceKeyAliases?.[selectedReceiptKey] && selectedRow.sourceReceiptKeys.includes(sourceKeyAliases[selectedReceiptKey]!) ? sourceKeyAliases[selectedReceiptKey]! : selectedRow.primaryReceiptKey);
  }, [selectedRow, selectedReceiptKey, sourceKeyAliases]);

  useEffect(() => {
    if (displayPage > pageCount) setDisplayPage(pageCount);
  }, [displayPage, pageCount]);

  // Before paint, so a receipt opened before never shows a frame without its details.
  useLayoutEffect(() => {
    if (!selectedReceiptKey || !selectedReceiptAvailable) {
      setReceiptDetail(null);
      setEmailExcerpt(null);
      setSourceEvidence([]);
      setDetailLoading(false);
      setDetailError(null);
      setLiveUnavailable(null);
      return;
    }

    const controller = new AbortController();
    const owner = snapshotValidatedAuthSessionOwner()?.userId;
    const copyKey = `receipt-detail:${accountKey}:${selectedReceiptKey}`;
    type Detail = Awaited<ReturnType<typeof loadReceiptDetail>>;
    const show = (detail: Detail | null) => {
      setReceiptDetail(detail?.item ?? null);
      setLiveUnavailable(detail?.live_unavailable ?? null);
      setSourceEvidence(detail?.source_evidence || []);
      // Only email provenance may be labelled Email preview. A useful detail
      // can come from an attached invoice and remains in the structured rows.
      const excerpt = detail?.email_excerpt?.text?.trim() ? detail.email_excerpt : null;
      const text = excerpt?.text ?? detail?.item.cleaned_preview;
      setEmailExcerpt(text ? { label: excerpt?.label || "Email preview", text } : null);
    };
    const saved = peekUnlockedDisplay<Detail>(owner, copyKey);
    show(saved);
    setDetailCurrent(false);
    setDetailError(null);
    setDetailLoading(!saved);
    void withDeadline(loadReceiptDetail(selectedReceiptKey, controller.signal), Date.now() + 30_000)
      .then((detail) => {
        if (controller.signal.aborted) return;
        show(detail);
        setDetailCurrent(true);
        if (!detail.live_unavailable) keepUnlockedDisplay(owner, copyKey, detail);
        onReceiptDetailLoaded?.(detail.item);
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        if (accessEnded(error)) {
          forgetUnlockedDisplay(owner, copyKey);
          show(null);
        }
        setDetailError(
          error instanceof Error && error.name === "TimeoutError"
            ? "Opening the original receipt took too long."
            : error instanceof Error && error.message.trim()
              ? error.message
              : "We couldn't load this receipt right now.",
        );
        setDetailLoading(false);
        controller.abort();
      })
      .finally(() => {
        if (!controller.signal.aborted) setDetailLoading(false);
      });

    return () => controller.abort();
  }, [
    accountKey,
    detailAttempt,
    loadReceiptDetail,
    onReceiptDetailLoaded,
    selectedReceiptAvailable,
    selectedReceiptKey,
  ]);

  const closeDetail = useCallback(() => {
    abortManualResolve();
    setCategoryPickerOpen(false);
    setCategorySaveError(null);
    setSelectedRowId(null);
    setSelectedReceiptKey(null);
    setReceiptDetail(null);
    setEmailExcerpt(null);
    setSourceEvidence([]);
    setDetailError(null);
    setResolveError(null);
    setResolveNote(null);
    window.requestAnimationFrame(() => {
      selectedRowTriggerRef.current?.focus({ preventScroll: true });
    });
  }, [abortManualResolve]);

  useEffect(() => {
    abortManualResolve();
    setFilingFailed(false);
    setResolveError(null);
    setResolveNote(null);
    setCategorySaveError(null);
  }, [selectedReceiptKey, abortManualResolve]);

  useEffect(
    () => () => {
      abortManualResolve();
    },
    [abortManualResolve],
  );

  const handleManualResolve = useCallback(async () => {
    if (!selectedReceiptKey || !onResolveReceipt || !online) return;
    if (manualResolveAbortRef.current) return;
    const targetKey = selectedReceiptKey;
    const controller = new AbortController();
    manualResolveAbortRef.current = { controller, key: targetKey };
    setResolveError(null);
    setResolveNote(null);
    setManualResolving(targetKey, true);
    try {
      const result = await withDeadline(
        onResolveReceipt(targetKey, { signal: controller.signal }),
        Date.now() + 70_000,
      );
      if (controller.signal.aborted || activeDetailKeyRef.current !== targetKey) return;
      if (result.status === "resolved" && result.item) {
        setReceiptDetail(result.item);
        onReceiptDetailLoaded?.(result.item);
        setLocalResolvedEnrichment((prev) => ({ ...prev, [targetKey]: "resolved" }));
      } else {
        setLocalResolvedEnrichment((prev) => ({ ...prev, [targetKey]: "unavailable" }));
        setResolveNote("No additional details were found in attachments or thread.");
      }
    } catch (error) {
      if (controller.signal.aborted || activeDetailKeyRef.current !== targetKey) return;
      controller.abort();
      setResolveError(resolveFailureCopy(error));
    } finally {
      if (manualResolveAbortRef.current?.controller === controller) {
        manualResolveAbortRef.current = null;
        setManualResolving(targetKey, false);
      }
    }
  }, [onReceiptDetailLoaded, onResolveReceipt, online, selectedReceiptKey, setManualResolving]);

  const receiptDate = receiptDetail
    ? formatReceiptDate(
        receiptDetail.receipt_date ||
          receiptDetail.gmail_internal_date ||
          receiptDetail.created_at,
      )
    : null;
  const detailIdentity = receiptDetail ? resolveReceiptMerchant(receiptDetail) : null;
  const detailKind = selectedRow?.documentKind || receiptDetail?.document_kind;
  const detailStatus = selectedRow?.status || receiptDetail?.status || null;
  const settlementUnconfirmed =
    (detailStatus === "paid" && selectedRow?.paymentConfirmed !== true) ||
    (detailStatus === "refunded" && selectedRow?.refundConfirmed !== true);
  // A saved detail has no live sender/domain evidence. Keep its reviewed key
  // authoritative instead of promoting a formerly rejected label-only match.
  const detailBrand = liveUnavailable && savedRows
    ? getVerifiedReceiptMerchant(selectedRow?.brandKey)
    : detailIdentity;
  const sender = receiptDetail
    ? [receiptDetail.from_name, receiptDetail.from_email]
        .map((value) => String(value || "").trim())
        .filter(Boolean)
        .filter((value, index, values) => values.indexOf(value) === index)
        .join(" · ")
    : "";

  const detailLineItems = receiptDetail?.line_items?.length
    ? receiptDetail.line_items
    : selectedRow?.lineItems ?? [];
  const detailSourceLabel = receiptAmountProvenanceLabel(
    receiptDetail?.amount_provenance ?? selectedRow?.amountProvenance ?? null,
    receiptDetail?.extraction_tier ?? selectedRow?.extractionTier ?? null,
  );
  const selectedEnrichment =
    (selectedReceiptKey ? localResolvedEnrichment[selectedReceiptKey] : undefined) ??
    (selectedRow?.enrichmentState === "resolved" || receiptDetail?.enrichment_state === "resolved"
      ? "resolved"
      : selectedRow?.enrichmentState ?? receiptDetail?.enrichment_state ?? "none");
  const selectedSignals = selectedRow?.resolvableSignals?.length
    ? selectedRow.resolvableSignals
    : (receiptDetail?.resolvable_signals ?? []);
  const showResolveAction = Boolean(
    onResolveReceipt && selectedSignals.length > 0 && selectedEnrichment !== "resolved",
  );
  const isFiled = selectedRow?.sourceReceiptKeys.some(key => filed.has(key)) ?? false;
  const isSelectedResolving = Boolean(
    selectedReceiptKey &&
      (resolvingSet.has(selectedReceiptKey) || (selectedRow && isRowResolving(selectedRow))),
  );

  const openRow = (row: RecentReceiptRow, trigger: HTMLButtonElement) => {
    selectedRowTriggerRef.current = trigger;
    setSelectedRowId(row.id);
    setSelectedReceiptKey(row.primaryReceiptKey);
  };

  const fallback = (
    <ReceiptScrollContinuity scope={scope}>
      {showOverview ? <ReceiptCollectionOverview rows={rows} /> : null}
      {headingId ? <SectionHeader id={headingId} title={title} /> : null}
      {showInsights && (insights[0] || waiting.length) ? (
        <InsightCard
          key={insights[0]?.id}
          rows={rows}
          onOpenReceipt={openRow}
          insight={insights[0] ?? null}
          total={insights.length}
          onSeeAll={() => setInsightsOpen(true)}
          onReview={setReviewing}
          caption={insightCaption}
          onTryAgain={insightCanRetry ? retryInsights : null}
          waitingNote={!insights.length && waiting.length ? {
            title: `${waiting.length} cancellation${waiting.length === 1 ? "" : "s"} waiting for the provider`,
            detail: "Savings count only after each provider confirms the change.",
          } : null}
        />
      ) : null}
      <ReceiptControls
        compact={showInsights && Boolean(tracking)}
        search={search}
        onSearch={(value) => { setSearch(value); setDisplayPage(1); }}
        selection={selection}
        onSelection={changeSelection}
        categoryOptions={categoryOptions}
      />
      <div
        aria-label={`${TYPE_FILTERS.find((option) => option.value === selection.type)?.label || "All types"} receipts`}
        className="space-y-4"
        role="tabpanel"
        id="receipts-panel-all"
        aria-labelledby="receipts-view-all"
      >
        {visibleGroups.length ? (
          visibleGroups.map((group, groupIndex) => {
            const headingId = `receipt-month-${currentPage}-${groupIndex}`;
            return (
              <section
                aria-labelledby={headingId}
                className="overflow-hidden rounded-[20px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] shadow-[var(--shadow-xs)]"
                data-testid="receipt-month-group"
                key={group.key}
              >
                <MonthHeader headingId={headingId} label={group.label} summary={monthSummaries.get(group.key) ?? summarizeMonth(group.rows)} />
                <ul className="mx-5 min-w-0 border-t border-border/60">
                  {group.rows.map((row) => (
                    <ReceiptRowButton
                      key={row.id}
                      resolving={isRowResolving(row)}
                      filed={row.sourceReceiptKeys.some(key => filed.has(key))}
                      onSelect={openRow}
                      row={row}
                    />
                  ))}
                </ul>
              </section>
            );
          })
        ) : (
          <div
            className={cn(
              surfaceDataTableShellClassName,
              "px-4 py-8 text-center text-[12px] leading-[18px] text-muted-foreground",
            )}
            role="status"
          >
            {rows.length ? "No receipts match this view." : "No saved receipts yet. New receipts will appear after the next update."}
          </div>
        )}
      </div>
      {pageCount > 1 ? (
        <nav
          aria-label="Receipt pagination"
          className="flex items-center justify-between gap-3 pt-3 text-[12px] leading-[18px]"
        >
          <MorphyButton
            variant="none" effect="fade"
            size="compact" className={mailStyles.utilityAction}
            disabled={currentPage === 1}
            onClick={() => setDisplayPage(currentPage - 1)}
          >
            Previous
          </MorphyButton>
          <span aria-live="polite">{currentPage} / {pageCount}</span>
          <MorphyButton
            variant="none" effect="fade"
            size="compact" className={mailStyles.utilityAction}
            disabled={currentPage === pageCount}
            onClick={() => setDisplayPage(currentPage + 1)}
          >
            Next
          </MorphyButton>
        </nav>
      ) : null}

      <AdaptiveDetailSurface
        surfaceClassName={`${mailStyles.typography} ${mailStyles.portal} ${mailStyles.detailPortal}`}
        open={Boolean(selectedRow && selectedReceiptAvailable)}
        onOpenChange={(open) => {
          if (!open) closeDetail();
        }}
        leading={
          selectedRow ? (
            <ReceiptMerchantLogo
              merchantName={detailIdentity?.displayName || selectedRow.merchantName}
              logoDomain={detailIdentity ? detailBrand?.logoDomain ?? null : selectedRow.logoDomain}
              category={selectedRow.category || detailIdentity?.category}
              iconHint={selectedRow.iconHint}
              displayKind={selectedRow.displayKind}
            />
          ) : null
        }
        eyebrow="Receipt details"
        title={detailIdentity?.displayName || selectedRow?.merchantName || "Receipt"}
        description={
          receiptDetail
            ? formatReceiptAmount(
                receiptDetail.currency,
                receiptDetail.amount,
                receiptDetail.amount_decimal,
              ).replace("—", "Not available")
            : undefined
        }
        mobilePresentation="sheet"
        desktopMaxWidthClassName="sm:!max-w-[520px]"
        bodyClassName="py-3"
      >
        {liveUnavailable ? <p className="text-[12px] leading-[18px] text-muted-foreground" role="status">{liveUnavailable}</p> : null}
        {selectedRow && (detailLoading || !receiptDetail) ? (
          <dl className="divide-y divide-border/60 rounded-[var(--app-card-radius-standard)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-compact)] px-4">
            <ReceiptDetailRow
              label="Saved amount"
              value={formatReceiptAmount(selectedRow.currency, selectedRow.amount, selectedRow.amountDecimal).replace("—", "Not available")}
            />
            <ReceiptDetailRow label="Date" value={formatReceiptRowDate(selectedRow.receiptDate)} />
          </dl>
        ) : null}
        {(detailLoading || (selectedReceiptAvailable && !receiptDetail && !detailError)) ? (
          <p className="text-[12px] leading-[18px] text-muted-foreground" role="status">
            Opening the original receipt
          </p>
        ) : null}
        {detailError ? (
          <div className="space-y-3 text-[12px] leading-[18px]">
            <p className="text-destructive">{detailError}</p>
            <Button
              onClick={() => setDetailAttempt((attempt) => attempt + 1)}
              type="button"
              className="!rounded-[var(--app-radius-pill)]"
            >
              Try again
            </Button>
          </div>
        ) : null}
        {receiptDetail && !detailLoading ? (
          <div className="space-y-4" data-testid="receipt-detail">
            {selectedReceiptKey && receiptDetail.source_kind === "gmail_live" ? (
              <ReceiptInvoice
                key={`${accountKey}:${selectedReceiptKey}:${receiptDetail.gmail_message_id}`}
                receipt={receiptDetail}
                mailboxEmail={mailboxEmail}
                loadDetail={loadReceiptDetail}
                sourceId={selectedReceiptKey}
              />
            ) : null}
            {settlementUnconfirmed ? (
              <p className="text-[12px] leading-[18px] text-muted-foreground">
                Spending totals use source-confirmed payments and refunds for this mailbox holder.
              </p>
            ) : null}
            <dl className="divide-y divide-border/60 rounded-[var(--app-card-radius-standard)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-compact)] px-4">
              <ReceiptDetailRow
                label={detailKind === "invoice" && !selectedRow?.paymentConfirmed ? "Invoice total" : "Amount"}
                value={formatReceiptAmount(
                  receiptDetail.currency,
                  receiptDetail.amount,
                  receiptDetail.amount_decimal,
                ).replace("—", "Not available")}
              />
              <ReceiptDetailRow label="Source" value={detailSourceLabel} />
              <ReceiptDetailRow
                label="Status"
                value={settlementUnconfirmed ? "Needs confirmation" : receiptStatusLabel(detailStatus)}
              />
              <ReceiptDetailRow
                label="Attention"
                value={receiptAttentionLabel(
                  selectedRow?.attentionState || receiptDetail.attention_state,
                  selectedRow?.attentionReason || receiptDetail.attention_reason,
                  selectedRow?.attentionIsPrediction || receiptDetail.attention_is_prediction,
                )}
              />
              {canEditCategory ? (
                <div className="grid grid-cols-[minmax(0,0.36fr)_minmax(0,0.64fr)] items-center gap-3 py-2">
                  <dt className={`${mailStyles.support} text-muted-foreground`}>Category</dt>
                  <dd className="min-w-0 text-right">
                    <button
                      type="button"
                      disabled={categoryPending || !detailCurrent}
                      data-testid="receipt-category-edit-trigger"
                      onClick={() => {
                        setCategorySaveError(null);
                        setCategoryPickerOpen(true);
                      }}
                      className={`${mailStyles.rowName} inline-flex min-h-11 min-w-0 max-w-full items-center justify-end gap-1 rounded-full px-2 py-1 text-right text-foreground transition-colors hover:bg-foreground/[0.06]`}
                    >
                      <span className="min-w-0 break-words [unicode-bidi:isolate]">
                        {selectedRow?.category === "Other"
                          ? "Uncategorized"
                          : selectedRow?.category || (receiptDetail.category === "Other" ? "Uncategorized" : receiptDetail.category) || "Uncategorized"}
                      </span>
                      <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                    </button>
                  </dd>
                </div>
              ) : (
                <ReceiptDetailRow
                  label="Category"
                  value={
                    selectedRow?.category === "Other"
                      ? "Uncategorized"
                      : selectedRow?.category || (receiptDetail.category === "Other" ? "Uncategorized" : receiptDetail.category)
                  }
                />
              )}
              <ReceiptDetailRow
                label="Document"
                value={receiptDocumentLabel(detailKind)}
              />
              <ReceiptDetailRow
                label="Recurrence"
                value={
                  (selectedRow?.recurrence || receiptDetail.recurrence) === "recurring"
                    ? "Recurring"
                    : (selectedRow?.recurrence || receiptDetail.recurrence) === "one_time"
                      ? "One-time"
                      : null
                }
              />
              {(selectedRow?.identifiers.length ? selectedRow.identifiers : receiptDetail.identifiers || []).map((identifier) => (
                <ReceiptDetailRow key={`${identifier.kind}:${identifier.value}`} label={identifier.kind === "payment" ? "Payment reference" : receiptIdentifierLabel(identifier.kind)} value={identifier.value} />
              ))}
              {!selectedRow?.identifiers.length && !receiptDetail.identifiers?.length ? (
                <ReceiptDetailRow label={receiptIdentifierLabel(receiptDetail.identifier_kind)} value={receiptDetail.identifier_value || receiptDetail.order_id} />
              ) : null}
              <ReceiptDetailRow label="Details" value={receiptDetail.short_detail === emailExcerpt?.text ? null : receiptDetail.short_detail} />
              <ReceiptDetailRow label="Date" value={receiptDetail.transaction_date === undefined ? receiptDate : receiptDetail.transaction_date} />
              <ReceiptDetailRow label="Due / renewal" value={selectedRow?.attentionDate || receiptDetail.attention_date} />
              <ReceiptDetailRow label="Received" value={formatReceiptDate(receiptDetail.gmail_internal_date || receiptDetail.created_at)} />
              <ReceiptDetailRow
                label="Confidence"
                value={
                  typeof receiptDetail.classification_confidence === "number"
                    ? `${Math.round(receiptDetail.classification_confidence * 100)}%`
                    : null
                }
              />
              <ReceiptDetailRow label="Sender" value={sender} />
              <ReceiptDetailRow label="Subject" value={receiptDetail.subject} />
            </dl>

            {detailLineItems.length ? (
              <div
                className="space-y-2 rounded-[var(--app-card-radius-standard)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-compact)] px-4 py-3"
                data-testid="receipt-line-items"
              >
                <p className={`${mailStyles.sourceGroup} text-muted-foreground`}>
                  Items
                </p>
                <ul className="divide-y divide-border/60">
                  {detailLineItems.map((lineItem, index) => (
                    <li
                      className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-2 text-[12px] leading-[18px] first:pt-0 last:pb-0"
                      key={`${lineItem.description}:${index}`}
                    >
                      <span className="min-w-0 flex-[1_1_9rem] break-words text-foreground [unicode-bidi:isolate]">
                        {formatReceiptPassage(lineItem.description)}
                        {lineItem.quantity && lineItem.quantity !== 1 ? (
                          <span className="ml-1.5 text-xs text-muted-foreground">
                            ×{lineItem.quantity}
                          </span>
                        ) : null}
                      </span>
                      {lineItem.amount_decimal ? (
                        <span className="ms-auto shrink-0 whitespace-nowrap tabular-nums text-muted-foreground">
                          {receiptDetail.currency
                            ? formatReceiptAmount(
                                receiptDetail.currency,
                                Number(lineItem.amount_decimal),
                                lineItem.amount_decimal,
                              )
                            : lineItem.amount_decimal}
                        </span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {selectedRow && selectedRow.eventTimeline.length > 1 ? (
              <div className="space-y-2 rounded-[var(--app-card-radius-standard)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-compact)] px-4 py-3">
                <p className={`${mailStyles.sourceGroup} text-muted-foreground`}>
                  Activity
                </p>
                <ol className="divide-y divide-border/60">
                  {selectedRow.eventTimeline.map((event) => (
                    <li
                      className="space-y-0.5 py-2.5 first:pt-0 last:pb-0"
                      key={event.sourceReceiptKey}
                    >
                      <div className="flex items-baseline justify-between gap-3">
                        <span className={`${mailStyles.rowName} text-foreground`}>
                          {receiptTimelineLabel(event)}{event.sourceUnavailable ? " · Source unavailable" : ""}
                        </span>
                        <span className={`${mailStyles.support} shrink-0 text-muted-foreground`}>
                          {formatReceiptDate(event.date)}
                        </span>
                      </div>
                      {event.detail || event.subject ? (
                        <p className={`${mailStyles.support} break-words text-muted-foreground`}>
                          {formatReceiptPassage(event.detail || event.subject || "")}
                        </p>
                      ) : null}
                    </li>
                  ))}
                </ol>
              </div>
            ) : null}

            {emailExcerpt ? (
              <div className="space-y-1.5 rounded-[var(--app-card-radius-standard)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-compact)] px-4 py-3">
                <p className={`${mailStyles.sourceGroup} text-muted-foreground`}>
                  {emailExcerpt.label}
                </p>
                <p className="whitespace-pre-wrap break-words text-[12px] leading-[18px] text-foreground [overflow-wrap:anywhere] [unicode-bidi:isolate]">
                  {formatReceiptPassage(emailExcerpt.text)}
                </p>
              </div>
            ) : null}

            {sourceEvidence.length ? (
              <div className="space-y-2 rounded-[var(--app-card-radius-standard)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-compact)] px-4 py-3">
                <p className={`${mailStyles.sourceGroup} text-muted-foreground`}>
                  Source evidence
                </p>
                <ul className="space-y-2">
                  {sourceEvidence.map((evidence, index) => (
                    <li
                      className="break-words text-[12px] leading-[18px] text-foreground [overflow-wrap:anywhere] [unicode-bidi:isolate]"
                      key={`${evidence.kind}:${index}`}
                    >
                      <span className="font-normal capitalize">
                        {evidence.kind.replace("_", " ")}
                      </span>
                      <span className="text-muted-foreground"> · </span>
                      {formatReceiptPassage(evidence.text)}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {showInsights && tracking?.status === "ready" && selectedRow && !selectedRow.archived ? (
              <div className="flex flex-wrap items-center justify-between gap-x-2">
                <p className="text-[12px] text-muted-foreground">Find filed receipts under All types.</p>
                <button
                  type="button"
                  className={mailStyles.utilityAction}
                  onClick={async () => {
                    const key = selectedReceiptKey;
                    const stable = (source: string) => eventBySource.get(source) ?? source;
                    const saved = await tracking.apply((doc) => setReceiptFiled(doc, {
                      primaryReceiptKey: stable(selectedRow.primaryReceiptKey),
                      sourceReceiptKeys: selectedRow.sourceReceiptKeys.map(stable),
                    }, !isFiled));
                    if (activeDetailKeyRef.current === key) setFilingFailed(!saved);
                  }}
                >
                  {isFiled ? "Unfile receipt" : "File receipt"}
                </button>
                {filingFailed ? <p role="alert" className="text-[12px] text-destructive">Couldn’t save filing. Try again.</p> : null}
              </div>
            ) : null}
            {showResolveAction ? (
              <ReceiptResolveAction
                online={online}
                resolving={isSelectedResolving}
                error={resolveError}
                note={resolveNote}
                onResolve={() => void handleManualResolve()}
              />
            ) : null}
            {detailBrand?.homepageUrl ? (
              <ReceiptMerchantVisit key={detailBrand.homepageUrl} homepageUrl={detailBrand.homepageUrl} />
            ) : null}
          </div>
        ) : null}
      </AdaptiveDetailSurface>
      <ReceiptCategoryPicker
        open={categoryPickerOpen && Boolean(selectedRow)}
        onOpenChange={(nextOpen) => {
          setCategoryPickerOpen(nextOpen);
          if (!nextOpen) setCategorySaveError(null);
        }}
        currentCategory={selectedRow?.category ?? receiptDetail?.category ?? null}
        currentIconHint={selectedRow?.iconHint ?? receiptDetail?.icon_hint ?? null}
        merchantName={selectedRow?.displayKind === "merchant" ? selectedRow.merchantName : null}
        merchantReceiptCount={selectedMerchantCount}
        options={pickerOptions}
        onSave={handleSaveCategoryChoice}
        saveError={categorySaveError}
        onClearSaveError={() => setCategorySaveError(null)}
      />
      <InsightsSheet
        open={insightsOpen}
        onOpenChange={setInsightsOpen}
        insights={insights}
        caption={insightCaption}
        onTryAgain={insightCanRetry ? retryInsights : null}
        onReview={(insight) => { setInsightsOpen(false); setReviewing(insight); }}
      />
      <InsightReviewSheet insight={reviewing} onClose={() => setReviewing(null)} rows={mailRows} onOpenReceipt={openReceipt} />
    </ReceiptScrollContinuity>
  );
  if (!nativeActive) return fallback;
  const overview = receiptCollectionOverview(rows);
  const nativeSections: MailNativeSection[] = [
    ...(showOverview ? [
      { key: "receipt-overview", title: "Overview", rows: [
        { key: "saved-count", label: "Saved receipts", detail: String(overview.active.length) },
        { key: "paid-count", label: "Paid", detail: String(overview.summary.paid) },
        { key: "attention-count", label: "Needs attention", detail: String(overview.summary.attention) },
        { key: "upcoming-count", label: "Coming up", detail: String(overview.summary.upcoming) },
        { key: "sample", label: "From your saved Mail sample." },
        ...(rows.length !== overview.active.length ? [{ key: "archive-counts", label: "Previously saved receipts remain below; unresolved archive entries are excluded from these counts." }] : []),
      ] },
      { key: "receipt-categories", title: "Categories", rows: overview.ranked.length ? overview.ranked.map(([category, count]) => ({
        key: "category:" + category, label: category, detail: String(count) + " · " + String(Math.round(count / overview.active.length * 100)) + "%",
      })) : [{ key: "categories-empty", label: "Categories appear as receipts arrive." }] },
    ] : []),
    { key: "receipt-filters", title: "Receipt types", rows: TYPE_FILTERS.map(option => ({
      key: "filter:" + option.value, label: option.label, selected: selection.type === option.value,
      run: () => changeSelection({ ...selection, type: option.value }),
    })) },
    ...visibleGroups.map(group => ({ key: "month:" + group.key, title: group.label, rows: group.rows.map(row => ({
      key: "receipt:" + row.id, label: row.merchantName,
      detail: [formatReceiptAmount(row.currency, row.amount, row.amountDecimal), row.archived ? "Previously saved · reconciliation needed" : row.sourceUnavailable ? "Source unavailable · " + receiptSecondaryLabel(row) : receiptSecondaryLabel(row)].filter(Boolean).join(" · "),
      web: true, run: () => { selectedRowTriggerRef.current = null; setSelectedRowId(row.id); setSelectedReceiptKey(row.primaryReceiptKey); },
    })) })),
    ...(!visibleGroups.length ? [{ key: "receipt-empty", rows: [{ key: "empty", label: rows.length ? "No receipts match this view." : "No saved receipts yet. New receipts will appear after the next update." }] }] : []),
    ...(pageCount > 1 ? [{ key: "receipt-pagination", rows: [
      { key: "page", label: String(currentPage) + " / " + String(pageCount) },
      { key: "previous", label: "Previous", enabled: currentPage > 1, run: () => setDisplayPage(currentPage - 1) },
      { key: "next", label: "Next", enabled: currentPage < pageCount, run: () => setDisplayPage(currentPage + 1) },
    ] }] : []),
  ];
  return <NativeMailLayer active={nativeActive} title={title} includeRoot sections={nativeSections}
    search={{ query: search, label: "Search receipts", change: query => { setSearch(query); setDisplayPage(1); } }}
    webChild={Boolean(selectedRow && selectedReceiptAvailable)} fallback={fallback} />;
}


function ReceiptDetailRow({
  label,
  value,
}: {
  label: string;
  value: string | null | undefined;
}) {
  const normalizedValue = String(value || "").trim();
  if (!normalizedValue) return null;

  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-3">
      <dt className={`${mailStyles.support} text-muted-foreground`}>{label}</dt>
      <dd className="ms-auto min-w-0 max-w-full break-words text-right text-[12px] leading-[18px] font-[550] text-foreground [unicode-bidi:isolate]">
        {normalizedValue}
      </dd>
    </div>
  );
}

function formatReceiptDate(value: string | null | undefined): string | null {
  const normalizedValue = String(value || "").trim();
  if (!normalizedValue) return null;
  const date = parseReceiptDate(normalizedValue);
  if (Number.isNaN(date.getTime())) return null;

  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: calendarDatePattern.test(normalizedValue) ? undefined : "short",
  }).format(date);
}
