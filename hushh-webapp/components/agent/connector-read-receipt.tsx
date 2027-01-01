"use client";

import { googleAccountAccessLabel } from "@/lib/agent/connector-access-copy";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@hushh/morphy/ui/button";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { useAuth } from "@/hooks/use-auth";
import { useGmailConnectorStatus } from "@/lib/profile/gmail-connector-store";
import { calendarConnection } from "@/lib/calendar/calendar-account-status";
import { useCalendarConnectionStatus } from "@/lib/calendar/use-calendar-connection-status";
import { ApiService } from "@/lib/services/api-service";
import { ExternalConnectorService } from "@/lib/services/external-connector-service";
import { VaultContext } from "@/lib/vault/vault-context";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { useGoogleConnectorTransitionReview } from "@/components/connections/google-connector-transition-review";
import type { GoogleConnector } from "@/lib/one/connector-credential-seal";
import type { GoogleConnectorTransitionReview } from "@/lib/one/google-native-connect";
import { usePkmDomainResource } from "@/lib/pkm/pkm-domain-resource";
import { summarizePlaidVaultProjection } from "@/lib/finance/plaid-vault/projection-summary";
import { syncPlaidPostureToPersonalWikiBestEffort } from "@/lib/finance/plaid-vault/wiki-posture-sync";
import {
  connectVaultPlaid,
  refreshVaultConnections,
  vaultConnections,
} from "@/lib/finance/plaid-vault/vault-sync";
import { openProfilePane } from "@/lib/navigation/profile-pane";
import { MailRowActions } from "@/components/agent/mail-answer-rows";
import { useMailRows } from "@/components/agent/mail-rows-context";
import { ConnectorBrandMark, connectorBrandFor, type ConnectorBrand } from "@/components/agent/connector-brand-mark";
import { ConnectedSystemsAgentIcon, ExternalLink, LocationAgentIcon } from "@/components/icons";
import { Switch } from "@/components/ui/switch";
import { LocationBus, type LocationBusState } from "@/lib/one-location/location-bus";
import type { TurnLocationPermissionExperience } from "@/lib/agent/agui-structured-experiences";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import {
  connectorReadNeedsConnection,
  type ConnectorReadExperience,
  type DriveOwnerCompileWindow,
  type WorkspaceConnectorProvider,
  type WorkspaceConnectorSetupExperience,
} from "@/lib/agent/connector-read-receipt";
import {
  getConnectorAdapter,
  type ConnectorContinuationSpec,
} from "@/lib/connections/connector-adapter-registry";
import type { DriveCompilationUiState } from "@/lib/agent/drive-batch-progress";
import { ownerUsesPrivateConnectorCustody } from "@/lib/one/connector-custody";
import {
  PRIVATE_GOOGLE_CONNECTOR_CHANGED,
  privateGoogleStatus,
  type PrivateMailAccount,
} from "@/lib/services/private-google-connections";

const PRIVATE_MAIL_GRANTS_CHANGED_EVENT = "one:private-mail-grants-changed";

const STATUS_TEXT: Record<ConnectorReadExperience["status"], string> = {
  ok: "Mail metadata checked",
  input_required: "Mail needs more detail",
  connect_required: "Connect Gmail to continue",
  reconnect_required: "Reconnect Gmail to continue",
  connection_changed: "Gmail connection changed. Try again.",
  permission_denied: "Mail did not allow this read",
  source_changed: "Your inbox changed. Try again.",
  response_too_large: "Try a narrower inbox search",
  invalid_argument: "Ask for an inbox search or messages needing a reply",
  unavailable: "Mail is temporarily unavailable",
};
const MAIL_TRUNCATION_TEXT: Record<NonNullable<ConnectorReadExperience["truncationReasons"]>[number], string> = {
  more_pages: "More matching messages are available.",
  failed_reads: "Some matching messages could not be read.",
  shortened_body: "Some message text was shortened.",
  incomplete_attachment_inventory: "Some attachment details were unavailable.",
  source_limit: "The source list reached its limit.",
  attachment_unresolved: "Some attachments could not be read.",
};
const DRIVE_STATUS: Record<ConnectorReadExperience["status"], string> = {
  ok: "Drive files checked",
  input_required: "Drive needs more detail",
  connect_required: "Connect Google Drive to continue",
  reconnect_required: "Reconnect Google Drive to continue",
  connection_changed: "Drive connection changed. Try again.",
  permission_denied: "Google did not allow this read",
  source_changed: "A file or its access changed. Try again.",
  response_too_large: "Try a narrower Drive search",
  invalid_argument: "Ask a brief question about your Drive files",
  unavailable: "Drive is temporarily unavailable",
};
const COMPILATION_ERROR_TEXT: Record<NonNullable<DriveCompilationUiState["errorReason"]>, string> = {
  connect_required: "Connect Google Drive, then try again.",
  reconnect_required: "Reconnect Google Drive, then try again.",
  input_required: "This search is out of date or needs a more specific title. Search again in chat.",
  source_changed: "Drive changed during compilation. Try again.",
  interrupted: "Compilation stopped before it finished. Try again.",
  unavailable: "Drive could not finish the compilation. Try again.",
};

function formatMailSourceDate(value: string | null): string | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(parsed));
  } catch {
    return null;
  }
}

