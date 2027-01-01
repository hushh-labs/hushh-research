"use client";
import { oneWebOrigin } from "@/lib/desktop/account";
import { ConnectorRow } from "./connector-list-row";
import { GOOGLE_APPS_CLEARANCE_NOTE, isProductionVisitorPostureEnabled } from "@/lib/agent/production-visitor-posture";

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Capacitor } from "@capacitor/core";
import { flushSync } from "react-dom";
import { useRouter } from "next/navigation";
import {
  ArrowLeftIcon,
  ChevronRightIcon,
  Loader2Icon,
  SearchIcon,
  XIcon,
} from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { ConnectorConfirm, connectorConfirmCopy, type ConnectorConfirmCopy } from "@/components/agent/connector-confirm";
import { Switch } from "@/components/ui/switch";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { useAuth } from "@/hooks/use-auth";
import { useVault } from "@/lib/vault/vault-context";
import { snapshotValidatedAuthSessionOwner, snapshotValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { HushhAuth } from "@/lib/capacitor";
import {
  NATIVE_CONNECTOR_RETURN_EVENT,
  NATIVE_DRIVE_PICKER_RETURN_EVENT,
  type NativeConnectorReturn,
  type NativeDrivePickerReturn,
} from "@/lib/navigation/use-deep-link-return";
import { ROUTES } from "@/lib/navigation/routes";
import { useGmailConnectorStatus } from "@/lib/profile/gmail-connector-store";
import { ConnectorVectorGlyph } from "./connector-brand-mark";
import { calendarConnection } from "@/lib/calendar/calendar-account-status";
import { useCalendarConnectionStatus } from "@/lib/calendar/use-calendar-connection-status";
import { googleCalendarPermissions, type CalendarPermission } from "@/lib/calendar/calendar-permissions";
import { CalendarPermissionList } from "@/components/calendar/calendar-permission-list";
import { usePkmDomainResource } from "@/lib/pkm/pkm-domain-resource";
import { summarizePlaidVaultProjection } from "@/lib/finance/plaid-vault/projection-summary";
import { connectVaultPlaid, disconnectVaultPlaid, refreshVaultConnections, vaultConnections } from "@/lib/finance/plaid-vault/vault-sync";
import {
  createGmailOAuthPopupAttempt,
  openGmailOAuthPopup,
  navigateGmailOAuthPopup,
  isGmailOAuthPopupSettlement,
  consumeStoredGmailOAuthPopupSettlement,
  readGmailOAuthPopupSettlementFallback,
  clearGmailOAuthPopupAttempt,
} from "@/lib/profile/gmail-oauth-popup";
import {
  clearDrivePopupAttempt,
  createDrivePopupAttempt,
  openDriveOAuthPopup,
  navigateDriveOAuthPopup,
  waitForDrivePopup,
  waitForOAuthPopup,
  type DrivePopupAttempt,
} from "@/lib/profile/drive-oauth-popup";
import {
  clearCuratedPopupAttempt,
  createCuratedPopupAttempt,
  navigateCuratedOAuthPopup,
  openCuratedOAuthPopup,
  waitForCuratedPopup,
  type CuratedPopupAttempt,
} from "@/lib/profile/curated-connector-popup";
import { connectCalendarInPlace, googleUpdateNotice } from "@/lib/connections/google-connect-in-place";
import { assertOAuthReturnOrigin, OAUTH_WINDOW_BLOCKED_COPY } from "@/lib/connections/oauth-window";
import {
  ExternalConnectorService,
  type ConnectorOverview,
  type DriveDocument,
  type PendingNativeDrivePicker,
} from "@/lib/services/external-connector-service";
import {
  GoogleDrivePickerService,
  type PickedDriveFile,
} from "@/lib/services/google-drive-picker-service";
import { GmailReceiptsService } from "@/lib/services/gmail-receipts-service";
import { GoogleCalendarService } from "@/lib/services/google-calendar-service";
import {
  type DriveChatRecoveryReason,
} from "@/lib/agent/drive-oauth-chat-recovery";
import { TrustedDocumentRulesView, useTrustedDocumentRules, type TrustedDocumentRulesModel } from "@/components/consent/trusted-document-rules";
import { DriveCollectionView, useDriveCollectionModel, type DriveCollectionModel } from "@/components/agent/drive-collection-panel";
import { DriveDataPacketsView, useDriveDataPackets, type DriveDataPacketsModel } from "@/components/agent/drive-data-packets";
import { DrivePacketCatalogView, type DrivePacketCatalogModel, type OwnerPacketPageModel } from "@/components/consent/drive-packet-catalog";
import { PacketPublicationsView, type PacketPublicationsModel } from "@/components/consent/packets/packet-publications";
import { useConnectorPacketModels } from "@/components/consent/packets/connector-packet-models";
import { CustomConnectorsSettings, type CustomConnectorSettingsModel } from "@/components/agent/custom-connectors-settings";
import { PrivateOwnerConnectorsPanel } from "@/components/connections/private-owner-connectors-panel";
import { connectorAccessPurpose } from "@/lib/agent/connector-access-copy";
import {
  CATALOG_UNAVAILABLE_DETAIL,
  CatalogConnectorDetails,
  CURATED_RECONNECT_STATUS,
  CURATED_UNAVAILABLE_STATUS,
} from "@/components/agent/catalog-connector-details";
import { useConnectorPlacement } from "./use-connector-placement";

type Props = {
  open: boolean;
  onBack: () => void;
  onClose?: () => void;
  /** Reports whether account-backed connector management is currently ready. */
  onAvailableChange?: (available: boolean) => void;
  onCatalogStateChange?: (state: "loading" | "loaded" | "unavailable-valid") => void;
  /**
   * `drawer`: the chat's own Connectors sheet, with its own header and close.
   * `profile`: a section inside Profile, whose pane header owns the title and
   * Back, so the panel draws no header of its own.
   */
  surface?: "drawer" | "profile";
  showAccessDetails?: boolean;
  initialConnector?: "google_drive" | "gmail" | null;
  /**
   * The open connector, when the host keeps it in its own address (Profile
   * does, so Back and deep links behave like every other Profile detail).
   * Leave undefined for the panel to hold it itself.
   */
  activeConnector?: string | null;
  onActiveConnectorChange?: (connectorId: string | null) => void;
  onExternalModalChange?: (open: boolean) => void;
  onPrepareRecovery?: (input: {
    attemptId: string;
    reason: DriveChatRecoveryReason;
    customConnector?: { connectorId: string; revision: string };
  }) => Promise<"ready" | "busy" | "unavailable">;
  onClearRecovery?: () => Promise<void>;
  /** Retain this keyed feature owner above either presentation. The web body
   * may unmount; catalog, OAuth and pending file-review state must not. */
  render?: (presentation: ConnectorsPanelPresentation) => ReactNode;
};
const touch = "min-h-11 min-w-11 whitespace-normal";
const labels: Record<string, string> = {
  not_connected: "Not connected",
  revoked: "Not connected",
  connected: "Connected",
  verifying: "Authorized · choose files to verify",
  needs_reauth: "Reconnect needed",
  error: "Connection unavailable",
  queued: "Waiting to process",
  fetching: "Reading",
  parsing: "Processing",
  indexing: "Indexing",
  ready: "Ready",
  stale: "Update needed",
  unsupported: "Unsupported format",
  failed_retryable: "Retry needed",
};

type ConnectorListEntry = {
  id: string;
  name: string;
  detail?: string;
  accountDetail?: string;
  connected: boolean;
  onOpen?: () => void;
  action?: { label: string; buttonText?: string; onClick: () => void; disabled?: boolean };
  trailingText?: string;
  /** A change on this connector is in flight. */
  pending?: "connect" | "disconnect";
  /** The last disconnect did not finish; the row says so until it does. */
  failure?: string;
};

/** Private in-process presentation port, never NativeChrome metadata. Actions
 * enter the existing feature owner; dispatch is not a provider-success receipt.
 * Invoke them only after commit/admission, never from render or ref callbacks.
 * Native detail scenes extend this port, not the underlying service authority. */
export type ConnectorDetailAction = { label: string; disabled: boolean; run: () => void; destructive?: boolean };
/** Feature facts and existing commands, not a native UI schema or service port. */
export type PrivateGoogleAccountRow = {
  key: string;
  email: string;
  status: string;
  primaryAction?: ConnectorDetailAction;
};
export type ConnectorDetailPresentation =
  | { kind: "private-google" | "private-stripe"; status: string; purpose: string; message: string; notes: readonly string[];
      busy: boolean; actions: readonly ConnectorDetailAction[]; permissions?: readonly CalendarPermission[];
      accounts?: readonly PrivateGoogleAccountRow[];
      background?: { enabled: boolean | null; description: string; busy: boolean; change: (next: boolean) => void } | null }
  | { kind: "social"; network: "instagram" | "linkedin"; link: string; current: () => boolean; inputRevision: () => number; changeLink: (link: string, expectedRevision?: number) => boolean }
  | { kind: "drive"; account: string; status: string; message: string; notes: readonly string[]; connected: boolean; busy: boolean; mutationPending: () => boolean;
      actions: readonly ConnectorDetailAction[]; background: { enabled: boolean | null; description: string; busy: boolean; change: (next: boolean) => void; retry?: ConnectorDetailAction } | null;
      selection: { files: readonly { name: string }[]; background: boolean; canPrepare: boolean; busy: boolean; changeBackground: (next: boolean) => void;
        confirm: ConnectorDetailAction; cancel: ConnectorDetailAction } | null;
      files: readonly { key: string; name: string; status: string; background: boolean; changeBackground?: (next: boolean) => void; sync?: ConnectorDetailAction; remove: ConnectorDetailAction }[];
      collection: DriveCollectionModel | null; groups: DriveDataPacketsModel | null; packets: DrivePacketCatalogModel; packet: OwnerPacketPageModel; publications: PacketPublicationsModel; trust: TrustedDocumentRulesModel }
  | { kind: "gmail"; account: string; status: string; message: string; note?: string; connected: boolean;
      sendAllowed: boolean; draftsAllowed: boolean; modifyAllowed: boolean; connect?: ConnectorDetailAction; disconnect?: ConnectorDetailAction;
      retry?: ConnectorDetailAction; enableSend?: ConnectorDetailAction; enableDrafts?: ConnectorDetailAction;
      enableModify?: ConnectorDetailAction; enableAll?: ConnectorDetailAction; cancelSignIn?: ConnectorDetailAction }
  | { kind: "calendar"; description: string; status: string; message: string; helper: string | null;
      permissions: readonly CalendarPermission[]; enableChanges?: ConnectorDetailAction;
      connection: ConnectorDetailAction; retry?: ConnectorDetailAction; cancelSignIn?: ConnectorDetailAction }
  | { kind: "plaid"; status: string; message: string; banks: readonly { key: string; name: string; status: string; disconnect: ConnectorDetailAction }[];
      connect?: ConnectorDetailAction }
  | { kind: "curated"; name: string; description: string; account?: string; status: string; message: string;
      connect?: ConnectorDetailAction; disconnect?: ConnectorDetailAction; cancelSignIn?: ConnectorDetailAction };
export type ConnectorsPanelPresentation = {
  /** False while an authored presentation has no complete native counterpart. */
  nativeComplete?: boolean;
  selectedConnector: { id: string; name: string } | null;
  /** Null for families whose complete private presentation is not mapped yet. */
  detail: ConnectorDetailPresentation | null;
  /** Same private setup owner even while its React body is not mounted. */
  custom: CustomConnectorSettingsModel | null;
  catalog: {
    query: string; search: (query: string) => void; show: () => void;
    status: "locked" | "loading" | "unavailable" | "ready";
    notice?: string;
    groups: readonly { title: "Connected" | "Available"; entries: readonly ConnectorListEntry[] }[];
    retry: () => Promise<boolean>;
  };
  confirmation: (ConnectorConfirmCopy & { reviewId?: string; busy: boolean; confirm: () => void; cancel: () => void }) | null;
  webBody: ReactNode;
};
function connectorAccountDetail(
  account: string | null | undefined,
  status: "connected" | "needs_reauth" | "verifying" = "connected",
): string {
  const label = account?.trim();
  if (status === "needs_reauth") return `Reconnect needed · ${label || "account details unavailable"}`;
  if (status === "verifying") return `Authorized · ${label || "account details unavailable"}`;
  return label ? `Connected as ${label}` : "Account details unavailable";
}

/** The row's second line: in-flight and failed changes are always visible. */
const DRIVE_SIGN_IN_OFF = "Google Drive sign-in isn’t available right now.";

function connectorRowStatus(entry: ConnectorListEntry): string | undefined {
  if (entry.pending === "disconnect") return "Disconnecting";
  if (entry.pending === "connect") return "Connecting";
  if (entry.failure) return entry.failure;
  return undefined;
}

/**
 * The row's action keeps one width whatever it says. Both verbs are laid in
 * the same grid cell and only the live one is visible, so "Connect",
 * "Disconnect" and the in-flight spinner occupy an identical box and nothing
 * beside them moves when the state changes.
 */
function ConnectorActionLabel({ entry }: { entry: ConnectorListEntry }) {
  const verb = entry.action?.buttonText ?? entry.action?.label.split(" ")[0] ?? "";
  return (
    <span className="grid place-items-center">
      <span aria-hidden="true" className="invisible [grid-area:1/1]">Disconnect</span>
      <span aria-hidden="true" className="invisible [grid-area:1/1]">Connect</span>
      {entry.pending ? (
        <Loader2Icon
          aria-hidden="true"
          className="size-4 animate-spin [grid-area:1/1] motion-reduce:animate-none"
        />
      ) : (
        <span className="[grid-area:1/1]">{verb}</span>
      )}
    </span>
  );
}

/**
 * Profile's leading glyph: the connector's own mark, bare, in the same 28px
 * well and 22px optical size as every other Profile row icon. No tile.
 * A connector without a mark takes the registry's connections glyph.
 */
function ProfileConnectorGlyph({ id }: { id: string }) {
  return <ConnectorVectorGlyph id={id} variant="profile" />;
}

function ConnectorGlyph({ id }: { id: string }) {
  return <ConnectorVectorGlyph id={id} variant="tile" />;
}

/**
 * The same row every Profile section draws: title, one supporting line, and
 * either a chevron into the connector or its connect/disconnect action.
 */
function ProfileConnectorRow({
  entry,
  showAccessDetails = false,
}: {
  entry: ConnectorListEntry;
  showAccessDetails?: boolean;
}) {
  const status = connectorRowStatus(entry);
  const description =
    status ??
    entry.accountDetail ??
    entry.detail ??
    (entry.connected ? "Connected" : undefined);
  // No wrapper element: the group's first/last corners and hairlines are
  // keyed to the row being a direct child of the group's list.
  return (
    <SettingsRow
      leading={<ProfileConnectorGlyph id={entry.id} />}
      title={entry.name}
      description={
        showAccessDetails ? (
          <>
            {description ? <span>{description}</span> : null}
            <span className={description ? "block pt-1" : "block"}>
              {connectorAccessPurpose(entry.id)}
            </span>
          </>
        ) : (
          description
        )
      }
      onClick={entry.onOpen}
      chevron={Boolean(entry.onOpen) && !entry.action && !entry.trailingText}
      trailingInteractive={Boolean(entry.action)}
      testId={`profile-connector-row-${entry.id}`}
      trailing={
        entry.action ? (
          <Button
            type="button"
            variant={entry.connected ? "outline" : "default"}
            size="compact"
            className="rounded-full px-3.5"
            aria-label={entry.action.label}
            aria-busy={entry.pending ? true : undefined}
            disabled={entry.action.disabled || Boolean(entry.pending)}
            onClick={entry.action.onClick}
          >
            <ConnectorActionLabel entry={entry} />
          </Button>
        ) : entry.trailingText ? <span role="status">{entry.trailingText}</span> : null
      }
    />
  );
}

type PendingDriveSelection =
  | {
      kind: "web";
      sessionId: string;
      expiresAt: number;
      files: PickedDriveFile[];
    }
  | {
      kind: "native";
      attemptId: string;
      expiresAt: number;
      files: PickedDriveFile[];
    };

function selectedNativePickerFiles(
  pending: PendingNativeDrivePicker,
): PickedDriveFile[] | null {
  if (!Array.isArray(pending.files) || pending.files.length === 0) return null;
  const files = pending.files.map((file) => ({
    id: String(file?.documentId || ""),
    name: String(file?.name || ""),
  }));
  if (
    files.some(
      (file) =>
        !/^[A-Za-z0-9_-]{1,256}$/.test(file.id) ||
        !file.name.trim() ||
        file.name.length > 1_024,
    ) ||
    new Set(files.map((file) => file.id)).size !== files.length
  ) {
    return null;
  }
  return files;
}

const MAX_SETTLED_CATALOG_SNAPSHOTS = 8;
const settledCatalogSnapshots = new Map<
  string,
  { overview: ConnectorOverview; documents: DriveDocument[] }
>();

function catalogCacheKey(ownerId: string | null | undefined, hasOwnerToken: boolean): string | null {
  if (!ownerId || !hasOwnerToken) return null;
  const principal = snapshotValidatedAuthSessionPrincipal();
  if (!principal || principal.ownerId !== ownerId) return null;
  return `${ownerId}:${principal.generation}:${snapshotVaultSessionEpoch()}`;
}

function purgeOwnerCatalogSnapshots(ownerId: string | null | undefined): void {
  if (!ownerId) return;
  for (const key of settledCatalogSnapshots.keys()) {
    if (key.startsWith(`${ownerId}:`)) settledCatalogSnapshots.delete(key);
  }
}

export function seedConnectorCatalogSnapshot(
  ownerId: string | null | undefined,
  hasOwnerToken: boolean,
  next: { overview?: ConnectorOverview; documents?: DriveDocument[] },
): void {
  const key = catalogCacheKey(ownerId, hasOwnerToken);
  if (!key) return;
  const existing = settledCatalogSnapshots.get(key);
  const overview = next.overview ?? existing?.overview;
  if (!overview) return;
  if (!existing && settledCatalogSnapshots.size >= MAX_SETTLED_CATALOG_SNAPSHOTS) {
    const oldest = settledCatalogSnapshots.keys().next().value;
    if (oldest !== undefined) settledCatalogSnapshots.delete(oldest);
  }
  settledCatalogSnapshots.set(key, {
    overview,
    documents: next.documents ?? existing?.documents ?? [],
  });
}

function ConnectorsCatalogSkeleton({
  statusText,
  inProfile,
}: {
  statusText: string;
  inProfile: boolean;
}) {
  return (
    <div className={inProfile ? "space-y-4" : "space-y-4 py-1"}>
      <p role="status" aria-live="polite" className="sr-only">
        {statusText}
      </p>
      <div
        aria-hidden="true"
        className="overflow-hidden rounded-2xl border border-border/50 bg-card/50 divide-y divide-border/40"
      >
        {[0, 1, 2, 3].map((row) => (
          <div key={row} className="flex min-h-14 items-center gap-3 px-4 py-2.5">
            <span className="size-9 shrink-0 rounded-xl bg-foreground/[0.06] motion-safe:animate-pulse" />
            <span className="min-w-0 flex-1 space-y-1.5">
              <span className="block h-3.5 w-28 rounded-full bg-foreground/[0.07] motion-safe:animate-pulse" />
              <span className="block h-2.5 w-40 rounded-full bg-foreground/[0.045] motion-safe:animate-pulse" />
            </span>
            <span className="h-8 w-20 shrink-0 rounded-full bg-foreground/[0.055] motion-safe:animate-pulse" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function ConnectorsPanel(props: Props) {
  const { user, userId: applicationOwnerId } = useAuth();
  // Discard all local state on account switch or lock; don't display the prior
  // owner's account labels, pending selection or status on the new session.
  const { vaultOwnerToken, vaultKey, getVaultKey, getVaultOwnerToken } = useVault();
  useLayoutEffect(() => {
    if (!vaultOwnerToken) purgeOwnerCatalogSnapshots(applicationOwnerId);
  }, [applicationOwnerId, vaultOwnerToken]);
  const customAccessIsCurrent = useCallback(() => Boolean(vaultKey && typeof getVaultKey === "function" && typeof getVaultOwnerToken === "function" &&
    getVaultKey() === vaultKey && getVaultOwnerToken()), [getVaultKey, getVaultOwnerToken, vaultKey]);
  const { placement, refresh: retryPlacement } = useConnectorPlacement(props.open, user?.uid ?? null, applicationOwnerId ?? null);
  if (placement !== 'shared') {
    if (!props.open) return null;
    if (placement === null || placement === 'unavailable') {
      const webBody = placement === null ? (
        <ConnectorsCatalogSkeleton
          statusText="Checking where your agent runs"
          inProfile={props.surface === "profile"}
        />
      ) : (
        <div className="p-4 text-sm">
          <p role="status">Your agent&apos;s hosting could not be verified. Try again.</p>
          <Button variant="outline" onClick={() => void retryPlacement()}>Retry</Button>
        </div>
      );
      // The retained owner is hidden; every state must reach its authored
      // presentation port rather than disappearing inside that hidden subtree.
      return props.render ? props.render({ nativeComplete: true, selectedConnector: null, detail: null, custom: null,
        catalog: { query: "", search: () => undefined, show: () => undefined,
          status: placement === null ? "loading" : "unavailable", groups: [], retry: retryPlacement },
        confirmation: null, webBody }) : webBody;
    }
    return <PrivateOwnerConnectorsPanel key={`${applicationOwnerId ?? "signed-out"}:${Boolean(vaultOwnerToken)}`} {...props} />;
  }
  const ownerKey = `${applicationOwnerId ?? "signed-out"}:${Boolean(vaultOwnerToken)}`;
  if (props.render && props.surface === "profile") {
    return <CustomConnectorsSettings key={ownerKey}
      access={{ userId: applicationOwnerId ?? "", vaultKey: vaultKey ?? "", vaultOwnerToken: vaultOwnerToken ?? "" }}
      enabled={props.open && Boolean(applicationOwnerId && vaultKey && vaultOwnerToken)} onPrepareRecovery={props.onPrepareRecovery}
      isAccessCurrent={customAccessIsCurrent}
      render={(model, body) => <OwnerConnectorsPanel {...props} customAccessIsCurrent={customAccessIsCurrent} customPresentation={{ model, body }} />} />;
  }
  return (
    <OwnerConnectorsPanel
      key={ownerKey}
      {...props}
      customAccessIsCurrent={customAccessIsCurrent}
    />
  );
}

function OwnerConnectorsPanel({
  open,
  onBack,
  onClose = onBack,
  surface = "drawer",
  showAccessDetails = false,
  initialConnector = null,
  activeConnector: hostActiveConnector,
  onActiveConnectorChange,
  onAvailableChange,
  onCatalogStateChange,
  onExternalModalChange,
  onPrepareRecovery,
  onClearRecovery,
  render,
  customPresentation,
  customAccessIsCurrent,
}: Props & { customPresentation?: { model: CustomConnectorSettingsModel; body: ReactNode }; customAccessIsCurrent?: () => boolean }) {
  const router = useRouter();
  const { user, userId: applicationOwnerId } = useAuth();
  const { vaultOwnerToken, vaultKey } = useVault();
  const hasOwnerToken = Boolean(vaultOwnerToken);
  const authGeneration = snapshotValidatedAuthSessionOwner()?.generation;
  // Credential renewal advances the transport epoch without ending an unlock.
  // Keep operations tied to the actual owner/key lifetime instead.
  // Comparison-only private identity; never project, log or persist this tuple.
  const unlockOwner = useMemo(() => [applicationOwnerId, vaultKey, hasOwnerToken, authGeneration] as const,
    [applicationOwnerId, vaultKey, hasOwnerToken, authGeneration]);
  const liveUnlockOwner = useRef<object | null>(null);
  useLayoutEffect(() => {
    liveUnlockOwner.current = unlockOwner;
    return () => { if (liveUnlockOwner.current === unlockOwner) liveUnlockOwner.current = null; };
  }, [unlockOwner]);
  const warmCatalogKey = catalogCacheKey(applicationOwnerId, hasOwnerToken);
  const warmCatalog = warmCatalogKey ? settledCatalogSnapshots.get(warmCatalogKey) : undefined;
  const [overview, setOverview] = useState<ConnectorOverview | null>(() => warmCatalog?.overview ?? null);
  const [documents, setDocuments] = useState<DriveDocument[]>(() => warmCatalog?.documents ?? []);
  const [allowBackground, setAllowBackground] = useState(false);
  const [liveBackground, setLiveBackground] = useState<boolean | null>(null);
  const [liveBackgroundError, setLiveBackgroundError] = useState(false);
  // The row's own word on a change: "saving", or the direction that failed.
  const [liveBackgroundChange, setLiveBackgroundChange] = useState<"saving" | "on" | "off" | null>(null);
  const [liveBackgroundRead, retryLiveBackground] = useState(0);
  const [loading, setLoading] = useState(false);
  const [catalogLoadFailed, setCatalogLoadFailed] = useState(false);
  const [statusChecked, setStatusChecked] = useState(() => Boolean(warmCatalog));
  const [driveMessage, setDriveMessage] = useState("");
  const [mailMessage, setMailMessage] = useState("");
  const [plaidMessage, setPlaidMessage] = useState("");
  const [driveBusy, setDriveBusy] = useState(false);
  const [mailBusy, setMailBusy] = useState(false);
  const [drivePopupPending, setDrivePopupPending] = useState(false);
  const [mailPopupPending, setMailPopupPending] = useState(false);
  const [plaidBusy, setPlaidBusy] = useState(false);
  const [calendarBusy, setCalendarBusy] = useState(false);
  const [calendarPopupPending, setCalendarPopupPending] = useState(false);
  const [calendarMessage, setCalendarMessage] = useState("");
  const [curatedBusy, setCuratedBusy] = useState(false);
  const [curatedMessage, setCuratedMessage] = useState("");
  const [curatedPopupPending, setCuratedPopupPending] = useState(false);
  // Coming back from the provider's consent page with Back can restore this page
  // from the bfcache with the in-flight flag still set; nothing is in flight then.
  useEffect(() => {
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) setCuratedBusy(false);
    };
    window.addEventListener("pageshow", restored);
    return () => window.removeEventListener("pageshow", restored);
  }, []);
  const [pending, setPending] = useState<PendingDriveSelection | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [ownActiveConnector, setOwnActiveConnector] = useState<string | null>(initialConnector);
  const connectorHeldByHost = hostActiveConnector !== undefined;
  const activeConnector = connectorHeldByHost ? hostActiveConnector : ownActiveConnector;
  const activeConnectorRef = useRef(activeConnector);
  useLayoutEffect(() => {
    activeConnectorRef.current = activeConnector;
  }, [activeConnector]);
  // Idempotent: asking for the connector already open is not a navigation,
  // so a double tap never stacks two identical history entries in Profile.
  const setActiveConnector = useCallback(
    (next: string | null) => {
      if (!connectorHeldByHost) {
        setOwnActiveConnector(next);
        return;
      }
      if (activeConnectorRef.current === next) return;
      activeConnectorRef.current = next;
      onActiveConnectorChange?.(next);
    },
    [connectorHeldByHost, onActiveConnectorChange],
  );
  // A disconnect that did not finish, per connector, until it does.
  const [disconnectFailures, setDisconnectFailures] = useState<Record<string, string>>({});
  // Disconnects in flight, per connector: the row's pending state is this,
  // not a shared busy flag that other Drive work also raises.
  const [disconnecting, setDisconnecting] = useState<Record<string, boolean>>({});
  // The section a row sat in when the person acted on it from the list. The
  // row keeps that place while they stay on the list; it moves only when they
  // next arrive at the list, never under their finger.
  const [pinnedSections, setPinnedSections] = useState<Record<string, boolean>>({});
  // Synchronous single flight per change target. React state is not yet
  // committed between two taps in one frame; a ref is.
  const changesInFlight = useRef(new Set<string>());
  const [search, setSearch] = useState("");
  const socialInput = useMemo(() => ({ owner: unlockOwner, instagram: { link: "", revision: 0 }, linkedin: { link: "", revision: 0 } }), [unlockOwner]);
  const [socialView, setSocialView] = useState<{ owner: typeof unlockOwner; instagram: string; linkedin: string } | null>(null);
  const socialProfileLinks = socialView?.owner === unlockOwner ? socialView : { instagram: "", linkedin: "" };
  const socialCurrent = useCallback(() => open && (activeConnector === "instagram" || activeConnector === "linkedin") &&
    activeConnectorRef.current === activeConnector && liveUnlockOwner.current === unlockOwner && customAccessIsCurrent?.() === true,
  [open, activeConnector, unlockOwner, customAccessIsCurrent]);
  const changeSocialLink = (network: "instagram" | "linkedin", link: string, expectedRevision = socialInput[network].revision) => {
    if (!socialCurrent() || expectedRevision !== socialInput[network].revision || link.length > 2048) return false;
    socialInput[network].link = link; socialInput[network].revision += 1;
    setSocialView({ owner: unlockOwner, instagram: socialInput.instagram.link, linkedin: socialInput.linkedin.link }); return true;
  };
  const driveBackgroundId = useId();
  const previousActiveConnector = useRef<string | null>(null);
  const appliedInitialConnector = useRef<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const detailBackRef = useRef<HTMLButtonElement>(null);
  const detailRegionRef = useRef<HTMLDivElement>(null);
  const panelRootRef = useRef<HTMLDivElement>(null);
  const controller = useRef<AbortController | null>(null);
  const currentToken = useRef(vaultOwnerToken);
  // A presentation can retain this owner while replacing only its body.
  // Old adapters must not keep a callable binding after a later commit or
  // unmount; the owner's established request/token guards still own I/O.
  const committedPresentation = useRef<object | null>(null);
  const presentationBinding = {};
  useLayoutEffect(() => {
    committedPresentation.current = presentationBinding;
    return () => {
      if (committedPresentation.current === presentationBinding) committedPresentation.current = null;
    };
  });
  const curatedRequest = useRef(0);
  const curatedDisconnectId = useRef<string | null>(null);
  // The in-session curated sign-in: `session` ends it with the owner session,
  // `cancel` is the person's own Cancel sign-in.
  const curatedPopupSession = useRef<AbortController | null>(null);
  const curatedPopupCancel = useRef<AbortController | null>(null);
  // Two taps in one frame both read the same `curatedBusy`; each would open a
  // window and leave an orphan attempt. This lock is synchronous.
  const curatedLock = useRef(false);
  // The connector the open sign-in window belongs to, so only its detail view
  // offers Cancel.
  const [curatedPopupFor, setCuratedPopupFor] = useState<string | null>(null);
  const latestOverview = useRef<ConnectorOverview | null>(warmCatalog?.overview ?? null);
  const ownerUid = applicationOwnerId;
  useEffect(
    () => () => curatedPopupSession.current?.abort(),
    [ownerUid],
  );
  useLayoutEffect(() => {
    if (currentToken.current !== vaultOwnerToken) {
      // A renewed owner token retires the old async request. The catalog is
      // re-read below with the new token; do not leave an old row spinning.
      // The one exception is a sign-in the person is completing at the provider:
      // the vault renews its owner token shortly before expiry, and that must not
      // close their window. Only locking the vault (no token) or a different
      // owner ends it; its own refresh reads the current token when it settles.
      if (curatedPopupSession.current && vaultOwnerToken) {
        currentToken.current = vaultOwnerToken;
        return;
      }
      curatedRequest.current++;
      curatedPopupSession.current?.abort();
      const id = curatedDisconnectId.current;
      if (id) {
        changesInFlight.current.delete(`curated:${id}`);
        setDisconnecting((current) => {
          const next = { ...current };
          delete next[id];
          return next;
        });
        curatedDisconnectId.current = null;
      }
      setCuratedBusy(false);
    }
    currentToken.current = vaultOwnerToken;
  }, [vaultOwnerToken]);
  const driveLock = useRef(false);
  // A submitted setting write belongs to this vault owner, not a drawer
  // visit. Closing may retire its UI but cannot prove the write was cancelled.
  const backgroundWrite = useRef<{ owner: object } | null>(null);
  // Native browser returns and Vault Owner token renewal can overlap the
  // existing Drive mutation. Keep only opaque attempt metadata in memory and
  // drain it after that mutation releases the single-flight lock.
  const queuedNativeReconcile = useRef<{
    expectedAttemptId?: string;
  } | null>(null);
  const drainNativeReconcile = useRef<() => void>(() => undefined);
  // Picker candidates are deliberately reconciled separately from connection
  // credentials. A native picker return is not permission to add a document.
  const queuedNativePickerReconcile = useRef<{
    expectedAttemptId?: string;
  } | null>(null);
  const drainNativePickerReconcile = useRef<() => void>(() => undefined);
  const mailLock = useRef(false);
  const drivePopupCancel = useRef<AbortController | null>(null);
  const mailPopupCancel = useRef<AbortController | null>(null);
  const calendarLock = useRef(false);
  const calendarPopupCancel = useRef<AbortController | null>(null);
  const chooseRef = useRef<HTMLButtonElement>(null);
  const pendingRef = useRef<HTMLElement>(null);
  // A native app-url return and the browser bridge promise can both arrive for
  // one Picker attempt. Keep a synchronous record so the second reconciliation
  // cannot replace the reviewed selection or reset its explicit processing
  // choice before React commits the first state update.
  const pendingSelection = useRef<PendingDriveSelection | null>(null);
  const restorePickerFocus = useRef(false);
  const overviewRead = useRef(0);
  const documentRead = useRef(0);
  const previousOpen = useRef(open);
  const mailToken = useCallback(
    () => user?.getIdToken() ?? Promise.resolve(""),
    [user],
  );
  const updatePendingSelection = useCallback(
    (next: PendingDriveSelection | null) => {
      pendingSelection.current = next;
      setPending(next);
    },
    [],
  );
  const gmail = useGmailConnectorStatus({
    userId: applicationOwnerId ?? undefined,
    enabled: open,
    idTokenProvider: user ? mailToken : null,
    routeHref: ROUTES.HOME,
  });
  const calendar = useCalendarConnectionStatus({
    userId: applicationOwnerId ?? null,
    idTokenProvider: user ? mailToken : null,
    enabled: open && Boolean(vaultOwnerToken),
  });
  const financial = usePkmDomainResource({
    userId: applicationOwnerId ?? "",
    domain: "financial",
    vaultKey,
    vaultOwnerToken,
    enabled: open && Boolean(vaultKey && vaultOwnerToken),
  });
  const plaidConnections = vaultKey && vaultOwnerToken && financial.data
    ? Object.values(vaultConnections(financial.data.data))
    : [];
  const plaidProjection = summarizePlaidVaultProjection(
    vaultKey && vaultOwnerToken ? financial.data?.data : null,
  );
  const refresh = useCallback(async (signal?: AbortSignal, verifyDrive = false) => {
    const token = currentToken.current;
    if (!token) {
      onCatalogStateChange?.("unavailable-valid");
      return false;
    }
    const request = ++overviewRead.current;
    if (!latestOverview.current) setStatusChecked(false);
    setCatalogLoadFailed(false);
    setLoading(true);
    if (!latestOverview.current) onCatalogStateChange?.("loading");
    try {
      let result = await ExternalConnectorService.overview(token);
      const isEffectCurrent = () => !signal?.aborted &&
        currentToken.current === token && request === overviewRead.current;
      const pendingDrive = result.connectors.find((item) => item.connectorId === "google_drive");
      if (verifyDrive && isEffectCurrent() && pendingDrive?.profile === "live" &&
          pendingDrive.status === "verifying") {
        // Authorization is already saved. Retry the existing readiness probe,
        // never exchange the Google code again or infer that sign-in is success.
        try {
          await ExternalConnectorService.verifyLiveDrive({ vaultOwnerToken: token,
            signal, isEffectCurrent });
        } catch {
          // A provider rejection may have changed the grant to needs_reauth.
          // Re-read that state even when readiness verification failed.
        }
        if (!isEffectCurrent()) return false;
        result = await ExternalConnectorService.overview(token);
      }
      if (
        signal?.aborted ||
        currentToken.current !== token ||
        request !== overviewRead.current
      )
        return false;
      latestOverview.current = result;
      seedConnectorCatalogSnapshot(ownerUid, true, { overview: result });
      setOverview(result);
      setCatalogLoadFailed(false);
      setStatusChecked(true);
      onCatalogStateChange?.("loaded");
      return true;
    } catch {
      if (
        !signal?.aborted &&
        currentToken.current === token &&
        request === overviewRead.current
      ) {
        latestOverview.current = null;
        purgeOwnerCatalogSnapshots(ownerUid);
        setStatusChecked(false);
        setCatalogLoadFailed(true);
        setDriveMessage(
          "Could not check Google Drive. Retry before starting another connection.",
        );
      }
      if (!signal?.aborted && currentToken.current === token && request === overviewRead.current) {
        onCatalogStateChange?.("unavailable-valid");
      }
      return false;
    } finally {
      if (
        !signal?.aborted &&
        currentToken.current === token &&
        request === overviewRead.current
      )
        setLoading(false);
    }
  }, [onCatalogStateChange, ownerUid]);
  const refreshDocuments = useCallback(async (signal: AbortSignal) => {
    const token = currentToken.current;
    if (!token) return;
    const request = ++documentRead.current;
    const next = await ExternalConnectorService.documents(token);
    if (
      !signal.aborted &&
      currentToken.current === token &&
      request === documentRead.current
    ) {
      seedConnectorCatalogSnapshot(ownerUid, true, { documents: next });
      setDocuments(next);
    }
  }, [ownerUid]);
  useLayoutEffect(() => {
    if (!open) return;
    const lifetime = new AbortController();
    controller.current = lifetime;
    overviewRead.current++;
    documentRead.current++;
    curatedRequest.current++;
    if (backgroundWrite.current?.owner !== unlockOwner) backgroundWrite.current = null;
    driveLock.current = backgroundWrite.current !== null;
    mailLock.current = false;
    calendarLock.current = false;
    curatedLock.current = false;
    queuedNativeReconcile.current = null;
    queuedNativePickerReconcile.current = null;
    restorePickerFocus.current = false;
    changesInFlight.current.clear();
    curatedDisconnectId.current = null;
    setDriveBusy(backgroundWrite.current !== null);
    setMailBusy(false);
    setCalendarBusy(false);
    setCuratedBusy(false);
    setPlaidBusy(false);
    setDrivePopupPending(false);
    setMailPopupPending(false);
    setCalendarPopupPending(false);
    setCuratedPopupPending(false);
    setCuratedPopupFor(null);
    setDisconnecting({});
    setLoading(false);
    return () => {
      lifetime.abort();
      if (controller.current === lifetime) controller.current = null;
      onExternalModalChange?.(false);
    };
  }, [open, onExternalModalChange, unlockOwner]);
  useEffect(() => {
    if (!initialConnector) {
      appliedInitialConnector.current = null;
      return;
    }
    if (!open || appliedInitialConnector.current === initialConnector) return;
    appliedInitialConnector.current = initialConnector;
    setActiveConnector(initialConnector);
  }, [initialConnector, open, setActiveConnector]);
  useEffect(() => {
    if (!open) return;
    if (vaultOwnerToken) void refresh(controller.current?.signal);
    else onCatalogStateChange?.("unavailable-valid");
  }, [open, vaultOwnerToken, refresh, onCatalogStateChange]);
  useEffect(() => {
    if (previousOpen.current === open) return;
    previousOpen.current = open;
    if (!open) {
      // The caller already owns its new query destination. Closing this
      // retained feature must not replace that destination with Connectors.
      if (!connectorHeldByHost) setOwnActiveConnector(null);
      appliedInitialConnector.current = null;
      setSearch("");
      setConfirm(null);
      setPinnedSections({});
    }
  }, [open, connectorHeldByHost]);
  useLayoutEffect(() => {
    const previous = previousActiveConnector.current;
    previousActiveConnector.current = activeConnector;
    if (!open || previous === activeConnector) return;
    // Arriving at the list (or leaving it) is when rows may settle into their
    // current sections; they never move while the person is on the list.
    setPinnedSections({});
    // A question asked about one connector never follows the person to
    // another: Profile's Back and a native return both move the open
    // connector without passing through the dialog's own Cancel.
    if (confirm !== `curated:${activeConnector}`) setConfirm(null);
    // Picker review owns focus when a native return restores a pending choice.
    if (activeConnector === "google_drive" && pendingSelection.current) return;
    const frame = requestAnimationFrame(() => {
      if (surface === "profile") {
        // Profile's pane header owns Back. Land on the detail's content, and
        // on return put focus back on the row the person opened: a search
        // field would raise the keyboard on a phone for no reason.
        if (activeConnector) {
          detailRegionRef.current?.focus({ preventScroll: true });
          return;
        }
        panelRootRef.current
          ?.querySelector<HTMLElement>(
            `[data-testid="profile-connector-row-${previous}"] button`,
          )
          ?.focus({ preventScroll: true });
        return;
      }
      if (activeConnector) detailBackRef.current?.focus();
      else searchRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [activeConnector, confirm, open, surface]);
  const drive = overview?.connectors.find(
    (item) => item.connectorId === "google_drive",
  );
  // These controllers outlive either body renderer. Never mount another
  // preparation/listing writer inside an adopted native detail page.
  const drivePageActive = open && activeConnector === "google_drive" && !!vaultOwnerToken;
  const collectionActive = drivePageActive && overview?.driveAgentPackagesEnabled === true &&
    overview.features.drive_document_indexing === true && drive?.profile === "live" && drive.status === "connected";
  const packetCatalogActive = drivePageActive && (overview?.driveAgentPackagesEnabled === true || overview?.features.drive_period_packets === true) &&
    drive?.profile === "live" && drive.status === "connected";
  const driveCollection = useDriveCollectionModel(liveBackground, collectionActive);
  const groupsActive = drivePageActive && overview?.features.drive_four_group_index === true &&
    drive?.profile === "live" && drive.status === "connected";
  const driveGroups = useDriveDataPackets(groupsActive, `${drive?.accountLabel ?? ""}:${drive?.connectedAt ?? ""}`, liveBackground);
  const { packets: drivePackets, packet: ownerPacket, publications: drivePublications } = useConnectorPacketModels({ ownerActive: drivePageActive, enabled: packetCatalogActive,
    periodPackets: overview?.features.drive_period_packets === true, refreshKey: driveCollection.revision,
    preparationPaused: overview?.features.drive_period_packets !== true && (driveCollection.paused || !driveCollection.status?.enabled) });
  const documentTrust = useTrustedDocumentRules(vaultOwnerToken, drivePageActive);
  useEffect(() => {
    if (!open || !vaultOwnerToken || drive?.profile !== "live" || drive.status !== "connected") {
      setLiveBackground(null);
      setLiveBackgroundError(false);
      setLiveBackgroundChange(null);
      return;
    }
    let active = true;
    setLiveBackground(null);
    setLiveBackgroundError(false);
    if (backgroundWrite.current) {
      setLiveBackgroundChange("saving");
      return;
    }
    setLiveBackgroundChange(null);
    void ExternalConnectorService.liveBackground(vaultOwnerToken)
      .then((enabled) => { if (active && liveUnlockOwner.current === unlockOwner && currentToken.current === vaultOwnerToken) setLiveBackground(enabled); })
      .catch(() => { if (active && liveUnlockOwner.current === unlockOwner && currentToken.current === vaultOwnerToken) setLiveBackgroundError(true); });
    return () => { active = false; };
  }, [open, vaultOwnerToken, unlockOwner, drive?.profile, drive?.status, liveBackgroundRead]);
  const hasDriveGrant = Boolean(
    drive && !["not_connected", "revoked"].includes(drive.status),
  );
  useEffect(() => {
    onAvailableChange?.(
      Boolean(
        vaultOwnerToken &&
        (overview?.features.connections_panel_v2 === true || hasDriveGrant),
      ),
    );
  }, [
    vaultOwnerToken,
    overview?.features.connections_panel_v2,
    hasDriveGrant,
    onAvailableChange,
  ]);
  useEffect(() => {
    const signal = controller.current?.signal;
    if (open && hasDriveGrant && signal)
      void refreshDocuments(signal).catch(() => {
        if (!signal.aborted)
          setDriveMessage("Could not load selected files. Try again.");
      });
  }, [open, hasDriveGrant, refreshDocuments]);
  useEffect(() => {
    if (!pending || !open) return;
    setConfirm(null);
    setActiveConnector("google_drive");
    setAllowBackground(false);
    const timer = window.setTimeout(
      () => {
        restorePickerFocus.current = true;
        updatePendingSelection(null);
        setDriveMessage("Selection expired. Choose files again.");
      },
      Math.max(0, pending.expiresAt - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [pending, open, updatePendingSelection, setActiveConnector]);
  useEffect(() => {
    if (!open || driveBusy || !restorePickerFocus.current) return;
    const frame = requestAnimationFrame(() => {
      // Reconciliation may cancel this frame before the button becomes usable.
      restorePickerFocus.current = false;
      const target =
        pendingRef.current?.querySelector<HTMLButtonElement>("button") ?? chooseRef.current;
      // A native return can restore a selection before the file list was opened.
      const disclosure = target?.closest("details");
      if (disclosure) disclosure.open = true;
      target?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open, driveBusy, pending]);

  const runDrive = useCallback(
    async (
      action: (token: string, signal: AbortSignal) => Promise<void>,
      options: { clearMessage?: boolean } = {},
    ) => {
      const token = vaultOwnerToken;
      const signal = controller.current?.signal;
      if (!token || !signal || signal.aborted || driveLock.current) return;
      // Retire reads taken before this operation. Late GETs cannot resurrect
      // removed documents or a connection which has just been disconnected.
      const retiredRead = ++overviewRead.current;
      documentRead.current++;
      driveLock.current = true;
      setDriveBusy(true);
      if (options.clearMessage !== false) setDriveMessage("");
      try {
        await action(token, signal);
      } catch {
        if (!signal.aborted)
          setDriveMessage(
            "Google Drive could not finish this action. Check the connection and try again.",
          );
      } finally {
        // Closing/reopening gives a new visit its own locks and queues. A late
        // old completion must not release or drain that new visit's work.
        if (controller.current?.signal === signal) {
          driveLock.current = false;
          if (queuedNativeReconcile.current)
            queueMicrotask(() => drainNativeReconcile.current());
          if (queuedNativePickerReconcile.current)
            queueMicrotask(() => drainNativePickerReconcile.current());
          if (!signal.aborted) {
            setDriveBusy(false);
            if (overviewRead.current === retiredRead) setLoading(false);
          }
        }
      }
    },
    [vaultOwnerToken],
  );

  const finalizeNativeDrive = useCallback(
    async (
      token: string,
      signal: AbortSignal,
      expectedAttemptId?: string,
    ): Promise<boolean> => {
      const isEffectCurrent = () =>
        !signal.aborted && currentToken.current === token;
      const pending = await ExternalConnectorService.pendingNative({
        vaultOwnerToken: token,
        isEffectCurrent,
      });
      if (!isEffectCurrent()) return false;
      if (
        !pending ||
        (expectedAttemptId && pending.attemptId !== expectedAttemptId)
      ) {
        // A recovery poll itself is a Drive operation and retires any older
        // overview read. Restore the authoritative connection status even
        // when there was no staged credential to finalize.
        await refresh(signal, true);
        return false;
      }
      await ExternalConnectorService.finalizeNative({
        vaultOwnerToken: token,
        attemptId: pending.attemptId,
        isEffectCurrent,
      });
      if (!isEffectCurrent()) return false;
      const refreshed = await refresh(signal, true);
      const connection = latestOverview.current?.connectors.find((item) => item.connectorId === "google_drive");
      return refreshed && Boolean(connection?.status === "connected" ||
        (connection?.status === "verifying" && connection.profile !== "live"));
    },
    [refresh],
  );

  const drainQueuedNativeReconcile = useCallback(() => {
    if (
      !open ||
      !vaultOwnerToken ||
      !Capacitor.isNativePlatform() ||
      driveLock.current
    )
      return;
    const queued = queuedNativeReconcile.current;
    if (!queued) return;
    queuedNativeReconcile.current = null;
    void runDrive(
      async (token, signal) => {
        const finalized = await finalizeNativeDrive(
          token,
          signal,
          queued.expectedAttemptId,
        );
        if (finalized && !signal.aborted)
          setDriveMessage(
            "Google Drive connected. Ask One to find a file.",
          );
      },
      { clearMessage: false },
    );
  }, [finalizeNativeDrive, open, runDrive, vaultOwnerToken]);

  useLayoutEffect(() => {
    drainNativeReconcile.current = drainQueuedNativeReconcile;
    return () => {
      drainNativeReconcile.current = () => undefined;
    };
  }, [drainQueuedNativeReconcile]);

  const queueNativeReconcile = useCallback(
    (expectedAttemptId?: string) => {
      const queued = queuedNativeReconcile.current;
      // A completed callback is more specific than startup recovery. Never
      // replace a callback attempt with a generic poll while it is queued.
      if (!queued || expectedAttemptId)
        queuedNativeReconcile.current = { expectedAttemptId };
      drainQueuedNativeReconcile();
    },
    [drainQueuedNativeReconcile],
  );

  const reconcileNativePicker = useCallback(
    async (
      token: string,
      signal: AbortSignal,
      expectedAttemptId?: string,
    ): Promise<boolean> => {
      const isEffectCurrent = () =>
        !signal.aborted && currentToken.current === token;
      const staged = await ExternalConnectorService.pendingNativePicker({
        vaultOwnerToken: token,
        isEffectCurrent,
      });
      if (!isEffectCurrent()) return false;
      if (
        !staged ||
        (expectedAttemptId && staged.attemptId !== expectedAttemptId)
      ) {
        return false;
      }
      const expiresAt = Date.parse(staged.expiresAt);
      const files = selectedNativePickerFiles(staged);
      if (
        !Number.isFinite(expiresAt) ||
        expiresAt <= Date.now() ||
        !files
      ) {
        // Do not use malformed candidates, even for display. The server keeps
        // its short-lived staged selection until its own expiry; no document
        // is selected or persisted from this path.
        setDriveMessage("Google Drive could not verify the selected files. Choose them again.");
        return false;
      }
      const existing = pendingSelection.current;
      if (
        existing?.kind === "native" &&
        existing.attemptId === staged.attemptId
      ) {
        // A duplicate native return may briefly disable the review button.
        // Restore it after the single-flight reconciliation releases.
        restorePickerFocus.current = true;
        return true;
      }
      restorePickerFocus.current = true;
      updatePendingSelection({
        kind: "native",
        attemptId: staged.attemptId,
        expiresAt,
        files,
      });
      return true;
    },
    [updatePendingSelection],
  );

  const drainQueuedNativePickerReconcile = useCallback(() => {
    if (
      !open ||
      !vaultOwnerToken ||
      !Capacitor.isNativePlatform() ||
      driveLock.current ||
      pending?.kind === "web"
    ) {
      return;
    }
    const queued = queuedNativePickerReconcile.current;
    if (!queued) return;
    queuedNativePickerReconcile.current = null;
    void runDrive(
      async (token, signal) => {
        const recovered = await reconcileNativePicker(
          token,
          signal,
          queued.expectedAttemptId,
        );
        if (recovered && !signal.aborted)
          setDriveMessage(
            "Review the selected files, then add them to your One file list.",
          );
      },
      { clearMessage: false },
    );
  }, [open, pending?.kind, reconcileNativePicker, runDrive, vaultOwnerToken]);

  useLayoutEffect(() => {
    drainNativePickerReconcile.current = drainQueuedNativePickerReconcile;
    return () => {
      drainNativePickerReconcile.current = () => undefined;
    };
  }, [drainQueuedNativePickerReconcile]);

  const queueNativePickerReconcile = useCallback(
    (expectedAttemptId?: string) => {
      const queued = queuedNativePickerReconcile.current;
      // A callback is scoped to one opaque attempt; startup recovery is not.
      // Retain that specificity if the Vault Owner token renews mid-return.
      if (!queued || expectedAttemptId)
        queuedNativePickerReconcile.current = { expectedAttemptId };
      drainQueuedNativePickerReconcile();
    },
    [drainQueuedNativePickerReconcile],
  );

  const startDrive = (profile: "selected" | "live" = "live") => {
    if (!vaultOwnerToken || driveLock.current) return;
    if (!controller.current || controller.current.signal.aborted) {
      setDriveMessage("Google Drive is still preparing. Try again.");
      return;
    }
    if (Capacitor.isNativePlatform()) {
      void runDrive(async (token, signal) => {
        const isEffectCurrent = () =>
          !signal.aborted && currentToken.current === token;
        if (!user?.uid) throw new Error("native_owner_unavailable");
        const start = await ExternalConnectorService.startOAuthConnect({
          vaultOwnerToken: token,
          connectorId: "google_drive",
          redirectUri: ExternalConnectorService.nativeDriveOAuthCallbackUri(),
          flow: "native",
          profile,
          isEffectCurrent,
          signal,
        });
        const expiresAt = Date.parse(start.expiresAt);
        if (
          !isEffectCurrent() ||
          !start.attemptId ||
          start.connectorId !== "google_drive" ||
          !Number.isFinite(expiresAt) ||
          expiresAt <= Date.now()
        ) {
          throw new Error("invalid_start");
        }
        // Chat supplies a recovery writer for its in-flight draft. Settings
        // has no conversation draft, so there is nothing to capsule there.
        const readiness = onPrepareRecovery
          ? await onPrepareRecovery({
              attemptId: start.attemptId,
              reason: "native_oauth",
            })
          : "ready";
        if (readiness !== "ready") {
          setDriveMessage(readiness === "busy"
            ? "Finish the current chat action before connecting Google Drive."
            : "Your draft could not be saved safely. Try again.");
          return;
        }
        let returned = false;
        let result: Awaited<ReturnType<typeof HushhAuth.connectDrive>>;
        try {
          result = await HushhAuth.connectDrive({
            authorizeUrl: start.authorizeUrl,
            attemptId: start.attemptId,
            expiresAt,
            expectedUserId: user.uid,
          });
          returned = true;
        } finally {
          // A killed WebView never runs this cleanup; its encrypted one-use
          // capsule is then available after the owner's next vault unlock.
          if (returned && isEffectCurrent()) await onClearRecovery?.();
        }
        if (!isEffectCurrent()) return;
        if (result.attemptId !== start.attemptId) {
          // A stale custom-scheme return must not terminate a newer native
          // operation. The exact current attempt remains recoverable through
          // the owner-only pending endpoint after this lock releases.
          queueNativeReconcile(start.attemptId);
          setDriveMessage("Google Drive could not finish connecting. Try again.");
          return;
        }
        if (result.outcome !== "ready") {
          // Older Android browsers can deliver their Custom Tabs return just
          // after RESULT_CANCELED. Reconcile the exact attempt after the
          // native operation releases its lock before treating it as terminal.
          queueNativeReconcile(start.attemptId);
          await refresh(signal);
          if (!signal.aborted) {
            setDriveMessage(
              result.outcome === "cancelled"
                ? "Google Drive connection was cancelled. Your chat and draft stay here."
                : "Google Drive could not finish connecting. Try again.",
            );
          }
          return;
        }
        const finalized = await finalizeNativeDrive(
          token,
          signal,
          start.attemptId,
        );
        if (!signal.aborted) {
          setDriveMessage(
            finalized
              ? profile === "live"
                ? "Live Drive access connected. Ask One to find files."
                : "Google Drive connected. Choose files for One to read."
              : "Google Drive authorization is still settling. Reopen Connectors to check it.",
          );
        }
      });
      return;
    }
    const popup = openDriveOAuthPopup();
    if (!popup) {
      void runDrive(async (token, signal) => {
        const start = await ExternalConnectorService.startOAuthConnect({
          vaultOwnerToken: token,
          connectorId: "google_drive",
          redirectUri: `${oneWebOrigin()}${ROUTES.PROFILE_CONNECTOR_OAUTH_RETURN}`,
          flow: "web",
          profile,
          signal,
        });
        if (signal.aborted || !start.attemptId || start.connectorId !== "google_drive") return;
        const authorizeUrl = new URL(start.authorizeUrl);
        if (
          authorizeUrl.protocol !== "https:" ||
          authorizeUrl.hostname !== "accounts.google.com" ||
          authorizeUrl.pathname !== "/o/oauth2/v2/auth"
        ) throw new Error("invalid_drive_authorize_url");
        assertOAuthReturnOrigin(authorizeUrl.href);
        const readiness = onPrepareRecovery
          ? await onPrepareRecovery({
              attemptId: start.attemptId,
              reason: "web_full_page",
            })
          : "ready";
        if (readiness !== "ready") {
          setDriveMessage(readiness === "busy"
            ? "Finish the current chat action or allow popups before connecting Google Drive."
            : "Your draft could not be saved safely. Allow popups or try again.");
          return;
        }
        if (signal.aborted) {
          await onClearRecovery?.();
          return;
        }
        try {
          window.location.assign(authorizeUrl.href);
        } catch {
          await onClearRecovery?.();
          throw new Error("drive_navigation_failed");
        }
      });
      return;
    }
    const attemptCancel = new AbortController();
    drivePopupCancel.current = attemptCancel;
    setDrivePopupPending(true);
    void runDrive(async (token, signal) => {
      let attempt: DrivePopupAttempt | null = null;
      let popupClosed = false;
      const close = () => {
        if (popupClosed) return;
        popupClosed = true;
        popup.close();
      };
      signal.addEventListener("abort", close, { once: true });
      attemptCancel.signal.addEventListener("abort", close, { once: true });
      const startController = new AbortController();
      const abortStart = (source: AbortSignal) => {
        if (!startController.signal.aborted)
          startController.abort(source.reason);
      };
      const abortForDriveSession = () => abortStart(signal);
      const abortForUserCancel = () => abortStart(attemptCancel.signal);
      signal.addEventListener("abort", abortForDriveSession, { once: true });
      attemptCancel.signal.addEventListener("abort", abortForUserCancel, { once: true });
      if (signal.aborted) abortForDriveSession();
      if (attemptCancel.signal.aborted) abortForUserCancel();
      try {
        let start: Awaited<ReturnType<typeof ExternalConnectorService.startOAuthConnect>>;
        try {
          start = await ExternalConnectorService.startOAuthConnect({
            vaultOwnerToken: token,
            connectorId: "google_drive",
            redirectUri: `${oneWebOrigin()}${ROUTES.PROFILE_CONNECTOR_OAUTH_RETURN}`,
            flow: "web",
            profile,
            signal: startController.signal,
          });
        } catch {
          if (attemptCancel.signal.aborted) {
            if (!signal.aborted) setDriveMessage("Google Drive connection cancelled.");
            return;
          }
          if (signal.aborted) return;
          setDriveMessage("Google Drive sign-in could not start. Check the connection and try again.");
          return;
        }
        if (signal.aborted || attemptCancel.signal.aborted) return;
        if (!start.attemptId || start.connectorId !== "google_drive")
          throw new Error("invalid_start");
        attempt = createDrivePopupAttempt(start.attemptId);
        navigateDriveOAuthPopup(popup, attempt, start.authorizeUrl);
        await waitForDrivePopup(popup, attempt, signal, attemptCancel.signal);
        if (attemptCancel.signal.aborted) {
          if (!signal.aborted) setDriveMessage("Google Drive connection cancelled.");
          return;
        }
        if (!signal.aborted && (await refresh(signal, true)))
          setDriveMessage(
            profile === "live"
              ? latestOverview.current?.connectors.find((item) => item.connectorId === "google_drive")?.status === "connected"
                ? "Live Drive access connected. Ask One to find files."
                : "Google Drive sign-in was not confirmed. Retry Google Drive to check the connection."
              : "Connection checked. Ask One to find a file.",
          );
      } finally {
        if (attempt) clearDrivePopupAttempt(attempt);
        if (drivePopupCancel.current === attemptCancel) drivePopupCancel.current = null;
        if (!signal.aborted) setDrivePopupPending(false);
        signal.removeEventListener("abort", abortForDriveSession);
        attemptCancel.signal.removeEventListener("abort", abortForUserCancel);
        attemptCancel.signal.removeEventListener("abort", close);
        signal.removeEventListener("abort", close);
        popup.close();
      }
    });
  };
  useEffect(() => {
    if (!open || !vaultOwnerToken || !Capacitor.isNativePlatform()) return;
    const handleReturn = (event: Event) => {
      const result = (event as CustomEvent<NativeConnectorReturn>).detail;
      if (!result) return;
      if (result.outcome === "ready") queueNativeReconcile(result.attemptId);
      else if (result.outcome === "cancelled")
        setDriveMessage(
          "Google Drive connection was cancelled. Your chat and draft stay here.",
        );
      else setDriveMessage("Google Drive could not finish connecting. Try again.");
    };
    window.addEventListener(NATIVE_CONNECTOR_RETURN_EVENT, handleReturn);
    queueNativeReconcile();
    return () =>
      window.removeEventListener(NATIVE_CONNECTOR_RETURN_EVENT, handleReturn);
  }, [open, queueNativeReconcile, vaultOwnerToken]);

  useEffect(() => {
    if (!open || !vaultOwnerToken || !Capacitor.isNativePlatform()) return;
    const handlePickerReturn = (event: Event) => {
      const result = (event as CustomEvent<NativeDrivePickerReturn>).detail;
      if (!result) return;
      // The opaque event has no file identifiers. The server-side pending
      // record is the only source for candidates, and confirming it remains a
      // separate owner action.
      queueNativePickerReconcile(result.attemptId);
      if (result.outcome === "cancelled")
        setDriveMessage(
          "Choosing Drive files was cancelled. Your chat and draft stay here.",
        );
      else if (result.outcome === "failed")
        setDriveMessage("Google Drive could not finish choosing files. Try again.");
    };
    window.addEventListener(
      NATIVE_DRIVE_PICKER_RETURN_EVENT,
      handlePickerReturn,
    );
    // Covers an app restart or a return which arrived before the panel
    // mounted. Only opaque candidates are fetched after the vault unlock.
    queueNativePickerReconcile();
    return () =>
      window.removeEventListener(
        NATIVE_DRIVE_PICKER_RETURN_EVENT,
        handlePickerReturn,
      );
  }, [open, queueNativePickerReconcile, vaultOwnerToken]);
  const chooseFiles = () => {
    if (Capacitor.isNativePlatform()) {
      void runDrive(async (token, signal) => {
        const isEffectCurrent = () =>
          !signal.aborted && currentToken.current === token;
        if (!user?.uid) throw new Error("native_owner_unavailable");
        const start = await ExternalConnectorService.startNativePicker({
          vaultOwnerToken: token,
          redirectUri: ExternalConnectorService.nativeDrivePickerCallbackUri(),
          isEffectCurrent,
        });
        const expiresAt = Date.parse(start.expiresAt);
        if (
          !isEffectCurrent() ||
          !/^[A-Za-z0-9_-]{16,128}$/.test(start.attemptId) ||
          !Number.isFinite(expiresAt) ||
          expiresAt <= Date.now()
        ) {
          throw new Error("invalid_picker_start");
        }
        const readiness = onPrepareRecovery
          ? await onPrepareRecovery({
              attemptId: start.attemptId,
              reason: "native_picker",
            })
          : "ready";
        if (readiness !== "ready") {
          setDriveMessage(readiness === "busy"
            ? "Finish the current chat action before choosing Drive files."
            : "Your draft could not be saved safely. Try again.");
          return;
        }
        let returned = false;
        let result: Awaited<ReturnType<typeof HushhAuth.pickDriveFiles>>;
        try {
          result = await HushhAuth.pickDriveFiles({
            authorizeUrl: start.authorizeUrl,
            attemptId: start.attemptId,
            expiresAt,
            expectedUserId: user.uid,
          });
          returned = true;
        } finally {
          if (returned && isEffectCurrent()) await onClearRecovery?.();
        }
        if (!isEffectCurrent()) return;
        if (result.attemptId !== start.attemptId) {
          // A stale custom-scheme result never gets to select documents. Query
          // only the exact active attempt after the browser bridge releases.
          queueNativePickerReconcile(start.attemptId);
          setDriveMessage("Google Drive could not finish choosing files. Try again.");
          return;
        }
        // Custom Tabs can surface RESULT_CANCELED just before the opaque
        // picker-return intent. Reconcile the attempt either way; candidates
        // still require the explicit Add selected files tap below.
        queueNativePickerReconcile(start.attemptId);
        if (result.outcome !== "ready") {
          await refresh(signal);
          if (!signal.aborted)
            setDriveMessage(
              result.outcome === "cancelled"
                ? "Choosing Drive files was cancelled. Your chat and draft stay here."
                : "Google Drive could not finish choosing files. Try again.",
            );
        }
      });
      return;
    }
    void runDrive(async (token, signal) => {
      const session = await ExternalConnectorService.pickerSession(
        token,
        window.location.origin,
      );
      if (signal.aborted) {
        session.accessToken = "";
        return;
      }
      // Release the app's focus trap before Google's in-page picker focuses
      // its own dialog. WebKit can otherwise redirect that first focus back
      // into the app before React commits the asynchronous state update.
      flushSync(() => onExternalModalChange?.(true));
      try {
        const files = await GoogleDrivePickerService.choose(session, signal);
        if (!signal.aborted && files.length)
          updatePendingSelection({
            kind: "web",
            sessionId: session.sessionId,
            expiresAt: Date.parse(session.expiresAt),
            files,
          });
      } finally {
        session.accessToken = "";
        if (!signal.aborted) {
          onExternalModalChange?.(false);
          restorePickerFocus.current = true;
          await refresh(signal);
        }
      }
    });
  };
  const signedInEmail = user?.email?.trim() || undefined;
  const connectMail = (
    purpose: "full" | "send" | "compose" | "modify" = "full",
    options?: { forceSelectAccount?: boolean },
  ) => {
    const signal = controller.current?.signal;
    if (!user || !applicationOwnerId || !signal || signal.aborted || mailLock.current) return;
    const native = Capacitor.isNativePlatform();
    if (native && purpose === "modify") return;
    const resolvedLoginHint = options?.forceSelectAccount ? undefined : signedInEmail;
    const nativePurpose: "send" | "compose" = purpose === "compose" ? "compose" : "send";
    const attempt = createGmailOAuthPopupAttempt(applicationOwnerId, purpose === "send" ? "send" : "read");
    const popup = native ? null : openGmailOAuthPopup(attempt);
    if (!native && !popup) {
      setMailMessage(
        OAUTH_WINDOW_BLOCKED_COPY,
      );
      return;
    }
    const attemptCancel = new AbortController();
    if (popup) {
      mailPopupCancel.current = attemptCancel;
      setMailPopupPending(true);
    }
    mailLock.current = true;
    setMailBusy(true);
    setMailMessage("");
    const close = () => popup?.close();
    signal.addEventListener("abort", close, { once: true });
    void (async () => {
      let webPopupFailureCode: "USER_CANCELLED" | "POPUP_TIMEOUT" | null = null;
      try {
        const idToken = await user.getIdToken();
        if (signal.aborted) return;
        if (native) {
          const start = await GmailReceiptsService.startNativeConnect({
            idToken,
            userId: applicationOwnerId,
            purpose: nativePurpose,
          });
          if (signal.aborted || !start.configured) return;
          let result: Awaited<ReturnType<typeof HushhAuth.connectGmail>>;
          try {
            result = await HushhAuth.connectGmail({
              serverClientId: start.server_client_id,
              purpose: start.purpose,
              preserveSend: nativePurpose === "compose" && gmail.status?.send_permission_granted === true,
              preserveModify: gmail.status?.modify_permission_granted === true,
              ...(resolvedLoginHint ? { loginHint: resolvedLoginHint } : {}),
              ...(options?.forceSelectAccount ? { forceSelectAccount: true } : {}),
            });
          } catch (error) {
            GmailReceiptsService.recordConsentFailure(error, applicationOwnerId);
            throw error;
          }
          if (signal.aborted) {
            GmailReceiptsService.recordConsentFailure({ code: "USER_CANCELLED" }, applicationOwnerId);
            return;
          }
          if (!result.serverAuthCode?.trim()) {
            const error = new Error("Google did not return a Gmail authorization code.");
            GmailReceiptsService.recordConsentFailure(error, applicationOwnerId);
            throw error;
          }
          await GmailReceiptsService.completeNativeConnect({
            idToken,
            userId: applicationOwnerId,
            serverAuthCode: result.serverAuthCode,
            // Native completion records the ordinary connection capability;
            // compose is an additive provider grant retained by the plugin.
            purpose: nativePurpose === "compose" ? "read" : nativePurpose,
          });
        } else if (popup) {
          const start = await GmailReceiptsService.startConnect({
            idToken,
            userId: applicationOwnerId,
            loginHint: resolvedLoginHint ?? null,
            includeGrantedScopes: true,
            purpose,
          });
          if (signal.aborted) return;
          const url = new URL(start.authorize_url);
          if (
            !start.configured ||
            url.origin !== "https://accounts.google.com" ||
            url.pathname !== "/o/oauth2/v2/auth"
          )
            throw new Error("invalid_start");
          navigateGmailOAuthPopup(popup, start.authorize_url);
          await waitForOAuthPopup({
            popup,
            signal,
            cancelSignal: attemptCancel.signal,
            expiresAt: Math.min(
              Date.parse(start.expires_at),
              attempt.startedAt + 10 * 60_000,
            ),
            matches: (value) =>
              isGmailOAuthPopupSettlement(value) &&
              value.attemptId === attempt.attemptId,
            storageValue: readGmailOAuthPopupSettlementFallback,
            readStoredSettlement: () =>
              consumeStoredGmailOAuthPopupSettlement(attempt.attemptId),
            onFinish: (reason) => {
              if (reason === "closed") webPopupFailureCode = "USER_CANCELLED";
              else if (reason === "expired") webPopupFailureCode = "POPUP_TIMEOUT";
            },
          });
          if (attemptCancel.signal.aborted) {
            if (!signal.aborted) setMailMessage("Gmail connection cancelled.");
            return;
          }
        }
        if (!signal.aborted) {
          const status = await gmail.refreshStatus({
            force: true,
            reconcile: false,
          });
          if (!status?.connected && webPopupFailureCode) {
            GmailReceiptsService.recordConsentFailure({
              code: webPopupFailureCode,
            }, applicationOwnerId);
            webPopupFailureCode = null;
          }
          if (!signal.aborted)
            setMailMessage(
              status?.connected
                ? purpose === "compose"
                  ? status.compose_permission_granted
                    ? "Gmail drafts enabled. Review your draft in Chat before saving."
                    : "Gmail drafts permission was not granted. Try again."
                  : purpose === "modify"
                    ? status.modify_permission_granted
                      ? "Gmail organization enabled. Review changes in Chat before applying."
                      : "Gmail organization permission was not granted. Try again."
                    : purpose === "full" && !native
                      ? status.send_permission_granted &&
                        status.compose_permission_granted &&
                        status.modify_permission_granted
                        ? "All Gmail permissions enabled."
                        : "Gmail connected. You can enable remaining permissions anytime."
                      : ""
                : "Gmail is not connected yet. You can retry.",
            );
        }
      } catch {
        if (!signal.aborted && webPopupFailureCode) {
          GmailReceiptsService.recordConsentFailure({
            code: webPopupFailureCode,
          }, applicationOwnerId);
          webPopupFailureCode = null;
        }
        if (!signal.aborted)
          setMailMessage("Could not finish Gmail connection. Try again.");
      } finally {
        if (mailPopupCancel.current === attemptCancel) mailPopupCancel.current = null;
        if (!signal.aborted) setMailPopupPending(false);
        signal.removeEventListener("abort", close);
        popup?.close();
        clearGmailOAuthPopupAttempt(undefined, attempt.attemptId);
        if (controller.current?.signal === signal) mailLock.current = false;
        if (!signal.aborted) setMailBusy(false);
      }
    })();
  };

  /**
   * Connects Calendar without leaving the drawer. Web opens Google's consent
   * in a popup (a new tab if the popup is refused) through the same callback
   * page and settlement contract as the Calendar workspace; native uses the
   * platform Google sign-in sheet. The WebView never navigates, so the vault
   * stays unlocked. A settlement is only a hint: the owner-authenticated
   * status read decides what the drawer shows.
   */
  const connectCalendar = (
    accessLevel: "read" | "manage" = "manage",
    options?: {
      forceSelectAccount?: boolean;
      additional?: boolean;
      accountId?: string;
      includeMailAccess?: boolean;
    },
  ) => {
    const signal = controller.current?.signal;
    if (!user || !signal || signal.aborted || calendarLock.current) return;
    const attemptCancel = new AbortController();
    // Opens the consent window synchronously, inside this click.
    const attempt = connectCalendarInPlace({
      owner: user,
      accessLevel,
      ...(options?.accountId ? { accountId: options.accountId } : {}),
      ...(options?.additional ? { additional: true } : {}),
      ...(options?.forceSelectAccount ? { forceSelectAccount: true } : {}),
      includeCalendarList: true,
      includeMeetingFiles: true,
      includeMailAccess: options?.includeMailAccess ?? true,
      signal,
      cancelSignal: attemptCancel.signal,
    });
    if (attempt.surface === "blocked") {
      setCalendarMessage(
        OAUTH_WINDOW_BLOCKED_COPY,
      );
      return;
    }
    if (attempt.surface === "window") {
      calendarPopupCancel.current = attemptCancel;
      setCalendarPopupPending(true);
    }
    calendarLock.current = true;
    setCalendarBusy(true);
    setCalendarMessage("");
    void attempt.result.then((outcome) => {
      if (calendarPopupCancel.current === attemptCancel)
        calendarPopupCancel.current = null;
      if (controller.current?.signal === signal) calendarLock.current = false;
      if (outcome === "stale" || signal.aborted) return;
      setCalendarPopupPending(false);
      setCalendarBusy(false);
      if (outcome === "connected") {
        calendar.refresh();
        void gmail.refreshStatus({ force: true, reconcile: false });
      }
      const update = googleUpdateNotice(outcome);
      if (update) {
        setCalendarMessage(update);
        return;
      }
      setCalendarMessage(
        outcome === "window_blocked"
          ? OAUTH_WINDOW_BLOCKED_COPY
          : outcome === "phone_handoff"
            ? "Finish connecting Google Calendar on your phone, then check its connection here."
            : outcome === "connected"
          ? "Google Calendar connected."
          : outcome === "failed"
            ? "Could not finish Calendar connection. Try again."
            : calendar.connected ? "Google Calendar changes weren’t enabled." : "",
      );
    });
  };

  const canConnectDrive =
    statusChecked &&
    drive?.available === true;
  const driveConnectionProfile: "live" | "selected" =
    overview?.features.google_drive_live === true ? "live" : "selected";
  const canPick =
    drive?.profile !== "live" &&
    drive?.available !== false &&
    overview?.features.google_drive_picker === true &&
    ["connected", "verifying"].includes(drive?.status ?? "");
  const DISCONNECT_FAILED = "Couldn't disconnect. Try again.";
  const beginDisconnect = (id: string) => {
    setDisconnectFailures((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
    setDisconnecting((current) => ({ ...current, [id]: true }));
  };
  const endDisconnect = (id: string, failure?: string) => {
    setDisconnecting((current) => {
      if (!current[id]) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
    if (failure) setDisconnectFailures((current) => ({ ...current, [id]: failure }));
  };
  /**
   * Ask before a connection changes, without leaving where the person is. From
   * the list the row also keeps its section until they next arrive at the list.
   */
  const askToDisconnect = (id: string, target: string, fromList: boolean) => {
    if (fromList) setPinnedSections((current) => ({ ...current, [id]: true }));
    setConfirm(target);
  };
  const curatedRolloutEnabled = overview?.features.curated_mcp_connectors === true;
  const connectCurated = (connectorId: string, name: string) => {
    const signal = controller.current?.signal;
    if (!vaultOwnerToken || !applicationOwnerId || !signal || signal.aborted || curatedBusy || curatedLock.current) return;
    const connector = overview?.connectors.find((item) => item.connectorId === connectorId);
    if (
      !connector ||
      connector.curatedOAuth !== true ||
      !curatedRolloutEnabled ||
      connector.available !== true
    ) {
      setCuratedMessage(name + " is unavailable here.");
      return;
    }
    if (Capacitor.isNativePlatform()) {
      setCuratedMessage(`Connect ${name} on the web. It works here once connected.`);
      return;
    }
    curatedLock.current = true;
    // Open the sign-in window synchronously in the click, before any awaited
    // work, so the browser keeps the user gesture. This window never navigates
    // on this path, so the memory-only vault key and the chat survive.
    const popup = openCuratedOAuthPopup();
    if (!popup) {
      // Both a popup and a tab were refused. Like Mail, Calendar and Drive, stay
      // here: a full-page redirect would reload the app and re-lock the vault.
      curatedLock.current = false;
      setCuratedMessage(OAUTH_WINDOW_BLOCKED_COPY);
      return;
    }
    const token = vaultOwnerToken;
    const request = ++curatedRequest.current;
    setCuratedBusy(true);
    setCuratedMessage("");
    const session = new AbortController();
    const attemptCancel = new AbortController();
    curatedPopupSession.current = session;
    curatedPopupCancel.current = attemptCancel;
    setCuratedPopupPending(true);
    setCuratedPopupFor(connectorId);
    const endSession = () => session.abort();
    const close = () => popup.close();
    signal?.addEventListener("abort", endSession, { once: true });
    attemptCancel.signal.addEventListener("abort", endSession, { once: true });
    session.signal.addEventListener("abort", close, { once: true });
    if (signal?.aborted) endSession();
    void (async () => {
      let attempt: CuratedPopupAttempt | null = null;
      // A renewed owner token does not end the sign-in (see the token effect);
      // locking the vault, a new owner, unmounting or Cancel does.
      const current = () => !session.signal.aborted && curatedRequest.current === request;
      try {
        let start: Awaited<ReturnType<typeof ExternalConnectorService.startOAuthConnect>>;
        try {
          start = await ExternalConnectorService.startOAuthConnect({
            vaultOwnerToken: token,
            connectorId,
            redirectUri: `${oneWebOrigin()}${ROUTES.PROFILE_CONNECTOR_OAUTH_RETURN}`,
            flow: "web",
            signal: session.signal,
          });
        } catch {
          if (attemptCancel.signal.aborted) {
            if (!signal?.aborted && curatedRequest.current === request) setCuratedMessage("Sign-in cancelled.");
            return;
          }
          if (!current()) return;
          setCuratedMessage(`Could not start ${name}. Try again.`);
          return;
        }
        if (!current()) return;
        if (!start.attemptId || start.connectorId !== connectorId) throw new Error("invalid_start");
        attempt = createCuratedPopupAttempt(connectorId, start.attemptId);
        navigateCuratedOAuthPopup(popup, attempt, start.authorizeUrl);
        await waitForCuratedPopup(popup, attempt, session.signal, attemptCancel.signal);
        if (attemptCancel.signal.aborted) {
          if (!signal?.aborted && curatedRequest.current === request) setCuratedMessage("Sign-in cancelled.");
          return;
        }
        // The popup's outcome is advisory: re-read the owner-authenticated
        // status and report what the server says, not what a message claimed.
        if (current() && (await refresh(session.signal))) {
          const status = latestOverview.current?.connectors.find(
            (item) => item.connectorId === connectorId,
          )?.status;
          setCuratedMessage(
            status === "connected" ? `${name} connected.` : "Sign-in did not finish. Try again.",
          );
        }
      } catch {
        if (current()) setCuratedMessage(`Could not start ${name}. Try again.`);
      } finally {
        if (attempt) clearCuratedPopupAttempt(attempt);
        signal?.removeEventListener("abort", endSession);
        attemptCancel.signal.removeEventListener("abort", endSession);
        session.signal.removeEventListener("abort", close);
        popup.close();
        if (curatedPopupSession.current === session) curatedPopupSession.current = null;
        if (curatedPopupCancel.current === attemptCancel) {
          curatedPopupCancel.current = null;
          if (!signal?.aborted) {
            setCuratedPopupPending(false);
            setCuratedPopupFor(null);
          }
        }
        if (curatedRequest.current === request && !signal?.aborted) setCuratedBusy(false);
        if (controller.current?.signal === signal && curatedRequest.current === request) curatedLock.current = false;
      }
    })();
  };
  const confirmAction = () => {
    const target = confirm;
    const visitSignal = controller.current?.signal;
    // One change per target at a time: a second tap in the same frame reads
    // the same `confirm`, so the guard has to be synchronous.
    if (!target || !visitSignal || visitSignal.aborted || changesInFlight.current.has(target)) return;
    setConfirm(null);
    if (target.startsWith("curated:")) {
      const connectorId = target.slice("curated:".length);
      const token = vaultOwnerToken;
      const signal = controller.current?.signal;
      if (
        !overview?.connectors.some(
          (item) => item.connectorId === connectorId && item.curatedOAuth === true,
        ) ||
        !token || !signal || signal.aborted || curatedBusy
      ) return;
      changesInFlight.current.add(target);
      const request = ++curatedRequest.current;
      curatedDisconnectId.current = connectorId;
      beginDisconnect(connectorId);
      setCuratedBusy(true);
      const providerName =
        overview?.connectors.find((item) => item.connectorId === connectorId)?.displayName ?? "the provider";
      void ExternalConnectorService.disconnect({ vaultOwnerToken: token, connectorId })
        .then(async (result) => {
          if (signal.aborted || currentToken.current !== token || curatedRequest.current !== request) return;
          // The local credential is always gone. Say whether the provider's copy is too.
          setCuratedMessage(
            result?.revocationOutcome === "revoked"
              ? "Disconnected."
              : result?.revocationOutcome === "failed"
                ? `Disconnected in One. ${providerName} did not confirm revoking access; remove it in ${providerName} if needed.`
                : result?.revocationOutcome === "unavailable"
                  ? `Disconnected in One. Remove access in ${providerName} if needed.`
                  : "Disconnected.",
          );
          await refresh(signal);
          if (signal.aborted || curatedRequest.current !== request) return;
          endDisconnect(connectorId);
        })
        .catch(() => {
          if (!signal.aborted && currentToken.current === token && curatedRequest.current === request) {
            setCuratedMessage("Could not disconnect. Try again.");
            endDisconnect(connectorId, DISCONNECT_FAILED);
          }
        })
        .finally(() => {
          if (controller.current?.signal !== signal || curatedRequest.current !== request) return;
          changesInFlight.current.delete(target);
          curatedDisconnectId.current = null;
          if (!signal.aborted) setCuratedBusy(false);
        });
      return;
    }
    if (target.startsWith("plaid:") && activeConnector === "plaid") {
      const itemId = target.slice("plaid:".length);
      const financialData = financial.data?.data;
      const ownerId = applicationOwnerId;
      const ownerToken = vaultOwnerToken;
      const key = vaultKey;
      const signal = controller.current?.signal;
      if (!itemId || !financialData || !ownerId || !ownerToken || !key || !signal || signal.aborted || plaidBusy) return;
      if (!vaultConnections(financialData)[itemId]) return;
      changesInFlight.current.add(target);
      beginDisconnect("plaid");
      setPlaidBusy(true);
      void disconnectVaultPlaid({ userId: ownerId, vaultKey: key, vaultOwnerToken: ownerToken, itemId, financial: financialData, surface: Capacitor.getPlatform() === "ios" ? "ios" : Capacitor.getPlatform() === "android" ? "android" : "web" })
        .then(async (disconnected) => {
          if (signal.aborted || currentToken.current !== ownerToken) return;
          setPlaidMessage(disconnected ? "Bank disconnected." : "Could not disconnect this bank. Retry.");
          endDisconnect("plaid", disconnected ? undefined : DISCONNECT_FAILED);
          if (disconnected) await financial.refresh({ force: true });
        })
        .catch(() => {
          if (!signal.aborted && currentToken.current === ownerToken) {
            setPlaidMessage("Could not disconnect this bank. Retry.");
            endDisconnect("plaid", DISCONNECT_FAILED);
          }
        })
        .finally(() => {
          if (controller.current?.signal !== signal) return;
          changesInFlight.current.delete(target);
          if (!signal.aborted && currentToken.current === ownerToken) setPlaidBusy(false);
        });
      return;
    }
    if (target === "calendar" || target.startsWith("calendar:")) {
      const targetAccountId = target.startsWith("calendar:")
        ? target.slice("calendar:".length)
        : "default";
      const ownerId = applicationOwnerId;
      const ownerToken = vaultOwnerToken;
      const signal = controller.current?.signal;
      if (!ownerId || !ownerToken || !user || !signal || signal.aborted || calendarBusy) return;
      changesInFlight.current.add(target);
      beginDisconnect("calendar");
      setCalendarBusy(true);
      void user.getIdToken()
        .then((idToken) => {
          if (signal.aborted || applicationOwnerId !== ownerId || currentToken.current !== ownerToken) return null;
          return targetAccountId === "default"
            ? GoogleCalendarService.disconnect(idToken, ownerId)
            : GoogleCalendarService.disconnect(idToken, ownerId, targetAccountId);
        })
        .then((result) => {
          if (!result || signal.aborted || applicationOwnerId !== ownerId || currentToken.current !== ownerToken) return;
          setCalendarMessage(
            targetAccountId === "default"
              ? "Google Calendar disconnected."
              : "Additional Google account disconnected.",
          );
          if (activeConnectorRef.current === "gmail" && targetAccountId !== "default") {
            setMailMessage("Additional Google account disconnected.");
          }
          endDisconnect("calendar");
          calendar.refresh();
          void gmail.refreshStatus({ force: true, reconcile: false });
        })
        .catch(() => {
          if (!signal.aborted && currentToken.current === ownerToken) {
            setCalendarMessage("Could not disconnect Google Calendar. Try again.");
            endDisconnect("calendar", DISCONNECT_FAILED);
          }
        })
        .finally(() => {
          if (controller.current?.signal !== signal) return;
          changesInFlight.current.delete(target);
          if (!signal.aborted) {
            setCalendarBusy(false);
            endDisconnect("calendar");
          }
        });
      return;
    }
    updatePendingSelection(null);
    if (target === "mail") {
      const signal = controller.current?.signal;
      if (mailLock.current || !signal || signal.aborted) return;
      mailLock.current = true;
      changesInFlight.current.add(target);
      beginDisconnect("gmail");
      setMailBusy(true);
      void gmail
        .disconnectGmail()
        .then(() => {
          if (signal.aborted) return;
          setMailMessage("Gmail disconnected. Other connections are unchanged.");
          endDisconnect("gmail");
        })
        .catch(() => {
          if (signal.aborted) return;
          setMailMessage("Could not disconnect Gmail. Check and retry.");
          endDisconnect("gmail", DISCONNECT_FAILED);
        })
        .finally(() => {
          if (controller.current?.signal !== signal) return;
          mailLock.current = false;
          changesInFlight.current.delete(target);
          if (!signal.aborted) setMailBusy(false);
        });
      return;
    }
    if (target === "drive") {
      if (driveLock.current) return;
      changesInFlight.current.add(target);
      beginDisconnect("google_drive");
      void runDrive(async (token, signal) => {
        let result: Awaited<ReturnType<typeof ExternalConnectorService.disconnect>>;
        try {
          result = await ExternalConnectorService.disconnect({
            vaultOwnerToken: token,
            connectorId: "google_drive",
          });
        } catch (error) {
          if (!signal.aborted) endDisconnect("google_drive", DISCONNECT_FAILED);
          throw error;
        }
        if (signal.aborted) return;
        setDocuments([]);
        setDriveMessage(
          result.revocationOutcome === "revoked"
            ? "Google Drive disconnected. Other connections are unchanged."
            : "Google Drive is disabled in One. Google revocation was not confirmed; remove access in your Google account if needed.",
        );
        endDisconnect("google_drive");
        await refresh(signal);
        await refreshDocuments(signal);
      }).finally(() => {
        if (controller.current?.signal !== visitSignal) return;
        changesInFlight.current.delete(target);
        endDisconnect("google_drive");
      });
      return;
    }
    // A selected Drive file, offered only from the Drive detail.
    if (activeConnector !== "google_drive") return;
    void runDrive(async (token, signal) => {
      await ExternalConnectorService.removeDocument(token, target);
      if (!signal.aborted) {
        await refresh(signal);
        await refreshDocuments(signal);
      }
    });
  };
  const confirmBusy =
    confirm === "mail"
      ? mailBusy
      : confirm === "calendar" || confirm?.startsWith("calendar:")
        ? calendarBusy
        : confirm?.startsWith("curated:")
          ? curatedBusy
        : confirm?.startsWith("plaid:")
          ? plaidBusy
          : driveBusy;
  const additionalMailAccounts = useMemo(
    () =>
      (calendar.status?.accounts ?? []).filter(
        (item) =>
          item.account_id !== "default" &&
          (item.gmail_read_enabled === true ||
            (typeof item.scope_csv === "string" &&
              item.scope_csv.includes("gmail.readonly"))),
      ),
    [calendar.status?.accounts],
  );
  const connectedMailAccountsCount =
    (gmail.status?.connected && !gmail.status?.needs_reauth ? 1 : 0) +
    additionalMailAccounts.filter((item) => item.connected && item.status !== "needs_reauth")
      .length;
  const mailConnected = connectedMailAccountsCount > 0;
  const driveConnected = ["connected", "verifying"].includes(drive?.status ?? "");
  // `calendar.connected` is the main account, which the row's own actions change.
  const calendarState = calendarConnection(calendar.status);
  const calendarConnected = calendar.connected || calendarState.connected;
  const calendarNeedsReconnect = !calendarConnected && calendarState.needsReconnect;
  const mailAccountDetail = !gmail.loadingStatus && !gmail.statusError &&
    (gmail.status?.connected || gmail.status?.needs_reauth)
      ? connectorAccountDetail(gmail.status.google_email, gmail.status.needs_reauth ? "needs_reauth" : "connected")
      : undefined;
  const calendarAccountDetail = calendar.loaded && !calendar.error &&
    (calendarConnected || calendarNeedsReconnect)
      ? calendarNeedsReconnect
        ? connectorAccountDetail(calendarState.lapsed.length > 1 ? `${calendarState.lapsed.length} accounts` : calendarState.lapsed[0], "needs_reauth")
        : calendarState.lapsedNote
          ? `Connected · ${calendarState.lapsedNote}`
          : calendarState.workingCount > 1
            ? `${calendarState.workingCount} connected accounts`
            : connectorAccountDetail(calendarState.email ?? calendar.status?.google_email)
      : undefined;
  const driveAccountDetail = statusChecked && !loading &&
    (driveConnected || drive?.status === "needs_reauth")
      ? connectorAccountDetail(drive?.accountLabel, drive?.status === "verifying" ? "verifying" : drive?.status === "needs_reauth" ? "needs_reauth" : "connected")
      : undefined;
  // Legacy responses describe the primary at the top level. An explicit
  // inventory must independently identify that same connected primary.
  const currentCalendar = calendar.loaded && !calendar.loading && !calendar.error && calendar.connected
    ? calendar.status : null;
  const primaries = currentCalendar?.accounts?.filter(row => row.account_id === "default");
  const primary = primaries?.length === 1 ? primaries[0] : undefined;
  const primaryVerified = !primaries || (primary?.connected && primary.status === "connected" &&
    (!currentCalendar?.google_email || !primary.google_email ||
      currentCalendar.google_email.toLowerCase() === primary.google_email.toLowerCase()));
  const calendarGrant = primaryVerified ? currentCalendar : null;
  const primaryAllowsChanges = !primary || (calendarGrant && googleCalendarPermissions({
    ...calendarGrant, ...primary, scope_csv: primary.scope_csv ?? "",
  }).manage);
  const calendarPermissions = googleCalendarPermissions(
    calendarGrant && !primaryAllowsChanges ? { ...calendarGrant, access_level: null } : calendarGrant,
  );
  const calendarStatusLabel = calendar.error
    ? "Status unavailable"
    : !calendar.loaded || calendar.loading
      ? "Checking Google Calendar connection"
      : calendarConnected
        ? calendarState.lapsedNote ? `Connected · ${calendarState.lapsedNote}` : "Connected"
        : calendarNeedsReconnect
          ? "Reconnect needed"
          : "Not connected";
  const calendarDescription = calendar.error
    ? "We couldn’t check your calendar connection."
    : !calendar.loaded || calendar.loading
      ? "Checking your calendar connection."
      : calendarConnected
        ? calendarPermissions.manage
          ? "Schedule & availability · changes require approval"
          : "Availability & schedule"
        : calendarNeedsReconnect
          ? "Reconnect to check your schedule."
          : "Schedule & availability";
  const calendarConnectLabel = calendar.status?.status === "needs_reauth"
    ? "Reconnect Google Calendar"
    : "Connect Google Calendar";
  const connectedCalendarAccounts = useMemo(() => {
    const raw = calendar.status?.accounts?.filter(
      (item) => item.connected || item.status === "needs_reauth",
    );
    if (raw && raw.length > 0) return raw;
    if (calendar.connected || calendarNeedsReconnect) {
      return [
        {
          account_id: "default",
          google_email: calendar.status?.google_email ?? null,
          status: calendarNeedsReconnect ? ("needs_reauth" as const) : ("connected" as const),
          connected: calendar.connected,
          access_level: calendar.status?.access_level ?? null,
          calendar_list_access: calendar.status?.calendar_list_access === true,
        },
      ];
    }
    return [];
  }, [
    calendar.connected,
    calendar.status?.access_level,
    calendar.status?.accounts,
    calendar.status?.calendar_list_access,
    calendar.status?.google_email,
    calendarNeedsReconnect,
  ]);
  const showConnector = (id: string) => {
    setConfirm(null);
    setActiveConnector(id);
  };
  // A row that cannot connect says why, beside the action that checks again.
  const driveBlockedReason = driveConnected || canConnectDrive || loading
    ? undefined
    : statusChecked ? DRIVE_SIGN_IN_OFF : "We couldn’t check this connection.";
  const entries: ConnectorListEntry[] = [
    {
      id: "gmail",
      name: "Gmail",
      detail: gmail.status?.needs_reauth ? "Reconnect needed" : undefined,
      accountDetail:
        connectedMailAccountsCount > 1
          ? `${connectedMailAccountsCount} connected accounts`
          : mailAccountDetail,
      connected: mailConnected,
      onOpen: () => showConnector("gmail"),
      pending: disconnecting.gmail ? "disconnect" : mailPopupPending ? "connect" : undefined,
      failure: disconnectFailures.gmail,
      action: mailConnected
        ? { label: "Disconnect Gmail", onClick: () => askToDisconnect("gmail", "mail", true), disabled: mailBusy }
        : {
            label: "Connect Gmail",
            onClick: () => {
              showConnector("gmail");
              connectMail();
            },
            disabled: mailBusy,
          },
    },
    {
      id: "google_drive",
      name: "Google Drive",
      accountDetail: driveAccountDetail ?? driveBlockedReason,
      detail: drive?.status === "needs_reauth"
        ? "Reconnect needed"
        : canConnectDrive && driveConnectionProfile === "selected"
          ? "Selected files only"
          : undefined,
      connected: driveConnected,
      onOpen: () => showConnector("google_drive"),
      pending: disconnecting.google_drive ? "disconnect" : drivePopupPending ? "connect" : undefined,
      failure: disconnectFailures.google_drive,
      action: driveConnected
        ? { label: "Disconnect Google Drive", onClick: () => askToDisconnect("google_drive", "drive", true), disabled: driveBusy }
        : !canConnectDrive
          ? loading
            ? undefined
            : { label: "Check Google Drive again", buttonText: "Try again", onClick: () => retryDrive(), disabled: driveBusy }
        : {
            label: driveConnectionProfile === "live" ? "Review Google Drive access" : "Connect Google Drive",
            buttonText: "Connect",
            onClick: () => {
              showConnector("google_drive");
              if (driveConnectionProfile !== "live") startDrive(driveConnectionProfile);
            },
            disabled: driveBusy || loading || !canConnectDrive,
          },
      trailingText: !driveConnected && !canConnectDrive && loading ? "Checking" : undefined,
    },
    {
      id: "calendar",
      name: "Google Calendar",
      accountDetail: calendarAccountDetail,
      connected: calendarConnected,
      onOpen: () => showConnector("calendar"),
      pending: disconnecting.calendar ? "disconnect" : calendarPopupPending ? "connect" : undefined,
      failure: disconnectFailures.calendar,
      detail: calendar.error
        ? "Status unavailable"
        : !calendar.loaded || calendar.loading
          ? "Checking connection"
          : calendarConnected
            ? "Connected"
            : calendarNeedsReconnect
              ? "Reconnect needed"
              : "Schedule & availability",
      // With only another account working, each account's own action is inside.
      action: !calendar.loaded || calendar.error || (calendarConnected && !calendar.connected) ? undefined : {
        label: calendar.connected ? "Disconnect Google Calendar" : calendarConnectLabel,
        onClick: () => {
          if (calendar.connected) {
            askToDisconnect("calendar", "calendar", true);
            return;
          }
          showConnector("calendar");
          connectCalendar();
        },
        disabled: calendarBusy,
      },
      trailingText: !calendar.loaded ? "Checking" : undefined,
    },
    {
      id: "plaid",
      name: "Plaid",
      accountDetail: plaidConnections.length
        ? `${plaidConnections.length} connected ${plaidConnections.length === 1 ? "bank" : "banks"}`
        : undefined,
      connected: plaidConnections.length > 0,
      onOpen: () => showConnector("plaid"),
      pending: disconnecting.plaid ? "disconnect" : plaidBusy && plaidConnections.length === 0 ? "connect" : undefined,
      failure: disconnectFailures.plaid,
      detail: financial.error
        ? "Status unavailable"
        : financial.loading
          ? "Checking connection"
          : plaidConnections.some((item) => item.status === "needs_relink")
            ? "Reconnect needed"
            : plaidConnections.length
              ? "Connected"
              : "Link bank & investment accounts",
      action:
        financial.loading || financial.error || plaidConnections.length > 0
          ? undefined
          : {
              label: "Connect Plaid",
              onClick: () => {
                showConnector("plaid");
                void connectPlaidFromChat();
              },
              disabled: plaidBusy,
            },
      trailingText: financial.loading ? "Checking" : undefined,
    },
    ...(surface === "profile" ? ["instagram", "linkedin"].map((id): ConnectorListEntry => ({
      id,
      name: id === "instagram" ? "Instagram" : "LinkedIn",
      connected: false,
      detail: "Not connected",
      onOpen: () => showConnector(id),
      action: {
        label: `Connect ${id === "instagram" ? "Instagram" : "LinkedIn"}`,
        onClick: () => showConnector(id),
      },
    })) : []),
    ...(overview?.connectors ?? [])
      .filter((item, index, items) => {
        if (surface === "profile" && ["instagram", "linkedin"].includes(item.connectorId)) return false;
        if (["google_drive", "gmail", "calendar", "plaid"].includes(item.connectorId)) return false;
        if (items.findIndex((candidate) => candidate.connectorId === item.connectorId) !== index) return false;
        // A reviewed manifest may request a card before its runtime row is
        // actionable. It is still rendered, but can never grant OAuth itself.
        if (item.catalogCard === true) return true;
        // A curated connector shows when it can accept a new grant, or while
        // an existing owner grant still needs a Disconnect/recovery path.
        if (item.curatedOAuth === true) {
          const hasExistingGrant = !["not_connected", "revoked"].includes(item.status);
          return (curatedRolloutEnabled && item.available === true) || hasExistingGrant;
        }
        return true;
      })
      .map((item): ConnectorListEntry => {
        const storedGrant = !["not_connected", "revoked"].includes(item.status);
        const curated = item.curatedOAuth === true;
        const canStartCurated =
          curated && curatedRolloutEnabled && item.available === true;
        const isCatalogUnavailable = item.catalogState === "unavailable";
        const catalogStateLabel =
          item.catalogState === "setup_pending"
            ? "Setup pending"
            : item.catalogState === "discovery_pending"
              ? "Discovery pending"
              : undefined;
        const isStripeActionable = Boolean(item.stripeReadiness) && !storedGrant;
        // A curated connection stuck before verification cannot be used by Kai,
        // so it reads as needing reconnect rather than as connected.
        const signInNeeded =
          item.status === "needs_reauth" || (curated && item.status === "verifying");
        return {
          id: item.connectorId,
          name: item.displayName,
          detail: isStripeActionable
            ? "Payments & payouts"
            : signInNeeded && canStartCurated
              ? CURATED_RECONNECT_STATUS
              : curated && storedGrant && !canStartCurated
                ? CURATED_UNAVAILABLE_STATUS
                : undefined,
          accountDetail:
            isCatalogUnavailable && !storedGrant
              ? CATALOG_UNAVAILABLE_DETAIL
              : curated && storedGrant && !canStartCurated
                ? CURATED_UNAVAILABLE_STATUS
                : undefined,
          connected: curated ? item.status === "connected" : storedGrant,
          onOpen: storedGrant || canStartCurated || item.stripeReadiness ? () => showConnector(item.connectorId) : undefined,
          pending: disconnecting[item.connectorId] ? "disconnect" : undefined,
          failure: disconnectFailures[item.connectorId],
          action: isStripeActionable
            ? {
                label: `Connect ${item.displayName}`,
                onClick: () => showConnector(item.connectorId),
                disabled: loading,
              }
            : !curated
              ? undefined
              : canStartCurated && (signInNeeded || !storedGrant)
                ? {
                    label: `${signInNeeded ? "Reconnect" : "Connect"} ${item.displayName}`,
                    onClick: () => {
                      showConnector(item.connectorId);
                      connectCurated(item.connectorId, item.displayName);
                    },
                    disabled: curatedBusy || loading,
                  }
                : storedGrant
                  ? {
                      label: `Disconnect ${item.displayName}`,
                      onClick: () => askToDisconnect(item.connectorId, `curated:${item.connectorId}`, true),
                      disabled: curatedBusy,
                    }
                  : undefined,
          trailingText:
            isStripeActionable || isCatalogUnavailable
              ? undefined
              : catalogStateLabel ??
                (!storedGrant && !curated ? labels[item.status] : undefined),
        };
      }),
  ];
  const query = search.trim().toLocaleLowerCase();
  const matchingEntries = entries.filter(
    (entry) =>
      !query ||
      `${entry.name} ${entry.detail ?? ""} ${entry.accountDetail ?? ""}`.toLocaleLowerCase().includes(query),
  );
  // A row the person acted on from the list keeps its section until they next
  // arrive at the list: the list never re-sorts under their finger.
  const sitsInConnected = (entry: ConnectorListEntry) =>
    pinnedSections[entry.id] ?? entry.connected;
  const connectedEntries = matchingEntries.filter(sitsInConnected);
  const availableEntries = matchingEntries.filter((entry) => !sitsInConnected(entry));
  const selectedCatalog = overview?.connectors.find(
    (item) => item.connectorId === activeConnector,
  );
  const canStartSelectedCurated = Boolean(
    selectedCatalog &&
      selectedCatalog.curatedOAuth === true &&
      curatedRolloutEnabled &&
      selectedCatalog.available === true,
  );

  const inProfile = surface === "profile";
  const token = vaultOwnerToken;
  const currentPresentation = () => committedPresentation.current === presentationBinding && open && !!token &&
    currentToken.current === token && !!controller.current && !controller.current.signal.aborted;
  const guardPresentation = (action: () => void) => () => { if (currentPresentation()) action(); };
  const detailAction = (label: string, disabled: boolean, run: () => void, destructive = false): ConnectorDetailAction => ({
    label, disabled, ...(destructive ? { destructive: true } : {}),
    run: guardPresentation(() => { if (!disabled) run(); }),
  });
  const retryDrive = () => { void runDrive(async (_token, signal) => {
    await refresh(signal, true);
    if (!signal.aborted) await refreshDocuments(signal);
  }); };
  const changeDriveBackground = (next: boolean) => { void runDrive(async (token, signal) => {
    const write = { owner: unlockOwner };
    backgroundWrite.current = write;
    setLiveBackgroundChange("saving");
    try {
      const confirmed = await ExternalConnectorService.setLiveBackground(token, next);
      if (signal.aborted || currentToken.current !== token) return;
      setLiveBackground(confirmed); setLiveBackgroundChange(null);
      setDriveMessage(confirmed ? "Background Drive access is on." : "Background Drive access is off.");
    } catch (error) {
      if (signal.aborted || currentToken.current !== token) return;
      setLiveBackgroundChange(next ? "on" : "off"); throw error;
    } finally {
      if (backgroundWrite.current === write) {
        backgroundWrite.current = null;
        if (committedPresentation.current && liveUnlockOwner.current === write.owner &&
            (controller.current?.signal !== signal || currentToken.current !== token)) {
          // Read back after a retired view/credential; never replay the write.
          retryLiveBackground(attempt => attempt + 1);
          // Same-visit renewal leaves release/draining to runDrive's finally.
          if (controller.current?.signal !== signal) {
            driveLock.current = false; setDriveBusy(false);
            if (queuedNativeReconcile.current) queueMicrotask(() => drainNativeReconcile.current());
            if (queuedNativePickerReconcile.current) queueMicrotask(() => drainNativePickerReconcile.current());
          }
        }
      }
    }
  }); };
  const confirmDriveSelection = () => {
    if (!pending) return;
    void runDrive(async (token, signal) => {
      if (pending.kind === "native") {
        const selected = await ExternalConnectorService.confirmNativePicker({ vaultOwnerToken: token, attemptId: pending.attemptId,
          backgroundProcessing: allowBackground, isEffectCurrent: () => !signal.aborted && currentToken.current === token });
        if (!signal.aborted) setDocuments(selected.documents);
      } else await ExternalConnectorService.selectDocuments(token, pending.sessionId, pending.files.map(file => file.id), allowBackground);
      if (!signal.aborted) { restorePickerFocus.current = true; updatePendingSelection(null); await refreshDocuments(signal); }
    });
  };
  const cancelDriveSelection = () => {
    if (!pending) return;
    if (pending.kind !== "native") { restorePickerFocus.current = true; updatePendingSelection(null); return; }
    void runDrive(async (token, signal) => {
      await ExternalConnectorService.cancelNativePicker({ vaultOwnerToken: token, attemptId: pending.attemptId,
        isEffectCurrent: () => !signal.aborted && currentToken.current === token });
      if (!signal.aborted) { restorePickerFocus.current = true; updatePendingSelection(null); }
    });
  };
  const refreshDriveFiles = () => {
    const signal = controller.current?.signal;
    if (signal) void refreshDocuments(signal).catch(() => { if (!signal.aborted) setDriveMessage("Could not refresh files. Try again."); });
  };
  const changeFileBackground = (item: DriveDocument, enabled: boolean) => { void runDrive(async (token, signal) => {
    await ExternalConnectorService.setDocumentProcessing(token, item.documentId, enabled);
    await refreshDocuments(signal);
  }); };
  const syncDriveFile = (item: DriveDocument) => { void runDrive(async (token, signal) => {
    await ExternalConnectorService.syncDocument(token, item.documentId);
    await refreshDocuments(signal);
  }); };
  const driveBackgroundDescription = liveBackgroundChange === "saving" ? "Saving" : liveBackground === null ?
    liveBackgroundError ? "Couldn’t check background access." : "Checking background access" : liveBackgroundChange ?
      `Couldn’t turn ${liveBackgroundChange}. Try again.` : liveBackground ? "Agent One works while you’re away." : "Paused while you’re away.";
  const showGoogleClearanceNote = isProductionVisitorPostureEnabled();
  const driveDetail: Extract<ConnectorDetailPresentation, { kind: "drive" }> = {
    kind: "drive", account: drive?.accountLabel || "Search and read files",
    status: loading ? "Checking Google Drive" : !statusChecked ? "Connection status unavailable" : drive ?
      drive.status === "verifying" && drive.profile === "live" ? "Authorized · connection check needed" : labels[drive.status] ?? "Status unavailable" : "Not connected",
    message: drivePopupPending ? "Preparing secure Google sign-in" : driveBusy ? "Updating Google Drive" : driveMessage,
    connected: drive?.status === "connected", busy: driveBusy, mutationPending: () => driveLock.current || drivePublications.mutationPending(),
    notes: [
      ...(showGoogleClearanceNote ? [GOOGLE_APPS_CLEARANCE_NOTE] : []),
      ...(overview?.features.google_drive_live === true && (drive?.status !== "connected" || drive.profile !== "live") ? [overview.driveAgentPackagesEnabled === true ?
        "Agent One prepares packets from your Drive automatically." : "Full Drive access lets One find and share matching files for approved document requests. You can turn background access off anytime."] : []),
      ...(canConnectDrive && driveConnectionProfile === "selected" && !hasDriveGrant ? ["You can choose files after connecting. One cannot search your entire Drive with this access."] : []),
      ...(drive?.profile === "live" && drive.status === "connected" ? ["Sharing a file requires your approval. One inspects matching Drive files on demand and delivers a sealed snapshot inside Hussh without changing your Google Drive sharing permissions."] : []),
      ...(statusChecked && !canConnectDrive && !hasDriveGrant ? [DRIVE_SIGN_IN_OFF] : []),
    ],
    actions: [
      ...(canConnectDrive && (!hasDriveGrant || drive?.status === "needs_reauth" || drive?.status === "error") ? [detailAction("Connect Google Drive", driveBusy || loading, () => { void startDrive(driveConnectionProfile); })] : []),
      ...(canConnectDrive && drive?.status === "connected" && drive.profile !== "live" ? [detailAction("Enable full Drive access", driveBusy || loading, () => { void startDrive("live"); })] : []),
      ...(!statusChecked || !canConnectDrive && drive?.status !== "connected" || drive?.status === "error" || drive?.status === "verifying" && drive.profile === "live" ? [detailAction("Retry Google Drive", driveBusy || loading, retryDrive)] : []),
      ...(hasDriveGrant ? [detailAction("Disconnect Google Drive", driveBusy, () => setConfirm("drive"), true)] : []),
      ...(drivePopupPending ? [detailAction("Cancel sign-in", false, () => drivePopupCancel.current?.abort())] : []),
      ...(canPick ? [detailAction("Choose files", driveBusy || !!pending, () => { void chooseFiles(); })] : []),
      ...(documents.length ? [detailAction("Refresh files", driveBusy, refreshDriveFiles)] : []),
    ],
    background: drive?.profile === "live" && drive.status === "connected" ? {
      enabled: liveBackground, description: driveBackgroundDescription, busy: driveBusy,
      change: next => { if (currentPresentation() && !driveBusy && liveBackground !== null) changeDriveBackground(next); },
      ...(liveBackground === null && liveBackgroundError ? { retry: detailAction("Retry setting", false, () => retryLiveBackground(attempt => attempt + 1)) } : {}),
    } : null,
    selection: pending ? { files: pending.files.map(file => ({ name: file.name })), background: allowBackground,
      canPrepare: overview?.features.drive_document_indexing === true, busy: driveBusy,
      changeBackground: next => { if (currentPresentation() && !driveBusy && overview?.features.drive_document_indexing) setAllowBackground(next); },
      confirm: detailAction("Add selected files", driveBusy, confirmDriveSelection), cancel: detailAction("Cancel selection", driveBusy, cancelDriveSelection),
    } : null,
    files: documents.map(item => ({ key: item.documentId, name: item.name, background: item.backgroundProcessing === true,
      status: !item.backgroundProcessing && item.status === "queued" ? "Background processing is off" : labels[item.status] ?? "Status unavailable",
      ...(overview?.features.drive_document_indexing || item.backgroundProcessing ? { changeBackground: (next: boolean) => {
        if (currentPresentation() && !driveBusy) changeFileBackground(item, next);
      } } : {}),
      ...(item.backgroundProcessing && overview?.features.drive_document_indexing ? { sync: detailAction("Sync now", driveBusy, () => syncDriveFile(item)) } : {}),
      remove: detailAction("Remove", driveBusy, () => setConfirm(item.documentId), true),
    })),
    collection: collectionActive ? driveCollection : null, groups: groupsActive ? driveGroups : null,
    packets: drivePackets, packet: ownerPacket, publications: drivePublications, trust: documentTrust,
  };
  const isNativeMailSurface = Capacitor.isNativePlatform();
  const missingMailPermissionsCount = gmail.status?.connected
    ? [
        gmail.status.send_permission_granted !== true,
        gmail.status.compose_permission_granted !== true,
        !isNativeMailSurface && gmail.status.modify_permission_granted !== true,
      ].filter(Boolean).length
    : 0;
  const mailDetail: Extract<ConnectorDetailPresentation, { kind: "gmail" }> = {
    kind: "gmail", account: gmail.status?.google_email || "Gmail",
    status: gmail.loadingStatus ? "Checking Gmail" : gmail.statusError ? "Status unavailable" : gmail.status?.needs_reauth ? "Reconnect needed" : gmail.status?.connected ? "Connected" : "Not connected",
    message: mailBusy ? "Updating Gmail" : mailMessage,
    ...(showGoogleClearanceNote ? { note: GOOGLE_APPS_CLEARANCE_NOTE } : {}),
    connected: gmail.status?.connected === true,
    sendAllowed: gmail.status?.send_permission_granted === true,
    draftsAllowed: gmail.status?.compose_permission_granted === true,
    modifyAllowed: gmail.status?.modify_permission_granted === true,
    ...(!gmail.status?.connected || gmail.status?.needs_reauth ? { connect: detailAction("Connect Gmail", mailBusy || gmail.loadingStatus, () => { void connectMail(); }) } : {}),
    ...(gmail.status?.connected || gmail.status?.needs_reauth ? { disconnect: detailAction("Disconnect Gmail", mailBusy, () => setConfirm("mail"), true) } : {}),
    ...(gmail.statusError ? { retry: detailAction("Retry Gmail", mailBusy, () => { void gmail.refreshStatus({ force: true, reconcile: false }); }) } : {}),
    ...(gmail.status?.connected && !gmail.status.send_permission_granted ? { enableSend: detailAction("Enable Gmail sending", mailBusy || gmail.loadingStatus, () => { void connectMail("send"); }) } : {}),
    ...(gmail.status?.connected && !gmail.status.compose_permission_granted ? { enableDrafts: detailAction("Enable Gmail drafts", mailBusy || gmail.loadingStatus, () => { void connectMail("compose"); }) } : {}),
    ...(gmail.status?.connected && !isNativeMailSurface && !gmail.status.modify_permission_granted ? { enableModify: detailAction("Enable Gmail organize", mailBusy || gmail.loadingStatus, () => { void connectMail("modify"); }) } : {}),
    ...(gmail.status?.connected && !isNativeMailSurface && missingMailPermissionsCount >= 2 ? { enableAll: detailAction("Enable all Gmail permissions", mailBusy || gmail.loadingStatus, () => { void connectMail("full"); }) } : {}),
    ...(mailPopupPending ? { cancelSignIn: detailAction("Cancel sign-in", false, () => mailPopupCancel.current?.abort()) } : {}),
  };
  const calendarDetail: Extract<ConnectorDetailPresentation, { kind: "calendar" }> = {
    kind: "calendar", description: calendarDescription, status: calendarStatusLabel,
    message: calendarPopupPending ? "Finish signing in with Google in the window that opened." : calendarBusy ? "Updating Google Calendar" : calendarMessage,
    helper: showGoogleClearanceNote ? GOOGLE_APPS_CLEARANCE_NOTE : null,
    connection: calendar.connected ? detailAction("Disconnect Google Calendar", calendarBusy, () => setConfirm("calendar"), true) :
      detailAction(calendarConnectLabel, calendarBusy, () => { void connectCalendar(); }),
    permissions: calendarGrant ? calendarPermissions.rows : [],
    ...(calendarGrant && !calendarPermissions.manage ? {
      enableChanges: detailAction("Enable calendar changes", calendarBusy || calendar.loading, () => { void connectCalendar("manage"); }),
    } : {}),
    ...(calendar.error ? { retry: detailAction("Retry", false, () => { void calendar.refresh(); }) } : {}),
    ...(calendarPopupPending ? { cancelSignIn: detailAction("Cancel sign-in", false, () => calendarPopupCancel.current?.abort()) } : {}),
  };
  async function connectPlaidFromChat() {
    if (inProfile) {
      onBack();
      router.push(ROUTES.KAI_PORTFOLIO_SOURCES);
      return;
    }
    if (!applicationOwnerId || !vaultOwnerToken || !vaultKey || plaidBusy ||
        liveUnlockOwner.current !== unlockOwner || changesInFlight.current.has("plaid:connect")) return;
    changesInFlight.current.add("plaid:connect");
    setPlaidBusy(true);
    setPlaidMessage("Connecting bank");
    try {
      const result = await connectVaultPlaid({
        userId: applicationOwnerId,
        vaultOwnerToken,
        vaultKey,
        originSurface: "agentone_chat",
      });
      if (liveUnlockOwner.current !== unlockOwner) return;
      setPlaidMessage(result.status === "connected" ? "Bank connected." :
        result.status === "blocked" ? result.reason : "");
      if (result.status === "connected") {
        await financial.refresh({ force: true });
        const { syncPlaidPostureToPersonalWikiBestEffort } = await import(
          "@/lib/finance/plaid-vault/wiki-posture-sync"
        );
        await syncPlaidPostureToPersonalWikiBestEffort({
          userId: applicationOwnerId,
          vaultKey,
          vaultOwnerToken,
          financial: financial.data?.data,
        });
      }
    } catch {
      if (liveUnlockOwner.current === unlockOwner) setPlaidMessage("Could not connect that bank. Try again.");
    } finally {
      if (liveUnlockOwner.current === unlockOwner) {
        changesInFlight.current.delete("plaid:connect");
        setPlaidBusy(false);
      }
    }
  }

  async function refreshPlaidLive() {
    if (!applicationOwnerId || !vaultOwnerToken || !vaultKey || plaidBusy ||
        liveUnlockOwner.current !== unlockOwner || changesInFlight.current.has("plaid:refresh")) return;
    changesInFlight.current.add("plaid:refresh");
    setPlaidBusy(true);
    setPlaidMessage("Refreshing live bank data");
    try {
      const outcome = await refreshVaultConnections({
        userId: applicationOwnerId,
        vaultKey,
        vaultOwnerToken,
        financial: financial.data?.data,
        force: true,
      });
      if (liveUnlockOwner.current !== unlockOwner) return;
      await financial.refresh?.({ force: true });
      if (outcome.refreshed > 0) {
        const { syncPlaidPostureToPersonalWikiBestEffort } = await import(
          "@/lib/finance/plaid-vault/wiki-posture-sync"
        );
        await syncPlaidPostureToPersonalWikiBestEffort({
          userId: applicationOwnerId,
          vaultKey,
          vaultOwnerToken,
          financial: financial.data?.data,
        });
      }
      if (liveUnlockOwner.current !== unlockOwner) return;
      setPlaidMessage(
        outcome.needsRelink.length > 0
          ? "Reconnect needed before refreshing."
          : outcome.failed > 0
            ? "Could not refresh all bank records. Try again."
            : outcome.refreshed > 0
              ? "Live bank snapshot updated."
              : "Bank records are already up to date.",
      );
    } catch {
      if (liveUnlockOwner.current === unlockOwner) setPlaidMessage("Could not refresh live bank data. Try again.");
    } finally {
      if (liveUnlockOwner.current === unlockOwner) {
        changesInFlight.current.delete("plaid:refresh");
        setPlaidBusy(false);
      }
    }
  }

  const plaidDetail: Extract<ConnectorDetailPresentation, { kind: "plaid" }> = {
    kind: "plaid", status: financial.error ? "Could not check bank connections." : financial.loading ? "Checking bank connections" : plaidConnections.length ? `${plaidConnections.length} connected ${plaidConnections.length === 1 ? "bank" : "banks"}` : "No banks connected",
    message:
      plaidBusy && changesInFlight.current.has("plaid:refresh")
        ? "Refreshing live bank data"
        : plaidBusy && !changesInFlight.current.has("plaid:connect")
          ? "Disconnecting bank"
          : plaidMessage,
    banks: Object.entries(vaultConnections(financial.data?.data)).map(([itemId, connection]) => ({
      key: itemId, name: connection.institution_name || "Bank connection",
      status: [
        connection.status === "needs_relink" ? "Reconnect needed" : "Connected",
        plaidProjection.byItemId[itemId]?.summaryLabel ?? null,
      ]
        .filter(Boolean)
        .join(" · "),
      disconnect: detailAction("Disconnect", plaidBusy, () => setConfirm(`plaid:${itemId}`), true),
    })),
    ...(!financial.loading && !financial.error
      ? {
          connect: detailAction(
            plaidConnections.length > 0 ? "Add bank" : "Connect Plaid",
            plaidBusy,
            () => { void connectPlaidFromChat(); },
          ),
        }
      : {}),
  };
  const curatedDetail: Extract<ConnectorDetailPresentation, { kind: "curated" }> | null = selectedCatalog ? {
    kind: "curated", name: selectedCatalog.displayName, description: selectedCatalog.description,
    ...(selectedCatalog.accountLabel ? { account: selectedCatalog.accountLabel } : {}),
    status: selectedCatalog.curatedOAuth === true && !canStartSelectedCurated && !["not_connected", "revoked"].includes(selectedCatalog.status) ? CURATED_UNAVAILABLE_STATUS :
      selectedCatalog.curatedOAuth === true && selectedCatalog.status === "verifying" ? CURATED_RECONNECT_STATUS : labels[selectedCatalog.status] ?? "Status unavailable",
    message: selectedCatalog.curatedOAuth === true ? curatedBusy ? "Working" : curatedMessage : "",
    ...(selectedCatalog.curatedOAuth === true && canStartSelectedCurated && ["not_connected", "revoked", "needs_reauth", "verifying"].includes(selectedCatalog.status) ? {
      connect: detailAction(["needs_reauth", "verifying"].includes(selectedCatalog.status) ? "Reconnect" : "Connect", curatedBusy || loading, () => { void connectCurated(selectedCatalog.connectorId, selectedCatalog.displayName); }),
    } : {}),
    ...(selectedCatalog.curatedOAuth === true && !["not_connected", "revoked"].includes(selectedCatalog.status) ? { disconnect: detailAction("Disconnect", curatedBusy, () => setConfirm(`curated:${selectedCatalog.connectorId}`), true) } : {}),
    ...(selectedCatalog.curatedOAuth === true && curatedPopupPending && curatedPopupFor === selectedCatalog.connectorId ? { cancelSignIn: detailAction("Cancel sign-in", false, () => curatedPopupCancel.current?.abort()) } : {}),
  } : null;
  const detail: ConnectorDetailPresentation | null = activeConnector === "gmail" ? mailDetail : activeConnector === "calendar" ? calendarDetail :
    activeConnector === "plaid" ? plaidDetail : activeConnector === "google_drive" ? driveDetail : inProfile && (activeConnector === "instagram" || activeConnector === "linkedin") ? {
      kind: "social", network: activeConnector, link: socialProfileLinks[activeConnector], current: socialCurrent,
      inputRevision: () => socialInput[activeConnector].revision, changeLink: (link, expected) => changeSocialLink(activeConnector, link, expected),
    } : activeConnector && !["instagram", "linkedin"].includes(activeConnector) ? curatedDetail : null;
  const listSections = [
    ["Connected", connectedEntries],
    ["Available", availableEntries],
  ] as const;
  const initialCatalogLoading = !overview && loading && !catalogLoadFailed;
  const catalogState = initialCatalogLoading ? (
    <ConnectorsCatalogSkeleton
      statusText="Loading connector catalog"
      inProfile={inProfile}
    />
  ) : catalogLoadFailed ? (
    <div className="flex items-center justify-between gap-3 rounded-xl bg-foreground/10 px-3 py-2">
      <p role="status" aria-live="polite" className="text-sm text-muted-foreground">
        Connector catalog unavailable. Try again.
      </p>
      <Button
        size="compact"
        variant="ghost"
        className={touch}
        onClick={() => void refresh(controller.current?.signal)}
        disabled={loading}
      >
        Retry connector catalog
      </Button>
    </div>
  ) : null;
  const googleClearanceNote = showGoogleClearanceNote ? (
    <p role="note" data-testid="connector-google-clearance-note" className="text-xs leading-5 text-muted-foreground">{GOOGLE_APPS_CLEARANCE_NOTE}</p>
  ) : null;
  const showCatalogGoogleNote = showGoogleClearanceNote && (!query || matchingEntries.some((entry) => ["google_drive", "gmail", "calendar"].includes(entry.id)));
  const googleClearanceBanner = showCatalogGoogleNote ? googleClearanceNote : null;
  const webBody = (
    <div
      ref={panelRootRef}
      className={
        inProfile
          ? "flex min-w-0 flex-col text-foreground"
          : "flex h-full min-h-0 flex-col bg-background text-foreground"
      }
      data-connections-panel
      data-connection-compact={activeConnector === "google_drive" && statusChecked && !loading && drive?.status === "connected" && !pending ? "" : undefined}
      data-surface={surface}
    >
      {inProfile ? null : <header className="flex shrink-0 items-center gap-2 px-4 pb-3 pt-4">
        {activeConnector ? (
          <ShellActionSurface
            ref={detailBackRef}
            className="size-11 text-foreground"
            onClick={() => {
              if (groupsActive && driveGroups.selected) { driveGroups.close(); return; }
              setConfirm(null);
              setActiveConnector(null);
            }}
            aria-label={groupsActive && driveGroups.selected ? "Back to data packets" : "Back to connectors"}
          >
            <ArrowLeftIcon className="size-[22px]" aria-hidden="true" />
          </ShellActionSurface>
        ) : null}
        {activeConnector ? <ConnectorGlyph id={activeConnector} /> : null}
        <h2 className="min-w-0 flex-1 break-words text-lg font-semibold">
          {activeConnector
            ? entries.find((entry) => entry.id === activeConnector)?.name || "Connector"
            : "Connectors"}
        </h2>
        {!activeConnector ? (
          <ShellActionSurface
            className="size-11 text-foreground"
            onClick={() => {
              setConfirm(null);
              onClose();
            }}
            aria-label="Close connectors"
          >
            <XIcon className="size-[22px]" aria-hidden="true" />
          </ShellActionSurface>
        ) : null}
      </header>}
      <div
        className={
          inProfile
            ? "min-w-0 space-y-5"
            : "min-h-0 flex-1 space-y-5 overflow-x-hidden overflow-y-auto overscroll-contain px-4 pb-[max(1.5rem,env(safe-area-inset-bottom))]"
        }
      >
        {!vaultOwnerToken ? (
          <p role="status" className="text-sm text-muted-foreground">
            Unlock your vault to manage connectors.
          </p>
        ) : !activeConnector && inProfile ? (
          <>
            {catalogState}
            {initialCatalogLoading ? null : (
              <>
                {googleClearanceBanner}
                {listSections.map(([heading, items]) =>
                  items.length === 0 ? null : (
                    <SettingsGroup key={heading} title={heading} testId={`profile-connectors-${heading.toLowerCase()}`}>
                      {items.map((entry) => (
                        <ProfileConnectorRow
                          key={entry.id}
                          entry={entry}
                          showAccessDetails={showAccessDetails}
                        />
                      ))}
                    </SettingsGroup>
                  ),
                )}
              </>
            )}
            <div hidden={initialCatalogLoading}>
              {customPresentation ? customPresentation.body : open && applicationOwnerId && vaultKey && vaultOwnerToken ? <CustomConnectorsSettings
                key={applicationOwnerId}
                access={{ userId: applicationOwnerId, vaultKey, vaultOwnerToken }}
                isAccessCurrent={customAccessIsCurrent}
                onPrepareRecovery={onPrepareRecovery}
              /> : null}
            </div>
          </>
        ) : !activeConnector ? (
          <>
            <label className="flex min-h-11 items-center gap-2 rounded-full bg-foreground/10 px-4 text-muted-foreground focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring">
              <SearchIcon className="size-4 shrink-0" aria-hidden="true" />
              <input
                ref={searchRef}
                type="search"
                maxLength={256}
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                aria-label="Search connectors"
                placeholder="Search connectors"
                className="min-h-11 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
              />
            </label>
            {catalogState}
            {initialCatalogLoading ? null : (
              <>
                {googleClearanceBanner}
                {listSections.map(([heading, items]) =>
                  query && items.length === 0 ? null : (
                    <section key={heading} aria-label={heading} className="space-y-2">
                      <h3 className="text-sm font-semibold text-muted-foreground">{heading}</h3>
                      <ul className="overflow-hidden rounded-2xl bg-foreground/10">
                        {items.length ? items.map((entry) => <ConnectorRow key={entry.id} entry={entry} leading={<ConnectorGlyph id={entry.id} />} status={connectorRowStatus(entry)} actionLabel={<ConnectorActionLabel entry={entry} />} accessPurpose={showAccessDetails ? connectorAccessPurpose(entry.id) : undefined} />) : (
                          <li className="px-4 py-4 text-sm text-muted-foreground">
                            {heading === "Connected" ? "No connected connectors" : "No available connectors"}
                          </li>
                        )}
                      </ul>
                    </section>
                  ),
                )}
                {query && matchingEntries.length === 0 ? (
                  <p role="status" className="py-4 text-center text-sm text-muted-foreground">No connectors found</p>
                ) : null}
              </>
            )}
            <div hidden={initialCatalogLoading || Boolean(query)}>
              {!query && customPresentation ? customPresentation.body : !query && open && applicationOwnerId && vaultKey && vaultOwnerToken ? <CustomConnectorsSettings
                key={applicationOwnerId}
                access={{ userId: applicationOwnerId, vaultKey, vaultOwnerToken }}
                isAccessCurrent={customAccessIsCurrent}
                onPrepareRecovery={onPrepareRecovery}
              /> : null}
            </div>
          </>
        ) : (
          <div
            key={activeConnector}
            ref={detailRegionRef}
            tabIndex={-1}
            data-connector-detail={activeConnector}
            className="min-w-0 space-y-5 focus:outline-none motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-150"
          >
            {inProfile && (activeConnector === "instagram" || activeConnector === "linkedin") && (
              <SettingsGroup>
                <div data-social-profile-form className="min-w-0 space-y-4 p-4">
                  <p id={`social-profile-note-${activeConnector}`} className="text-sm text-muted-foreground">
                    Your profile should be a public figure profile.
                  </p>
                  <div className="min-w-0 space-y-2">
                    <label htmlFor={`social-profile-link-${activeConnector}`} className="text-sm font-semibold">
                      Profile link
                    </label>
                    <Input
                      id={`social-profile-link-${activeConnector}`}
                      type="url"
                      inputMode="url"
                      autoCapitalize="none"
                      spellCheck={false}
                      autoComplete="off"
                      className="min-h-11 w-full min-w-0"
                      placeholder={activeConnector === "instagram" ? "https://www.instagram.com/username/" : "https://www.linkedin.com/in/username/"}
                      aria-describedby={`social-profile-note-${activeConnector}`}
                      value={socialProfileLinks[activeConnector]}
                      onChange={(event) => changeSocialLink(activeConnector, event.target.value)}
                    />
                  </div>
                </div>
              </SettingsGroup>
            )}
            {activeConnector === "gmail" && (
              <section
                aria-labelledby="connection-mail-title"
                className="space-y-3.5 rounded-2xl border border-border bg-card/40 p-4"
              >
                <div className="flex items-center gap-2.5">
                  <ConnectorVectorGlyph id="gmail" variant="profile" />
                  <div className="min-w-0">
                    <h3 id="connection-mail-title" className="font-semibold text-foreground">
                      Gmail
                    </h3>
                    <p className="text-xs text-muted-foreground">
                      Inbox, receipts &amp; approved drafts
                    </p>
                  </div>
                </div>
                {(gmail.status?.connected && !gmail.status?.needs_reauth) || additionalMailAccounts.length > 0 ? (
                  <div className="space-y-2">
                    {gmail.status?.connected && !gmail.status?.needs_reauth ? (
                      <div className="flex min-w-0 items-center justify-between gap-3 rounded-xl border border-border bg-background/60 p-3">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <p
                            role="status"
                            className="min-w-0 break-all text-sm font-medium text-foreground"
                          >
                            {connectorAccountDetail(gmail.status.google_email, "connected")}
                          </p>
                          <span className="rounded-full bg-foreground/10 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                            Primary
                          </span>
                        </div>
                        <Button
                          className={touch}
                          size="compact"
                          variant="outline"
                          disabled={mailBusy}
                          onClick={() => setConfirm("mail")}
                        >
                          Disconnect Gmail
                        </Button>
                      </div>
                    ) : null}
                    {additionalMailAccounts.map((acct) => (
                      <div
                        key={acct.account_id}
                        className="flex min-w-0 items-center justify-between gap-3 rounded-xl border border-border bg-background/60 p-3"
                      >
                        <p
                          role="status"
                          className="min-w-0 break-all text-sm font-medium text-foreground"
                        >
                          {connectorAccountDetail(
                            acct.google_email,
                            acct.status === "needs_reauth" ? "needs_reauth" : "connected",
                          )}
                        </p>
                        {acct.status === "needs_reauth" ? (
                          <Button
                            size="compact"
                            variant="outline"
                            className={touch}
                            disabled={calendarBusy || mailBusy}
                            onClick={() =>
                              connectCalendar("manage", {
                                accountId: acct.account_id,
                                additional: true,
                                includeMailAccess: true,
                              })
                            }
                          >
                            Reconnect
                          </Button>
                        ) : (
                          <Button
                            size="compact"
                            variant="outline"
                            className={touch}
                            aria-label={`Disconnect ${acct.google_email || "additional Mail account"}`}
                            disabled={calendarBusy || mailBusy}
                            onClick={() => setConfirm(`calendar:${acct.account_id}`)}
                          >
                            Disconnect
                          </Button>
                        )}
                      </div>
                    ))}
                  </div>
                ) : gmail.status?.needs_reauth ? (
                  <p role="status" className="text-sm font-medium text-amber-600 dark:text-amber-400">
                    {mailAccountDetail || "Reconnect needed"}
                  </p>
                ) : signedInEmail ? (
                  <p className="break-words text-sm text-muted-foreground">
                    Signed in as <span className="font-medium text-foreground">{signedInEmail}</span>
                  </p>
                ) : gmail.loadingStatus || gmail.statusError ? (
                  <p role="status" className="text-sm text-muted-foreground">
                    {mailDetail.status}
                  </p>
                ) : null}
                {googleClearanceNote}
                <div className="flex flex-wrap items-center gap-2">
                  {(!gmail.status?.connected || gmail.status?.needs_reauth) && (
                    <>
                      <Button
                        className={`${touch} rounded-full px-5 font-semibold`}
                        disabled={mailBusy}
                        onClick={() => connectMail()}
                      >
                        {gmail.status?.needs_reauth ? "Reconnect Gmail" : "Connect Gmail"}
                      </Button>
                      <Button
                        className={`${touch} rounded-full`}
                        variant="outline"
                        disabled={mailBusy}
                        onClick={() => connectMail("full", { forceSelectAccount: true })}
                      >
                        Use another account
                      </Button>
                    </>
                  )}
                  {(gmail.status?.connected && !gmail.status?.needs_reauth) &&
                    connectedCalendarAccounts.length < (calendar.status?.account_limit ?? 5) && (
                      <Button
                        size="compact"
                        className={`${touch} rounded-full`}
                        variant="outline"
                        disabled={mailBusy || calendarBusy}
                        onClick={() =>
                          connectCalendar("manage", {
                            additional: true,
                            forceSelectAccount: true,
                            includeMailAccess: true,
                          })
                        }
                      >
                        Add another account
                      </Button>
                    )}
                  {gmail.status?.connected && !gmail.status?.needs_reauth && (
                    <Button
                      size="compact"
                      className={`${touch} rounded-full`}
                      variant="outline"
                      disabled={mailBusy}
                      onClick={() => connectMail("full", { forceSelectAccount: true })}
                    >
                      Switch account
                    </Button>
                  )}
                  {mailDetail.enableAll && (
                    <Button
                      size="compact"
                      className={`${touch} rounded-full`}
                      disabled={mailDetail.enableAll.disabled}
                      aria-label="Enable all Gmail permissions"
                      onClick={mailDetail.enableAll.run}
                    >
                      Enable all permissions
                    </Button>
                  )}
                  {gmail.status?.needs_reauth && (
                    <Button
                      size="compact"
                      className={`${touch} rounded-full`}
                      variant="outline"
                      disabled={mailBusy}
                      onClick={() => setConfirm("mail")}
                    >
                      Disconnect Gmail
                    </Button>
                  )}
                  {gmail.statusError && (
                    <Button
                      size="compact"
                      className={`${touch} rounded-full`}
                      variant="outline"
                      disabled={mailBusy}
                      onClick={() =>
                        void gmail.refreshStatus({
                          force: true,
                          reconcile: false,
                        })
                      }
                    >
                      Retry Gmail
                    </Button>
                  )}
                </div>
                {gmail.status?.connected && (
                  <div className="divide-y rounded-xl border border-border bg-background/60 px-3 text-sm" aria-label="Gmail permissions">
                    <div className="flex min-h-11 items-center justify-between gap-3"><span>Read mail</span><span className="text-muted-foreground">Allowed</span></div>
                    <div className="flex min-h-11 flex-wrap items-center justify-between gap-2 py-1">
                      <span>Send mail</span>
                      {gmail.status.send_permission_granted ? <span className="text-muted-foreground">Allowed · review required</span>
                        : <Button size="compact" variant="outline" aria-label="Enable Gmail sending" disabled={mailBusy || gmail.loadingStatus}
                          onClick={() => connectMail("send")}>Enable</Button>}
                    </div>
                    <div className="flex min-h-11 flex-wrap items-center justify-between gap-2 py-1">
                      <span>Drafts</span>
                      {gmail.status.compose_permission_granted ? <span className="text-muted-foreground">Allowed · review required</span>
                        : <Button size="compact" variant="outline" aria-label="Enable Gmail drafts" disabled={mailBusy || gmail.loadingStatus}
                          onClick={() => connectMail("compose")}>Enable</Button>}
                    </div>
                    <div className="flex min-h-11 flex-wrap items-center justify-between gap-2 py-1">
                      <span>Organize mail</span>
                      {gmail.status.modify_permission_granted ? <span className="text-muted-foreground">Allowed · review required</span>
                        : isNativeMailSurface ? <span className="text-muted-foreground">Web only</span>
                          : <Button size="compact" variant="outline" aria-label="Enable Gmail organize" disabled={mailBusy || gmail.loadingStatus}
                            onClick={() => connectMail("modify")}>Enable</Button>}
                    </div>
                  </div>
                )}
                {mailPopupPending && <Button size="compact" variant="outline" onClick={() => mailPopupCancel.current?.abort()}>Cancel sign-in</Button>}
                {mailDetail.message ? (
                  <p
                    role="status"
                    aria-live="polite"
                    className="text-sm text-muted-foreground"
                  >
                    {mailDetail.message}
                  </p>
                ) : null}
              </section>
            )}
            {activeConnector === "google_drive" && <section
              aria-labelledby="connection-drive-title"
              className="space-y-3"
            >
              <h3 id="connection-drive-title" className="sr-only">
                Google Drive
              </h3>
              {statusChecked && !loading && drive?.status === "connected" ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-foreground/5 px-4 py-3 text-sm">
                  <span className="min-w-0 break-all text-muted-foreground">{driveAccountDetail || "Google Drive"}</span>
                  <span role="status" className="font-medium">Connected</span>
                </div>
              ) : (
                <>
                  <p className="break-all text-sm text-muted-foreground">
                    {driveAccountDetail || "Search and read files"}
                  </p>
                  <p role="status" className="text-sm">
                    {loading
                      ? "Checking Google Drive"
                      : !statusChecked
                        ? "Connection status unavailable"
                        : drive
                          ? drive.status === "verifying" && drive.profile === "live"
                            ? "Authorized · connection check needed"
                            : (labels[drive.status] ?? "Status unavailable")
                          : "Not connected"}
                  </p>
                </>
              )}
              {overview?.features.google_drive_live === true &&
                (drive?.status !== "connected" || drive?.profile !== "live") && (
                <p className="text-sm text-muted-foreground">
                  {overview?.driveAgentPackagesEnabled === true
                    ? "Agent One prepares packets from your Drive automatically."
                    : "Full Drive access lets One find and share matching files for approved document requests. You can turn background access off anytime."}
                </p>
              )}
              {googleClearanceNote}
              <div className="flex flex-wrap gap-2">
                {canConnectDrive && (!hasDriveGrant ||
                  drive?.status === "needs_reauth" ||
                  drive?.status === "error") && (
                  <Button
                    size="compact"
                    className={touch}
                    disabled={driveBusy || loading}
                    onClick={() => startDrive(driveConnectionProfile)}
                  >
                    Connect Google Drive
                  </Button>
                )}
                {canConnectDrive &&
                  drive?.status === "connected" && drive?.profile !== "live" && (
                    <Button
                      className={touch}
                      disabled={driveBusy || loading}
                      onClick={() => startDrive("live")}
                    >
                      Enable full Drive access
                    </Button>
                  )}
                {hasDriveGrant && drive?.status !== "connected" && (
                  <Button
                    className={touch}
                    variant="outline"
                    disabled={driveBusy}
                    onClick={() => setConfirm("drive")}
                  >
                    Disconnect Google Drive
                  </Button>
                )}
                {(!statusChecked || (!canConnectDrive && drive?.status !== "connected") || drive?.status === "error" ||
                  (drive?.status === "verifying" && drive.profile === "live")) && <Button
                  size="compact"
                  className={touch}
                  variant="ghost"
                  disabled={driveBusy || loading}
                  onClick={retryDrive}
                >
                  Retry Google Drive
                </Button>}
              </div>
              {drivePopupPending && <Button size="compact" variant="outline" onClick={() => drivePopupCancel.current?.abort()}>Cancel sign-in</Button>}
              {canConnectDrive && driveConnectionProfile === "selected" && !hasDriveGrant && (
                <p className="text-sm text-muted-foreground">
                  You can choose files after connecting. One cannot search your entire Drive with this access.
                </p>
              )}
              {drive?.profile === "live" && drive.status === "connected" && (
                <SettingsGroup density="compact">
                  <SettingsRow title="Background Drive access" description={driveBackgroundDescription}
                    trailing={liveBackground !== null ? <Switch id={driveBackgroundId} size="ios" aria-label="Background Drive access" checked={liveBackground}
                      disabled={driveBusy}
                      onCheckedChange={changeDriveBackground}
                    /> : null} />
                  {liveBackground === null && liveBackgroundError && <Button size="compact" variant="ghost" onClick={() => retryLiveBackground((attempt) => attempt + 1)}>Retry setting</Button>}
                </SettingsGroup>
              )}
              {overview?.driveAgentPackagesEnabled === true && overview.features.drive_document_indexing === true &&
                drive?.profile === "live" && drive.status === "connected" &&
                <DriveCollectionView model={driveCollection} packets={null} />}
              <PacketPublicationsView model={drivePublications} />
              {packetCatalogActive && <DrivePacketCatalogView model={drivePackets} ownerModel={ownerPacket} />}
              {drive?.profile === "live" && drive.status === "connected" && (
                <details className="group rounded-2xl bg-foreground/5 text-sm">
                  <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 font-normal [&::-webkit-details-marker]:hidden">
                    Sharing and approval
                    <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" aria-hidden="true" />
                  </summary>
                  <p className="px-4 pb-4 text-muted-foreground">
                    Sharing a file requires your approval. One inspects matching Drive files on demand and delivers a sealed snapshot inside Hussh without changing your Google Drive sharing permissions.
                  </p>
                </details>
              )}
              {vaultOwnerToken ? <TrustedDocumentRulesView model={documentTrust} /> : null}
              {groupsActive ? <DriveDataPacketsView model={driveGroups} /> : null}
              {hasDriveGrant && drive?.status === "connected" && (
                <Button className={`${touch} self-start px-0 text-destructive`} variant="ghost" disabled={driveBusy}
                  onClick={() => setConfirm("drive")}>Disconnect Google Drive</Button>
              )}
              {statusChecked && !canConnectDrive && !hasDriveGrant && (
                <p className="text-sm text-muted-foreground">
                  {DRIVE_SIGN_IN_OFF}
                </p>
              )}
              <p
                role="status"
                aria-live="polite"
                className="text-sm text-muted-foreground"
              >
                {drivePopupPending
                  ? "Preparing secure Google sign-in"
                  : driveBusy
                    ? "Updating Google Drive"
                    : driveMessage}
              </p>
              {pending && (
                <section
                  ref={pendingRef}
                  className="space-y-3 rounded-lg border border-border p-3"
                  aria-label="Confirm selected files"
                >
                  <p className="text-sm">
                    Add these files to your One file list? Google access
                    is not the same as sharing with another person.
                  </p>
                  <ul className="space-y-2 text-sm">
                    {pending.files.map((file) => (
                      <li key={file.id} className="break-all">
                        {file.name}
                      </li>
                    ))}
                  </ul>
                  {overview?.features.drive_document_indexing && (
                    <label className="flex min-h-11 items-start gap-3 text-sm">
                      <input
                        type="checkbox"
                        className="mt-1 size-5 shrink-0"
                        checked={allowBackground}
                        disabled={driveBusy}
                        onChange={(event) =>
                          setAllowBackground(event.target.checked)
                        }
                      />
                      <span>Agent One prepares these files while you’re away.</span>
                    </label>
                  )}
                  <div className="flex flex-wrap gap-2">
                    <Button
                      className={touch}
                      disabled={driveBusy}
                      onClick={confirmDriveSelection}
                    >
                      Add selected files
                    </Button>
                    <Button
                      className={touch}
                      variant="outline"
                      disabled={driveBusy}
                      onClick={cancelDriveSelection}
                    >
                      Cancel selection
                    </Button>
                  </div>
                </section>
              )}
              {(documents.length > 0 || canPick) && (
                <details>
                <summary className="cursor-pointer py-3 text-sm">Previously added files</summary>
                <div className="flex flex-wrap gap-2">
                {canPick && (
                  <Button
                    ref={chooseRef}
                    className={touch}
                    disabled={driveBusy || Boolean(pending)}
                    onClick={chooseFiles}
                  >
                    Choose files
                  </Button>
                )}
                {documents.length > 0 && (
                  <Button className={touch} variant="ghost" disabled={driveBusy}
                    onClick={refreshDriveFiles}>Refresh files</Button>
                )}
                </div>
                {documents.length > 0 && <ul className="space-y-3" aria-label="Selected Drive files">
                  {documents.map((item) => (
                    <li
                      key={item.documentId}
                      className="space-y-1 border-t border-border pt-3"
                    >
                      <p className="break-all text-sm">{item.name}</p>
                      <p className="text-xs text-muted-foreground">
                        {!item.backgroundProcessing && item.status === "queued"
                          ? "Background processing is off"
                          : (labels[item.status] ?? "Status unavailable")}
                      </p>
                      {(overview?.features.drive_document_indexing ||
                        item.backgroundProcessing) && (
                        <label className="flex min-h-11 items-start gap-3 text-sm">
                          <input
                            type="checkbox"
                            className="mt-1 size-5 shrink-0"
                            checked={item.backgroundProcessing === true}
                            aria-label={`Background processing for ${item.name}`}
                            disabled={driveBusy}
                            onChange={(event) => changeFileBackground(item, event.target.checked)}
                          />
                          <span>Agent One prepares this file while you’re away.</span>
                        </label>
                      )}
                      {item.backgroundProcessing &&
                        overview?.features.drive_document_indexing && (
                          <Button
                            variant="ghost"
                            className={touch}
                            aria-label={`Sync ${item.name} now`}
                            disabled={driveBusy}
                            onClick={() => syncDriveFile(item)}
                          >
                            Sync now
                          </Button>
                        )}
                      <Button
                        variant="ghost"
                        className={touch}
                        disabled={driveBusy}
                        aria-label={`Remove ${item.name}`}
                        onClick={() => setConfirm(item.documentId)}
                      >
                        Remove
                      </Button>
                    </li>
                  ))}
                </ul>}
                </details>
              )}
            </section>}
            {activeConnector === "calendar" && (
              <section
                aria-label="Calendar details"
                className="space-y-3.5 rounded-2xl border border-border bg-card/40 p-4"
              >
                <div className="flex items-center gap-2.5">
                  <ConnectorVectorGlyph id="calendar" variant="profile" />
                  <div className="min-w-0">
                    <h3 className="font-semibold text-foreground">
                      Google Calendar
                    </h3>
                    <p className="text-xs text-muted-foreground">
                      {calendarDetail.description}
                    </p>
                  </div>
                </div>

                <div className="space-y-3">
                  {connectedCalendarAccounts.length > 0 ? (
                    <div className="space-y-2">
                      {connectedCalendarAccounts.map((acct) => (
                        <div
                          key={acct.account_id}
                          className="flex min-w-0 items-center justify-between gap-3 rounded-xl border border-border bg-background/60 p-3"
                        >
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <p
                              role="status"
                              className="min-w-0 break-all text-sm font-medium text-foreground"
                            >
                              {connectorAccountDetail(
                                acct.google_email,
                                acct.status === "needs_reauth" ? "needs_reauth" : "connected",
                              )}
                            </p>
                            {acct.account_id === "default" ? (
                              <span className="rounded-full bg-foreground/10 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                                Primary
                              </span>
                            ) : null}
                          </div>
                          {acct.status === "needs_reauth" ? (
                            <Button
                              size="compact"
                              variant="outline"
                              className={touch}
                              disabled={calendarBusy}
                              onClick={() =>
                                connectCalendar("manage", {
                                  accountId: acct.account_id,
                                  additional: acct.account_id !== "default",
                                })
                              }
                            >
                              Reconnect Google Calendar
                            </Button>
                          ) : acct.account_id === "default" ? (
                            <Button
                              className={touch}
                              size="compact"
                              variant="outline"
                              disabled={calendarBusy}
                              onClick={() => setConfirm("calendar")}
                            >
                              Disconnect Google Calendar
                            </Button>
                          ) : (
                            <Button
                              className={touch}
                              size="compact"
                              variant="outline"
                              aria-label={`Disconnect ${acct.google_email || "additional Calendar account"}`}
                              disabled={calendarBusy}
                              onClick={() => setConfirm(`calendar:${acct.account_id}`)}
                            >
                              Disconnect
                            </Button>
                          )}
                        </div>
                      ))}
                    </div>
                  ) : !calendar.loaded || calendar.error ? (
                    <p role="status" className="text-sm text-muted-foreground">
                      {calendarDetail.status}
                    </p>
                  ) : signedInEmail ? (
                    <p className="break-words text-sm text-muted-foreground">
                      Signed in as <span className="font-medium text-foreground">{signedInEmail}</span>
                    </p>
                  ) : null}

                  <div className="flex flex-wrap items-center gap-2">
                    {!calendarConnected ? (
                      <>
                        <Button
                          className={`${touch} rounded-full px-5 font-semibold`}
                          disabled={calendarBusy}
                          onClick={() => connectCalendar()}
                        >
                          {calendarConnectLabel}
                        </Button>
                        <Button
                          className={`${touch} rounded-full`}
                          variant="outline"
                          disabled={calendarBusy}
                          onClick={() => connectCalendar("manage", { forceSelectAccount: true })}
                        >
                          Use another account
                        </Button>
                      </>
                    ) : connectedCalendarAccounts.length <
                      (calendar.status?.account_limit ?? 5) ? (
                      <Button
                        size="compact"
                        className={`${touch} rounded-full`}
                        variant="outline"
                        disabled={calendarBusy}
                        onClick={() =>
                          connectCalendar("manage", {
                            additional: true,
                            forceSelectAccount: true,
                            includeMailAccess: true,
                          })
                        }
                      >
                        Add another account
                      </Button>
                    ) : null}
                  </div>

                  {calendarDetail.permissions.length > 0 && (
                    <div className="space-y-3">
                      <CalendarPermissionList permissions={calendarDetail.permissions} />
                      {calendarDetail.enableChanges && (
                        <Button size="compact" variant="outline" disabled={calendarDetail.enableChanges.disabled}
                          data-voice-control-id="enable_calendar_changes"
                          onClick={calendarDetail.enableChanges.run}>
                          {calendarDetail.enableChanges.label}
                        </Button>
                      )}
                    </div>
                  )}
                  {googleClearanceNote}
                  {calendarPopupPending && (
                    <Button
                      size="compact"
                      variant="outline"
                      onClick={() => calendarPopupCancel.current?.abort()}
                    >
                      Cancel sign-in
                    </Button>
                  )}
                  {calendar.error ? (
                    <Button
                      size="compact"
                      variant="ghost"
                      onClick={() => calendar.refresh()}
                    >
                      Retry
                    </Button>
                  ) : null}
                  {calendarBusy || calendarMessage ? (
                    <p
                      role="status"
                      aria-live="polite"
                      className="text-sm text-muted-foreground"
                    >
                      {calendarDetail.message}
                    </p>
                  ) : null}
                </div>
              </section>
            )}
            {activeConnector === "plaid" && (
              <section className="space-y-3 rounded-2xl border border-border bg-card/40 p-4" aria-label="Plaid connection details">
                <div className="flex items-center gap-2.5">
                  <ConnectorVectorGlyph id="plaid" variant="profile" />
                  <h3 className="font-semibold text-foreground">Plaid</h3>
                </div>
                <p className="text-sm text-muted-foreground">
                  {plaidDetail.status}
                </p>
                {Object.entries(vaultConnections(financial.data?.data)).map(([itemId, connection]) => (
                  <div key={itemId} className="flex min-w-0 items-center justify-between gap-3 rounded-xl border border-border bg-background/60 p-3">
                    <div className="min-w-0">
                      <p className="break-words text-sm font-normal">{connection.institution_name || "Bank connection"}</p>
                      <p className="text-xs text-muted-foreground">
                        {[
                          connection.status === "needs_relink" ? "Reconnect needed" : "Connected",
                          plaidProjection.byItemId[itemId]?.summaryLabel ?? null,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </p>
                    </div>
                    <Button className={touch} size="compact" variant="outline" disabled={plaidBusy} onClick={() => setConfirm(`plaid:${itemId}`)}>
                      Disconnect
                    </Button>
                  </div>
                ))}
                {plaidConnections.length > 0 && plaidProjection.hasData ? (
                  <div
                    data-testid="plaid-live-projection-summary"
                    className="space-y-1 rounded-xl border border-border bg-background/60 p-3 text-xs text-muted-foreground"
                  >
                    <p className="font-medium text-foreground">Account summary</p>
                    {plaidProjection.totalsLine ? <p>{plaidProjection.totalsLine}</p> : null}
                    {plaidProjection.projectedScopesLine ? <p>{plaidProjection.projectedScopesLine}</p> : null}
                    <p>Active ongoing shares update automatically on sync.</p>
                  </div>
                ) : null}
                <p role="status" aria-live="polite" className="text-sm text-muted-foreground">{plaidDetail.message}</p>
                <div className="flex flex-wrap gap-2">
                  {plaidConnections.length > 0 && !financial.loading && !financial.error && (
                    <Button className={touch} size="compact" variant="outline" disabled={plaidBusy} onClick={() => { void refreshPlaidLive(); }}>
                      Refresh live
                    </Button>
                  )}
                  {!financial.loading && !financial.error && (
                    <Button className={touch} size="compact" variant="outline" disabled={plaidBusy} onClick={() => { void connectPlaidFromChat(); }}>
                      {plaidConnections.length > 0 ? "Add bank" : "Connect Plaid"}
                    </Button>
                  )}
                </div>
              </section>
            )}
            {selectedCatalog && !["google_drive", "gmail", "calendar", "plaid", ...(inProfile ? ["instagram", "linkedin"] : [])].includes(activeConnector ?? "") && (
              <CatalogConnectorDetails connector={selectedCatalog}
                canStartCurated={canStartSelectedCurated} loading={loading}
                busy={curatedBusy} message={curatedMessage}
                popupPending={curatedPopupPending && curatedPopupFor === selectedCatalog.connectorId}
                onCancelSignIn={() => curatedPopupCancel.current?.abort()}
                onConnect={() => void connectCurated(selectedCatalog.connectorId, selectedCatalog.displayName)}
                onDisconnect={() => setConfirm(`curated:${selectedCatalog.connectorId}`)}
                statusLabel={labels[selectedCatalog.status] ?? "Status unavailable"}
                access={applicationOwnerId && vaultKey && vaultOwnerToken ? { userId: applicationOwnerId, vaultKey, vaultOwnerToken } : null}
                onPrepareRecovery={onPrepareRecovery}
              />
            )}
          </div>
        )}
      </div>
      <ConnectorConfirm
        target={confirm}
        busy={confirmBusy}
        onConfirm={confirmAction}
        onCancel={() => setConfirm(null)}
      />
    </div>
  );
  if (!render) return webBody;
  return render({
    selectedConnector: activeConnector ? { id: activeConnector, name: entries.find(entry => entry.id === activeConnector)?.name ?? "Connector" } : null,
    detail,
    custom: customPresentation?.model ?? null,
    catalog: {
      query: search, search: value => { if (currentPresentation() && value.length <= 256) setSearch(value); }, show: guardPresentation(() => setActiveConnector(null)),
      status: !vaultOwnerToken ? "locked" : catalogLoadFailed ? "unavailable" : !overview && !statusChecked ? "loading" : "ready",
      ...(showCatalogGoogleNote ? { notice: GOOGLE_APPS_CLEARANCE_NOTE } : {}),
      groups: listSections.map(([title, items]) => ({ title, entries: items.map(entry => ({ ...entry,
        ...(entry.onOpen ? { onOpen: guardPresentation(entry.onOpen) } : {}),
        ...(entry.action ? { action: { ...entry.action, onClick: guardPresentation(() => { if (!entry.action?.disabled) entry.action?.onClick(); }) } } : {}),
      })) })),
      retry: () => currentPresentation() ? refresh(controller.current?.signal) : Promise.resolve(false),
    },
    confirmation: confirm ? { ...connectorConfirmCopy(confirm), busy: confirmBusy,
      confirm: guardPresentation(() => { if (!confirmBusy) confirmAction(); }), cancel: guardPresentation(() => { if (!confirmBusy) setConfirm(null); }) } : null,
    webBody,
  });
}