export function ConnectorReadReceipt({ experience, onOpenConnections, onCompileDriveNotes,
  onDownloadDriveNotes, driveCompilation, onMailQuickAction }: {
  experience: ConnectorReadExperience;
  onOpenConnections?: (provider: WorkspaceConnectorProvider, trigger: HTMLButtonElement) => void;
  onCompileDriveNotes?: (query: string, window: DriveOwnerCompileWindow) => void;
  onDownloadDriveNotes?: () => void;
  driveCompilation?: DriveCompilationUiState;
  onMailQuickAction?: (prompt: string) => void;
}) {
  const mail = useMailRows();
  const needsConnection = connectorReadNeedsConnection(experience.status);
  const drive = experience.connector === "drive";
  const liveMailSources = !drive && experience.liveSources?.length ? experience.liveSources : null;
  if (!drive && experience.status === "ok" && !experience.truncated && !liveMailSources) return null;
  return (
    <section aria-label={drive ? "Drive read details" : "Mail read details"} className="min-w-0 space-y-2 text-sm text-muted-foreground">
      {(!drive && experience.status === "ok") ? null : <div className="flex items-center gap-2">
      <ConnectorBrandMark brand={drive ? "drive" : "gmail"} size="sm" />
      <p role="status">{!drive && experience.status === "ok" && !experience.metadataOnly
        ? "Mail text checked"
        : (drive ? DRIVE_STATUS : STATUS_TEXT)[experience.status]}</p>
      </div>}
      {experience.status === "ok" ? (
        <>
          {drive ? <p>{experience.metadataOnly ? "Drive file matches" : "Drive excerpts"} · {experience.sourceRefs.length} cited {experience.sourceRefs.length === 1 ? "source" : "sources"}</p> : null}
          {liveMailSources ? (
            <ul aria-label="Mail sources" className="space-y-1.5">
              {liveMailSources.map((source) => {
                const when = formatMailSourceDate(source.receivedAt);
                return (
                  <li
                    key={source.sourceRef}
                    className="flex flex-col gap-1.5 rounded-xl bg-foreground/[0.03] px-3 py-2 dark:bg-white/[0.04]"
                  >
                    <div className="flex min-w-0 items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                          <span className="font-medium text-foreground">#{source.ordinal}</span>
                          {source.unread ? (
                            <span
                              aria-label="Unread"
                              className="inline-block size-1.5 shrink-0 rounded-full bg-primary"
                            />
                          ) : null}
                          <span className="break-words font-medium text-foreground/90">{source.sender}</span>
                          {source.accountEmail ? (
                            <span className="shrink-0 break-words rounded-full bg-foreground/[0.06] px-1.5 py-0.5 text-[11px] text-muted-foreground dark:bg-white/[0.08]">
                              {source.accountEmail}
                            </span>
                          ) : null}
                        </div>
                        <p className="whitespace-normal break-words text-sm font-medium leading-[1.35] text-foreground [overflow-wrap:anywhere]">{source.subject}</p>
                        {source.snippet ? (
                          <p className="mt-0.5 break-words text-xs leading-[1.4] text-muted-foreground">
                            {source.snippet}
                          </p>
                        ) : null}
                        {source.attachments.length > 0 ? (
                          <p className="break-words text-xs text-muted-foreground">
                            {source.attachments.length} {source.attachments.length === 1 ? "attachment" : "attachments"}: {source.attachments.join(", ")}
                          </p>
                        ) : null}
                      </div>
                      {when ? (
                        <span className="shrink-0 text-xs text-muted-foreground">{when}</span>
                      ) : null}
                    </div>
                    {mail?.rows.has(source.ordinal) ? <MailRowActions number={source.ordinal} onAction={onMailQuickAction} />
                      : onMailQuickAction || source.gmailUrl ? (
                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                        {onMailQuickAction ? (
                          <>
                            <Button
                              type="button"
                              variant="muted"
                              size="compact"
                              data-testid={`mail-source-read-${source.ordinal}`}
                              onClick={() => onMailQuickAction(`Read email #${source.ordinal} in full.`)}
                            >
                              Read thread
                            </Button>
                            <Button
                              type="button"
                              variant="muted"
                              size="compact"
                              data-testid={`mail-source-reply-${source.ordinal}`}
                              onClick={() => onMailQuickAction(`Draft a reply to email #${source.ordinal}.`)}
                            >
                              Reply
                            </Button>
                          </>
                        ) : null}
                        {source.gmailUrl ? (
                          <a
                            href={source.gmailUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            data-testid={`mail-source-open-${source.ordinal}`}
                            className="inline-flex h-8 items-center gap-1 rounded-full px-2.5 text-xs font-medium text-[color:var(--app-accent-deep)] transition-colors hover:bg-foreground/[0.05] dark:text-[color:var(--app-accent-bright)]"
                          >
                            Open mail
                            <ExternalLink aria-hidden="true" className="size-3" />
                          </a>
                        ) : null}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : drive && experience.sourceRefs.length > 0 && !experience.ownerCompileAvailable ? (
            <ul aria-label={drive ? "Document sources" : "Mail sources"} className="flex flex-wrap gap-x-3 gap-y-1">
              {experience.sourceRefs.map((ref, index) => <li key={ref}>{drive ? `${experience.metadataOnly ? "File" : "Document excerpt"} ${index + 1}${experience.sourcePages?.[index] ? ` · page ${experience.sourcePages[index]}` : ""}` : `Mail ${ref.slice(5)}`}</li>)}
            </ul>
          ) : null}
          {experience.truncated && (
            drive ? <p>{experience.metadataOnly ? "Some matches or metadata were omitted." : "Some document content was omitted."}</p>
              : <p>{experience.truncationReasons?.length
                ? experience.truncationReasons.map(reason => MAIL_TRUNCATION_TEXT[reason]).join(" ")
                : "Mail coverage was incomplete."}</p>
          )}
        </>
      ) : null}
      {needsConnection && onOpenConnections ? (
        <Button type="button" variant="muted" size="compact" className="[@media(pointer:coarse)]:min-h-11" onClick={(event) => onOpenConnections(drive ? "drive" : "gmail", event.currentTarget)}>
          {experience.status === "connect_required"
            ? `Connect ${drive ? "Drive" : "Gmail"}`
            : `Review ${drive ? "Drive" : "Gmail"} access`}
        </Button>
      ) : null}
      {drive && experience.ownerCompileAvailable && experience.ownerCompileQuery &&
        experience.ownerCompileWindow && onCompileDriveNotes ? (
        <div className="space-y-2">
          {driveCompilation?.status === "ready" || driveCompilation?.status === "partial" ? (
            <p role="status">
              Compiled {driveCompilation.included} of {driveCompilation.matched} matching files.
              {driveCompilation.status === "partial" ? " Some notes were unavailable or omitted." : ""}
            </p>
          ) : null}
          {driveCompilation?.status === "error" ? (
            <p role="status">{COMPILATION_ERROR_TEXT[driveCompilation.errorReason ?? "unavailable"]}</p>
          ) : null}
          {driveCompilation?.status === "ready" || driveCompilation?.status === "partial" ? (
            <Button type="button" variant="muted" size="compact" disabled={!onDownloadDriveNotes}
              onClick={onDownloadDriveNotes}>
              Download Markdown notes
            </Button>
          ) : (
            <Button type="button" variant="muted" size="compact"
              disabled={driveCompilation?.status === "running"}
              onClick={() => onCompileDriveNotes(
                experience.ownerCompileQuery!, experience.ownerCompileWindow!,
              )}>
              {driveCompilation?.status === "running" ? "Compiling original notes" :
                driveCompilation?.status === "error" ? "Try compiling again" : "Compile original notes"}
            </Button>
          )}
        </div>
      ) : null}
    </section>
  );
}

export type AgentConnectorContinuationHandler = {
  isCurrent?: (sourceMessageId?: string) => boolean;
  confirmLegacyTransition?: (provider: GoogleConnector, terms: GoogleConnectorTransitionReview) => Promise<boolean>;
  continueAfterConnectorSync: (continuation: ConnectorContinuationSpec) => void;
};

export const AgentConnectorContinuationContext =
  createContext<AgentConnectorContinuationHandler | null>(null);

export type AgentConnectorConnectingState = {
  connectingProvider: WorkspaceConnectorProvider | "contacts" | null;
  cancelConnect?: () => void;
  onDismissConnect?: () => void;
};

export const AgentConnectorConnectingContext =
  createContext<AgentConnectorConnectingState | null>(null);

/**
 * One surface for every connector card in a turn: the Activity panel's inset
 * tone and radius, full message-column width, the official mark aligned with
 * the title, and a single trailing action so the card reads balanced.
 */
function ConnectorCardShell({
  ariaLabel,
  brand,
  leadingIcon,
  title,
  detail,
  action,
  children,
  testId = "workspace-connector-setup",
}: {
  ariaLabel: string;
  brand: ConnectorBrand | null;
  leadingIcon?: ReactNode;
  title: ReactNode;
  detail?: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
  testId?: string;
}) {
  return (
    <section
      aria-label={ariaLabel}
      className="w-full min-w-0 max-w-[32rem] overflow-hidden rounded-[6px_18px_18px_18px] bg-[color:color-mix(in_oklab,var(--foreground)_6%,var(--background))] [--muted-foreground:color-mix(in_oklab,var(--foreground)_66%,var(--background))] [--app-section-label:var(--muted-foreground)] [--app-secondary-label:var(--muted-foreground)] p-4 text-sm"
      data-testid={testId}
    >
      <div className="flex min-w-0 flex-col gap-3">
        <div className="flex min-w-0 items-start gap-3">
          {brand ? (
            <ConnectorBrandMark brand={brand} />
          ) : (
            <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center">
              {leadingIcon ?? <ConnectedSystemsAgentIcon className="size-5" />}
            </span>
          )}
          <div className="min-w-0 flex-1 space-y-0.5">
            <p role="status" className="flex min-h-8 items-center font-semibold leading-snug text-foreground">{title}</p>
            {detail ? <p className="leading-relaxed text-muted-foreground">{detail}</p> : null}
          </div>
        </div>
        {action ? <div className="flex flex-wrap items-center justify-end gap-2">{action}</div> : null}
      </div>
      {children}
    </section>
  );
}

export function TurnLocationPermissionCard({
  experience,
}: {
  experience: TurnLocationPermissionExperience;
}) {
  const continuation = useContext(AgentConnectorContinuationContext);
  const [busState, setBusState] = useState<LocationBusState>(() => LocationBus.getState());
  const [requesting, setRequesting] = useState(false);
  const [errorHint, setErrorHint] = useState<string | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    const unsubscribe = LocationBus.subscribe((next) => {
      if (mounted.current) setBusState(next);
    });
    void LocationBus.syncPermission();
    return () => {
      mounted.current = false;
      unsubscribe();
    };
  }, []);

  const isGranted =
    busState.permission === "granted" ||
    (busState.status === "ready" && Boolean(busState.snapshot));
  const isDenied =
    !isGranted &&
    (busState.permission === "denied" ||
      busState.permission === "restricted" ||
      busState.status === "denied" ||
      (busState.permission === null && experience.permission === "denied"));
  const isUnavailable =
    !isGranted &&
    (busState.permission === "unavailable" ||
      busState.status === "unavailable" ||
      (busState.permission === null && experience.permission === "unavailable"));
  const isBusy = requesting || busState.status === "locating";

  const handleAllowLocation = async () => {
    if (isBusy) return;
    setRequesting(true);
    setErrorHint(null);
    try {
      const fix = await LocationBus.request();
      if (!mounted.current) return;
      if (fix) {
        setRequesting(false);
        continuation?.continueAfterConnectorSync(
          getConnectorAdapter("location").buildContinuation(),
        );
        return;
      }
      const latest = LocationBus.getState();
      if (latest.error) {
        setErrorHint(latest.error);
      }
    } catch {
      if (mounted.current) {
        setErrorHint("Could not read your device location right now. Try again.");
      }
    } finally {
      if (mounted.current) {
        setRequesting(false);
      }
    }
  };

  const title = isGranted
    ? "Device location · Allowed"
    : isDenied
      ? "Location blocked on this device"
      : isUnavailable
        ? "Location unavailable right now"
        : "Allow device location";

  const detail = isGranted
    ? "Approximate (~1 km) location is active for chat."
    : isDenied
      ? errorHint || "Allow location for this site or app in your settings, then check again."
      : isUnavailable
        ? errorHint || "This browser or device could not provide a position. Try again."
        : errorHint || "Shares approximate (~1 km) location so One can answer for where you are.";

  const action = isGranted ? (
    <label className="inline-flex min-h-11 items-center gap-2 text-xs font-medium text-muted-foreground">
      <span>On</span>
      <Switch
        aria-label="Allow device location"
        data-testid="turn-location-permission-switch"
        checked
        disabled
      />
    </label>
  ) : isDenied || isUnavailable ? (
    <Button
      type="button"
      variant="muted"
      size="compact"
      data-testid="turn-location-check-again"
      disabled={isBusy}
      onClick={() => void handleAllowLocation()}
    >
      {isBusy ? <span role="status">Checking</span> : isDenied ? "Check again" : "Try again"}
    </Button>
  ) : (
    <label className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-xs font-medium text-foreground">
      <span>{isBusy ? "Locating" : "Allow"}</span>
      <Switch
        aria-label="Allow device location"
        data-testid="turn-location-permission-switch"
        checked={isGranted}
        disabled={isBusy}
        onCheckedChange={(checked) => {
          if (checked) void handleAllowLocation();
        }}
      />
    </label>
  );

  return (
    <ConnectorCardShell
      ariaLabel="Device location permission"
      brand={null}
      leadingIcon={<LocationAgentIcon className="size-5" />}
      title={title}
      detail={detail}
      action={action}
      testId="turn-location-permission-card"
    />
  );
}

type LiveConnectionState = "checking" | "connected" | "reconnect" | "not_connected" | "unknown";

/**
 * A restored card must show the connection as it is now, not the prompt the
 * turn saw. Status reads use the same owner-scoped services as the connector
 * surface; a failed read keeps the original prompt ("unknown").
 */
function useLiveConnection(provider: WorkspaceConnectorProvider): LiveConnectionState {
  const { user, userId } = useAuth();
  const vaultOwnerToken = useContext(VaultContext)?.vaultOwnerToken ?? null;
  const idTokenProvider = useCallback(() => user?.getIdToken() ?? Promise.resolve(""), [user]);
  const calendar = useCalendarConnectionStatus({
    userId: provider === "calendar" ? userId : null,
    idTokenProvider: provider === "calendar" && user ? idTokenProvider : null,
  });
  const [drive, setDrive] = useState<{ token: string; state: LiveConnectionState } | null>(null);
  const [driveVersion, setDriveVersion] = useState(0);
  useEffect(() => {
    if (provider !== "drive" || typeof window === "undefined") return;
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ connector?: string }>).detail;
      if (!detail?.connector || detail.connector === "drive") {
        setDriveVersion((v) => v + 1);
      }
    };
    window.addEventListener(PRIVATE_GOOGLE_CONNECTOR_CHANGED, onChanged);
    return () => window.removeEventListener(PRIVATE_GOOGLE_CONNECTOR_CHANGED, onChanged);
  }, [provider]);
  useEffect(() => {
    if (provider !== "drive" || !vaultOwnerToken || !userId) return;
    let cancelled = false;
    const loadDrive = async () => {
      const usesPrivate = await ownerUsesPrivateConnectorCustody(userId).catch(() => false);
      if (cancelled) return;
      if (usesPrivate) {
        const podDrive = await privateGoogleStatus("drive").catch(() => null);
        if (cancelled) return;
        setDrive({
          token: vaultOwnerToken,
          state:
            podDrive?.status === "connected"
              ? "connected"
              : podDrive?.status === "needs_reauth"
                ? "reconnect"
                : podDrive?.status === "absent"
                  ? "not_connected"
                  : "unknown",
        });
        return;
      }
      const overview = await ExternalConnectorService.overview(vaultOwnerToken);
      const status = overview.connectors.find((item) => item.connectorId === "google_drive")?.status;
      if (!cancelled) {
        setDrive({
          token: vaultOwnerToken,
          state:
            status === "connected"
              ? "connected"
              : status === "needs_reauth"
                ? "reconnect"
                : status
                  ? "not_connected"
                  : "unknown",
        });
      }
    };
    void loadDrive().catch(() => {
      if (!cancelled) setDrive({ token: vaultOwnerToken, state: "unknown" });
    });
    return () => {
      cancelled = true;
    };
  }, [provider, userId, vaultOwnerToken, driveVersion]);
  if (provider === "calendar") {
    if (!calendar.loaded) return user ? "checking" : "unknown";
    if (calendar.error || !calendar.status) return "unknown";
    const connection = calendarConnection(calendar.status);
    if (connection.connected) return "connected";
    return connection.needsReconnect ? "reconnect" : "not_connected";
  }
  if (provider === "drive") {
    if (!vaultOwnerToken) return "unknown";
    return drive?.token === vaultOwnerToken ? drive.state : "checking";
  }
  return "unknown";
}

export function WorkspaceConnectorSetupCard({
  experience,
  onOpenConnections,
  allowAction = true,
}: {
  experience: WorkspaceConnectorSetupExperience;
  onOpenConnections?: (provider: WorkspaceConnectorProvider, trigger: HTMLButtonElement) => void;
  allowAction?: boolean;
}) {
  const openConnections = allowAction ? onOpenConnections : undefined;
  if (experience.provider === "gmail") return <GmailConnectorChatCard onOpenConnections={openConnections} allowAction={allowAction} />;
  if (experience.provider === "custom") return <CustomConnectorsCard experience={experience} onOpenConnections={openConnections} />;
  if (experience.provider === "plaid") return <PlaidConnectorChatCard onOpenConnections={openConnections} allowAction={allowAction} />;
  if (experience.provider === "stripe") return <StripeConnectorChatCard onOpenConnections={openConnections} allowAction={allowAction} />;
  return <GoogleConnectorSetupCard experience={experience} onOpenConnections={openConnections} allowAction={allowAction} />;
}

function GoogleConnectorSetupCard({
  experience,
  onOpenConnections,
  allowAction = true,
}: {
  experience: WorkspaceConnectorSetupExperience;
  onOpenConnections?: (provider: WorkspaceConnectorProvider, trigger: HTMLButtonElement) => void;
  allowAction?: boolean;
}) {
  const label = getConnectorAdapter(experience.provider).label;
  const live = useLiveConnection(experience.provider);
  const connectingCtx = useContext(AgentConnectorConnectingContext);
  const continuation = useContext(AgentConnectorContinuationContext);
  const isConnecting =
    Boolean(allowAction) && connectingCtx?.connectingProvider === experience.provider;
  const connected = live === "connected" || (live !== "not_connected" && live !== "reconnect" && experience.status === "manage_available");
  const reconnect = live === "reconnect";
  const [dismissed, setDismissed] = useState(false);

  if (dismissed && !isConnecting && !connected) return null;

  // BUG-010: Single-state connecting view (one centered indicator + Cancel only).
  if (isConnecting) {
    const connectingBrand = connectorBrandFor(experience.provider);
    return (
      <section
        aria-label={`${label} connection`}
        data-testid="workspace-connector-setup"
        data-connector-state="signing_in"
        className="w-full min-w-0 max-w-[32rem] rounded-[6px_18px_18px_18px] bg-[color:color-mix(in_oklab,var(--foreground)_6%,var(--background))] [--muted-foreground:color-mix(in_oklab,var(--foreground)_66%,var(--background))] [--app-section-label:var(--muted-foreground)] [--app-secondary-label:var(--muted-foreground)] p-4 text-sm"
      >
        <div className="flex flex-col items-center justify-center gap-2.5 text-center">
          <div className="flex items-center gap-2">
            {connectingBrand ? <ConnectorBrandMark brand={connectingBrand} size="sm" /> : null}
            <p role="status" className="font-medium text-foreground">
              {`Signing in to ${label}`}
            </p>
          </div>
          {allowAction && connectingCtx?.cancelConnect ? (
            <Button
              type="button"
              variant="muted"
              size="compact"
              data-connector-action="cancel"
              onClick={() => connectingCtx.cancelConnect?.()}
            >
              Cancel
            </Button>
          ) : null}
        </div>
      </section>
    );
  }

  const isGmail = experience.provider === "gmail";
  const isCalendar = experience.provider === "calendar";
  const title = connected
    ? `${label} connected`
    : reconnect
      ? `Reconnect ${label}`
      : `Connect ${label}`;
  const detail = connected
    ? undefined
    : isGmail
      ? "I will tell you which mails need you. You approve what I can see, and you can stop it anytime."
      : isCalendar
        ? "I find times and warn you before clashes. You approve what I can see, and you can stop it anytime."
        : "One will use only the access you approve. Nothing is shared without your approval.";
  const connectedActionLabel = isGmail
    ? "What mails need me?"
    : isCalendar
      ? "What is on today?"
      : "Continue in chat";

  return (
    <ConnectorCardShell
      ariaLabel={`${label} connection`}
      brand={connectorBrandFor(experience.provider)}
      title={title}
      detail={detail}
      action={onOpenConnections ? (
        <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
          {connected ? (
            <>
              <Button
                type="button"
                variant="muted"
                size="compact"
                data-connector-action="manage"
                onClick={(event) => onOpenConnections(experience.provider, event.currentTarget)}
              >
                Manage
              </Button>
              <Button
                type="button"
                size="compact"
                data-connector-action="continue"
                onClick={(event) => {
                  if (continuation) {
                    const base = getConnectorAdapter(experience.provider).buildContinuation();
                    continuation.continueAfterConnectorSync(
                      isGmail || isCalendar ? { ...base, prompt: connectedActionLabel } : base,
                    );
                  } else {
                    onOpenConnections(experience.provider, event.currentTarget);
                  }
                }}
              >
                {connectedActionLabel}
              </Button>
            </>
          ) : (
            <>
              <Button
                type="button"
                variant="muted"
                size="compact"
                data-connector-action="not-now"
                onClick={() => {
                  setDismissed(true);
                  connectingCtx?.onDismissConnect?.();
                }}
              >
                Not now
              </Button>
              <Button
                type="button"
                size="compact"
                data-connector-action="connect"
                disabled={live === "checking"}
                onClick={(event) => onOpenConnections(experience.provider, event.currentTarget)}
              >
                {reconnect ? `Reconnect ${label}` : `Connect ${label}`}
              </Button>
            </>
          )}
        </div>
      ) : null}
    />
  );
}

function CustomConnectorsCard({
  experience,
  onOpenConnections,
}: {
  experience: WorkspaceConnectorSetupExperience;
  onOpenConnections?: (provider: WorkspaceConnectorProvider, trigger: HTMLButtonElement) => void;
}) {
  return (
    <ConnectorCardShell
      ariaLabel="Connectors"
      brand={null}
      title="Your connectors"
      detail={experience.saved?.length ? undefined : "No custom connectors saved."}
      action={onOpenConnections ? (
        <Button type="button" variant="muted" size="compact" className="[@media(pointer:coarse)]:min-h-11" onClick={(event) => onOpenConnections("custom", event.currentTarget)}>
          Open connectors
        </Button>
      ) : null}
    >
      {experience.saved?.length ? <ul className="mt-2 divide-y divide-border" aria-label="Saved connectors">
        {experience.saved.map(item => <li key={item.id} className="flex min-h-11 items-center justify-between gap-3 py-1">
          <span className="min-w-0 break-words text-foreground">{item.name}</span>
          <span className="shrink-0 text-xs text-muted-foreground">{item.status === "reconnect_needed" ? "Reconnect needed" : item.status === "disabled" ? "Off" : "Tools not checked"}</span>
        </li>)}
      </ul> : null}
    </ConnectorCardShell>
  );
}

export function PlaidConnectorChatCard({
  onOpenConnections,
  allowAction,
}: {
  allowAction: boolean;
  onOpenConnections?: (provider: WorkspaceConnectorProvider, trigger: HTMLButtonElement) => void;
}) {
  const { userId } = useAuth();
  const vault = useContext(VaultContext);
  const continuation = useContext(AgentConnectorContinuationContext);
  const vaultKey = vault?.vaultKey ?? null;
  const vaultOwnerToken = vault?.vaultOwnerToken ?? null;
  const financial = usePkmDomainResource({
    userId: userId ?? "",
    domain: "financial",
    vaultKey,
    vaultOwnerToken,
    enabled: Boolean(userId && vaultKey && vaultOwnerToken),
  }) as {
    data: { data?: Record<string, unknown> } | null;
    loading: boolean;
    error: string | null;
    refresh?: (options?: { force?: boolean }) => Promise<{ data?: Record<string, unknown> } | null | undefined>;
  };

  const [busyAction, setBusyAction] = useState<"connect" | "refresh" | null>(null);
  const [statusMessage, setStatusMessage] = useState<string>("");
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const connections =
    vaultKey && vaultOwnerToken && financial.data?.data
      ? Object.entries(vaultConnections(financial.data.data))
      : [];
  const projection = summarizePlaidVaultProjection(
    vaultKey && vaultOwnerToken ? financial.data?.data : null,
  );
  const connected = connections.length > 0;
  const hasVaultAccess = Boolean(userId && vaultKey && vaultOwnerToken);
  const needsRelink = connections.some(([, item]) => item.status === "needs_relink");

  const title = !hasVaultAccess
    ? "Plaid · Unlock vault to connect bank accounts"
    : financial.loading && !financial.data
      ? "Plaid · Checking"
      : connected
        ? `Plaid · ${connections.length} connected ${connections.length === 1 ? "institution" : "institutions"}`
        : "Plaid · Connect bank or financial account";

  const detail = statusMessage
    ? statusMessage
    : connected
      ? [
          projection.totalsLine,
          projection.projectedScopesLine,
          needsRelink ? "Reconnect required on at least one institution." : null,
        ]
          .filter(Boolean)
          .join(" · ") || "Connected in your encrypted financial vault."
      : "Link checking, savings, credit card, investment, or loan accounts. Your vault stays encrypted on your device.";

  const handleConnect = async (trigger: HTMLButtonElement) => {
    if (!hasVaultAccess || !userId || !vaultKey || !vaultOwnerToken) {
      onOpenConnections?.("plaid", trigger);
      return;
    }
    setBusyAction("connect");
    setStatusMessage("Opening Plaid Link");
    try {
      const result = await connectVaultPlaid({
        userId,
        vaultKey,
        vaultOwnerToken,
        originSurface: "agentone_chat",
      });
      if (!mounted.current) return;
      if (result.status === "connected") {
        const refreshed = await financial.refresh?.({ force: true }).catch(() => undefined);
        void syncPlaidPostureToPersonalWikiBestEffort({
          userId,
          vaultKey,
          vaultOwnerToken,
          financial: refreshed?.data ?? financial.data?.data,
        });
        if (!mounted.current) return;
        const label = result.institutionName
          ? `${result.institutionName} connected and saved to your vault.`
          : "Bank connected and saved to your vault.";
        setStatusMessage(label);
        setBusyAction(null);
        continuation?.continueAfterConnectorSync(
          getConnectorAdapter("plaid").buildContinuation({
            institutionName: result.institutionName,
            action: "connected",
          }),
        );
      } else if (result.status === "blocked") {
        setStatusMessage(result.reason);
      } else {
        setStatusMessage("");
      }
    } catch {
      if (mounted.current) setStatusMessage("Could not connect Plaid right now. Try again.");
    } finally {
      if (mounted.current) setBusyAction(null);
    }
  };

  const handleRefresh = async () => {
    if (!hasVaultAccess || !userId || !vaultKey || !vaultOwnerToken) return;
    setBusyAction("refresh");
    setStatusMessage("Refreshing live balances from Plaid");
    try {
      const outcome = await refreshVaultConnections({
        userId,
        vaultKey,
        vaultOwnerToken,
        financial: financial.data?.data,
        force: true,
      });
      if (!mounted.current) return;
      const refreshed = await financial.refresh?.({ force: true }).catch(() => undefined);
      void syncPlaidPostureToPersonalWikiBestEffort({
        userId,
        vaultKey,
        vaultOwnerToken,
        financial: refreshed?.data ?? financial.data?.data,
      });
      if (!mounted.current) return;
      if (outcome.needsRelink.length > 0) {
        setStatusMessage("One or more institutions need re-authentication.");
      } else if (outcome.failed > 0) {
        setStatusMessage("Could not refresh all bank records. Try again.");
      } else if (outcome.refreshed > 0) {
        setStatusMessage("Balances refreshed and saved to your vault.");
        setBusyAction(null);
        continuation?.continueAfterConnectorSync(
          getConnectorAdapter("plaid").buildContinuation({ action: "refreshed" }),
        );
      } else {
        setStatusMessage("Accounts are already up to date.");
      }
    } catch {
      if (mounted.current) setStatusMessage("Could not refresh balances right now. Try again.");
    } finally {
      if (mounted.current) setBusyAction(null);
    }
  };

  return (
    <ConnectorCardShell
      ariaLabel="Plaid connection"
      brand="plaid"
      title={title}
      detail={detail}
      action={allowAction ? (
        <div
          data-chat-latest-controls="true"
          className={connected ? "grid w-full grid-cols-2 items-center gap-2 sm:flex sm:w-auto" : "flex flex-wrap items-center gap-2"}
        >
          {connected ? (
            <Button
              type="button"
              variant="muted"
              size="compact"
              className="w-full justify-center sm:w-auto"
              disabled={busyAction !== null}
              onClick={() => void handleRefresh()}
            >
              {busyAction === "refresh" ? "Refreshing" : "Refresh now"}
            </Button>
          ) : null}
          <Button
            type="button"
            size="compact"
            className={connected ? "w-full justify-center sm:w-auto" : undefined}
            disabled={busyAction !== null}
            onClick={(event) => void handleConnect(event.currentTarget)}
          >
            {busyAction === "connect" ? "Opening Plaid" : connected ? "Add bank" : "Connect bank"}
          </Button>
        </div>
      ) : null}
    >
      {connections.length > 0 ? (
        <ul className="mt-2 divide-y divide-border/70" aria-label="Connected Plaid institutions">
          {connections.map(([itemId, conn]) => (
            <li key={itemId} className="flex min-h-10 items-center justify-between gap-3 py-1.5 text-xs">
              <span className="min-w-0 break-words font-medium text-foreground">
                {conn.institution_name || "Connected bank"}
              </span>
              <span className="shrink-0 text-muted-foreground">
                {projection.byItemId[itemId]?.summaryLabel ??
                  (conn.status === "needs_relink" ? "Reconnect needed" : "Active")}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </ConnectorCardShell>
  );
}

function StripeConnectorChatCard({
  onOpenConnections,
  allowAction,
}: {
  allowAction: boolean;
  onOpenConnections?: (provider: WorkspaceConnectorProvider, trigger: HTMLButtonElement) => void;
}) {
  const { userId } = useAuth();
  const vault = useContext(VaultContext);
  const vaultOwnerToken = vault?.vaultOwnerToken ?? null;
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [payoutsEnabled, setPayoutsEnabled] = useState(false);
  const [detailsSubmitted, setDetailsSubmitted] = useState(false);
  const [connected, setConnected] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  useEffect(() => {
    if (!userId || !vaultOwnerToken) return;
    let cancelled = false;
    setLoading(true);
    void ApiService.apiFetch("/api/one/payouts", {
      method: "GET",
      headers: { Authorization: `Bearer ${vaultOwnerToken}` },
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { account?: { payoutsEnabled?: boolean; detailsSubmitted?: boolean } | null } | null) => {
        if (cancelled || !data) return;
        const account = data.account;
        setConnected(Boolean(account));
        setPayoutsEnabled(Boolean(account?.payoutsEnabled));
        setDetailsSubmitted(Boolean(account?.detailsSubmitted));
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [userId, vaultOwnerToken]);

  const startStripeOnboarding = async (trigger: HTMLButtonElement) => {
    if (!userId || !vaultOwnerToken) {
      onOpenConnections?.("stripe", trigger);
      return;
    }
    setBusy(true);
    setErrorMsg("");
    try {
      const endpoint = connected && detailsSubmitted
        ? "/api/one/payouts/account/manage"
        : "/api/one/payouts/onboard";
      const response = await ApiService.apiFetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${vaultOwnerToken}`,
          "Content-Type": "application/json",
        },
      });
      const data = (await response.json().catch(() => null)) as { url?: string } | null;
      if (response.ok && data?.url && typeof window !== "undefined") {
        window.open(data.url, "_blank", "noopener,noreferrer");
      } else if (typeof window !== "undefined") {
        openProfilePane(window.location.pathname, window.location.search, { panel: "payouts", detail: null }, { returnsToOrigin: true });
      }
    } catch {
      setErrorMsg("Could not open Stripe Connect right now.");
    } finally {
      setBusy(false);
    }
  };

  const statusLabel = loading
    ? "Checking"
    : payoutsEnabled
      ? "Connected"
      : detailsSubmitted
        ? "Setup in progress"
        : connected
          ? "Finish setup"
          : "Not connected";

  return (
    <ConnectorCardShell
      ariaLabel="Stripe connection"
      brand="stripe"
      title={`Stripe · ${statusLabel}`}
      detail={
        errorMsg ||
        (payoutsEnabled
          ? "Stripe Express payouts are ready to receive marketplace and data earnings."
          : "Set up Stripe Connect to receive payouts from shared marketplace requests.")
      }
      action={allowAction ? (
        <div className={onOpenConnections ? "grid w-full grid-cols-2 items-center gap-2 sm:flex sm:w-auto" : "flex flex-wrap items-center gap-2"}>
          {onOpenConnections ? (
            <Button
              type="button"
              variant="muted"
              size="compact"
              className="w-full justify-center sm:w-auto"
              onClick={(event) => onOpenConnections("stripe", event.currentTarget)}
            >
              Connectors
            </Button>
          ) : null}
          <Button
            type="button"
            size="compact"
            className={onOpenConnections ? "w-full justify-center sm:w-auto" : undefined}
            disabled={busy || loading}
            onClick={(event) => void startStripeOnboarding(event.currentTarget)}
          >
            {busy
              ? "Opening Stripe"
              : payoutsEnabled
                ? "Manage payouts"
                : connected
                  ? "Continue Stripe setup"
                  : "Set up Stripe"}
          </Button>
        </div>
      ) : null}
    />
  );
}

function GmailConnectorChatCard({ onOpenConnections, allowAction }: {
  allowAction: boolean;
  onOpenConnections?: (provider: WorkspaceConnectorProvider, trigger: HTMLButtonElement) => void;
}) {
  const { user, userId } = useAuth();
  const vault = useContext(VaultContext);
  const continuation = useContext(AgentConnectorContinuationContext);
  const connectingCtx = useContext(AgentConnectorConnectingContext);
  const isConnecting =
    Boolean(allowAction) && connectingCtx?.connectingProvider === "gmail";
  const vaultOwnerToken = vault?.vaultOwnerToken ?? null;
  const token = useCallback(() => user?.getIdToken() ?? Promise.resolve(""), [user]);
  const gmail = useGmailConnectorStatus({ userId, idTokenProvider: user ? token : null });
  const [accounts, setAccounts] = useState<PrivateMailAccount[]>([]);
  const [confirm, setConfirm] = useState(false);
  const [confirmOwner, setConfirmOwner] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [addingAccount, setAddingAccount] = useState(false);
  const [accountMessage, setAccountMessage] = useState("");
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const ownerUid = userId;
  const vaultEpoch = snapshotVaultSessionEpoch();
  const { confirmTransition, transitionDialog, cancelTransition } = useGoogleConnectorTransitionReview(
    ownerUid ?? undefined, vaultEpoch,
  );
  const pendingAdd = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => {
    pendingAdd.current?.abort();
    pendingAdd.current = null;
    cancelTransition();
    setAddingAccount(false);
    setAccountMessage("");
  }, [allowAction, isConnecting, ownerUid, vaultEpoch, cancelTransition]);
  const refreshGmailStatus = gmail.refreshStatus;
  const loadPrivateAccounts = useCallback(async (signal?: AbortSignal) => {
    if (!ownerUid || !vaultOwnerToken || typeof ApiService.ownerPodRequest !== "function") {
      setAccounts((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    try {
      const response = await ApiService.ownerPodRequest("connectors/gmail/accounts", {
        method: "GET",
        ...(signal ? { signal } : {}),
      });
      if (!response.ok) return;
      const body = (await response.json().catch(() => null)) as { accounts?: unknown } | null;
      const raw = body?.accounts;
      if (!Array.isArray(raw) || raw.length > 20) return;
      const valid = raw.filter(
        (item): item is Omit<PrivateMailAccount, "connectorId"> =>
          Boolean(
            item &&
              typeof item === "object" &&
              typeof (item as Record<string, unknown>).accountId === "string" &&
              typeof (item as Record<string, unknown>).credentialId === "string" &&
              ["connected", "needs_reauth"].includes(String((item as Record<string, unknown>).status)),
          ),
      ).map((item) => ({
        ...item,
        connectorId: "gmail" as const,
        capabilities: {
          read: item.status === "connected" && item.capabilities?.read === true,
          manage: item.status === "connected" && item.capabilities?.manage === true,
        },
      }));
      if (mounted.current && !signal?.aborted) setAccounts(valid);
    } catch {
      // Keep legacy status fallback when pod mail accounts are unavailable.
    }
  }, [ownerUid, vaultOwnerToken]);
  useEffect(() => {
    if (!ownerUid) return;
    const controller = new AbortController();
    void refreshGmailStatus().catch(() => undefined);
    void loadPrivateAccounts(controller.signal);
    const onChanged = () => {
      void refreshGmailStatus().catch(() => undefined);
      void loadPrivateAccounts(controller.signal);
    };
    window.addEventListener(PRIVATE_MAIL_GRANTS_CHANGED_EVENT, onChanged);
    window.addEventListener(PRIVATE_GOOGLE_CONNECTOR_CHANGED, onChanged);
    return () => {
      controller.abort();
      window.removeEventListener(PRIVATE_MAIL_GRANTS_CHANGED_EVENT, onChanged);
      window.removeEventListener(PRIVATE_GOOGLE_CONNECTOR_CHANGED, onChanged);
    };
  }, [ownerUid, refreshGmailStatus, loadPrivateAccounts]);
  useEffect(() => {
    if (!allowAction || (confirmOwner && confirmOwner !== userId)) setConfirm(false);
  }, [allowAction, confirmOwner, userId]);
  const connectedAccounts = accounts.filter((item) => item.status === "connected");
  const connected = Boolean(
    connectedAccounts.length > 0 || (gmail.status?.connected && !gmail.status?.needs_reauth),
  );
  const needsReauth = !connected && Boolean(
    accounts.some((item) => item.status === "needs_reauth") || gmail.status?.needs_reauth,
  );
  const canAddAnother = connected && Boolean(vaultOwnerToken) && accounts.length < 20;
  const gmailState = isConnecting
    ? "Signing in"
    : gmail.loadingStatus && !gmail.status && accounts.length === 0
      ? "Checking"
      : connectedAccounts.length > 1
        ? `${connectedAccounts.length} connected accounts`
        : connected
          ? "Connected"
          : needsReauth
            ? "Reconnect needed"
            : "Not connected";
  const handleAddAccount = async (trigger: HTMLButtonElement) => {
    if (!allowAction || !ownerUid || pendingAdd.current || continuation?.isCurrent?.() === false) return;
    if (!vaultOwnerToken) {
      onOpenConnections?.("gmail", trigger);
      return;
    }
    const operation = new AbortController();
    pendingAdd.current = operation;
    const current = () => pendingAdd.current === operation && mounted.current &&
      isVaultSessionEpochCurrent(vaultEpoch) && (continuation?.isCurrent?.() ?? true);
    setAddingAccount(true);
    setAccountMessage("");
    try {
      const { connectGoogleConnector, connectRefusalMessage } = await import(
        "@/lib/one/google-native-connect"
      );
      if (!current()) return;
      const reviewInChat = continuation?.confirmLegacyTransition;
      const outcome = await connectGoogleConnector("gmail", {
        isCurrent: current,
        confirmLegacyTransition: reviewInChat ? terms => reviewInChat("gmail", terms) : confirmTransition,
        mailAccount: { mode: "add" },
        vaultOwnerCapability: vaultOwnerToken,
      });
      if (!current()) return;
      if (outcome.ok) {
        await loadPrivateAccounts(operation.signal);
        if (!current()) return;
        void refreshGmailStatus({ force: true }).catch(() => undefined);
        morphyToast.success("Google account connected to Gmail.");
        continuation?.continueAfterConnectorSync(getConnectorAdapter("gmail").buildContinuation());
      } else if (outcome.code === "PHONE_HANDOFF_REQUIRED") {
        onOpenConnections?.("gmail", trigger);
      } else if (outcome.code !== "SIGN_IN_CANCELLED") {
        setAccountMessage(connectRefusalMessage(outcome.code, "Gmail"));
      }
    } catch {
      if (current()) setAccountMessage("Could not add another Google account right now. Try again.");
    } finally {
      if (pendingAdd.current === operation) {
        pendingAdd.current = null;
        if (mounted.current) setAddingAccount(false);
      }
    }
  };
  // BUG-010: Strictly one centered connecting indicator + Cancel button only.
  if (isConnecting) {
    return (
      <section
        aria-label="Gmail connection"
        data-testid="workspace-connector-setup"
        data-connector-state="signing_in"
        className="w-full min-w-0 max-w-[32rem] rounded-[6px_18px_18px_18px] bg-[color:color-mix(in_oklab,var(--foreground)_6%,var(--background))] [--muted-foreground:color-mix(in_oklab,var(--foreground)_66%,var(--background))] [--app-section-label:var(--muted-foreground)] [--app-secondary-label:var(--muted-foreground)] p-4 text-sm"
      >
        <div className="flex flex-col items-center justify-center gap-2.5 text-center">
          <div className="flex items-center gap-2">
            <ConnectorBrandMark brand="gmail" size="sm" />
            <p role="status" className="font-medium text-foreground">
              Signing in to Gmail
            </p>
          </div>
          {allowAction && connectingCtx?.cancelConnect ? (
            <Button
              type="button"
              variant="muted"
              size="compact"
              data-testid="chat-gmail-cancel-connect"
              data-connector-action="cancel"
              onClick={() => connectingCtx.cancelConnect?.()}
            >
              Cancel
            </Button>
          ) : null}
        </div>
      </section>
    );
  }

  return <ConnectorCardShell
    ariaLabel="Gmail connection"
    brand="gmail"
    title={
      connected
        ? `Gmail connected${
            connectedAccounts[0]?.email
              ? ` · ${connectedAccounts[0].email}${connectedAccounts.length > 1 ? ` +${connectedAccounts.length - 1}` : ""}`
              : connectedAccounts.length > 1
                ? ` · ${connectedAccounts.length} accounts`
                : ""
          }`
        : `Gmail · ${gmailState}`
    }
    detail={
      accountMessage ||
      (!connected
        ? "I will tell you which mails need you. You approve what I can see, and you can stop it anytime."
        : undefined)
    }
    action={allowAction ? (
      <div className="flex flex-wrap items-center gap-2">
          <>
            {connected && (continuation || onOpenConnections) ? (
              <Button
                type="button"
                size="compact"
                data-connector-action="continue"
                disabled={busy || addingAccount || !user}
                onClick={(event) => {
                  if (continuation) {
                    continuation.continueAfterConnectorSync({
                      ...getConnectorAdapter("gmail").buildContinuation(),
                      prompt: "What mails need me?",
                    });
                  } else {
                    onOpenConnections?.("gmail", event.currentTarget);
                  }
                }}
              >
                What mails need me?
              </Button>
            ) : null}
            {canAddAnother ? (
              <Button
                type="button"
                variant="muted"
                size="compact"
                data-testid="chat-gmail-add-account"
                data-connector-action="add-account"
                disabled={busy || addingAccount || !user}
                onClick={(event) => void handleAddAccount(event.currentTarget)}
              >
                {addingAccount ? "Connecting" : "Add another account"}
              </Button>
            ) : null}
            {connected && onOpenConnections ? (
              <Button
                type="button"
                variant="muted"
                size="compact"
                data-connector-action="manage"
                disabled={busy || addingAccount || !user}
                onClick={(event) => onOpenConnections("gmail", event.currentTarget)}
              >
                Manage
              </Button>
            ) : null}
            <Button
              type="button"
              variant="muted"
              size="compact"
              data-connector-action={connected ? "disconnect" : "connect"}
              disabled={busy || addingAccount || !user || (!connected && !onOpenConnections) || (gmail.loadingStatus && !gmail.status && accounts.length === 0)}
              onClick={event => {
                if (connected) {
                  setConfirmOwner(userId);
                  setConfirm(true);
                } else {
                  onOpenConnections?.("gmail", event.currentTarget);
                }
              }}
            >
              {connected ? "Disconnect Gmail" : needsReauth ? "Reconnect Gmail" : "Connect Gmail"}
            </Button>
          </>
      </div>
    ) : null}
  >
    {accounts.length > 0 ? (
      <ul className="mt-2 divide-y divide-border/70" aria-label="Connected Gmail accounts">
        {accounts.map((account) => (
          <li key={account.accountId} className="flex min-h-9 items-center justify-between gap-3 py-1 text-xs">
            <span className="min-w-0 break-words font-medium text-foreground">
              {account.email || "Google account"}
            </span>
            <span className="shrink-0 text-muted-foreground">
              {googleAccountAccessLabel(account)}
            </span>
          </li>
        ))}
      </ul>
    ) : null}
    {transitionDialog}
    <AlertDialog open={allowAction && confirm} onOpenChange={setConfirm}><AlertDialogContent size="sm"><AlertDialogHeader>
      <AlertDialogTitle>Disconnect Gmail?</AlertDialogTitle>
      <AlertDialogDescription>One will stop reading Mail and delete its synced Mail receipt data. Information saved to private memory stays. You can also remove app access in your Google Account.</AlertDialogDescription>
    </AlertDialogHeader><AlertDialogFooter><AlertDialogCancel size="standard" className="min-w-0 w-full px-3" disabled={busy}>Cancel</AlertDialogCancel>
      <AlertDialogAction size="standard" className="min-w-0 w-full px-3" aria-label="Disconnect Gmail" disabled={busy} onClick={event => {
        event.preventDefault();
        if (!confirmOwner || confirmOwner !== userId || !connected) { setConfirm(false); return; }
        setBusy(true);
        const operation = gmail.disconnectGmail().then(result => {
          if (!result || result.connected) throw new Error("disconnect_failed");
          setConfirm(false);
          void loadPrivateAccounts();
        });
        morphyToast.promise(operation, { loading: "Disconnecting Gmail", success: "Gmail disconnected.", error: "Could not disconnect Gmail. Check and retry." });
        void operation.catch(() => undefined).finally(() => setBusy(false));
      }}>Disconnect</AlertDialogAction>
    </AlertDialogFooter></AlertDialogContent></AlertDialog>
  </ConnectorCardShell>;
}
