"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { CalendarPermissionList } from "@/components/calendar/calendar-permission-list";
import { ArrowLeftIcon, RefreshCw, XIcon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { ConnectorConfirm } from "@/components/agent/connector-confirm";
import { ConnectorVectorGlyph } from "@/components/agent/connector-brand-mark";
import { PrivateGoogleConnectorsPanel, usePrivateGoogleConnectorsModel } from "@/components/connections/private-google-connectors-panel";
import { GoogleConnectorPhoneHandoff } from "@/components/connections/google-connector-phone-handoff";
import { PrivatePlaidConnectorDetail, PrivatePlaidConnectorGroup, usePrivatePlaidConnectorModel } from "@/components/connections/private-plaid-connector-group";
import { StripeConnectorReadiness, useStripeConnectorReadiness, STRIPE_CONNECTION_STATUS } from "@/components/agent/stripe-connector-readiness";
import { CustomConnectorsSettings } from "@/components/agent/custom-connectors-settings";
import type { CustomConnectorSettingsModel } from "@/components/agent/custom-connectors-settings";
import type { ConnectorsPanelPresentation, ConnectorDetailPresentation } from "@/components/agent/connectors-panel";
import { useAuth } from "@/hooks/use-auth";
import { useVault } from "@/lib/vault/vault-context";
import type { PrepareRecovery } from "@/lib/connections/custom-connector-setup";
import { connectorAccessPurpose, googleAccountAccessLabel, RECONNECT_NEEDED } from "@/lib/agent/connector-access-copy";
import { openProfilePane } from "@/lib/navigation/profile-pane";
import { COMPACT_TOUCH_REACH, ROW_TOUCH_REACH } from "@/lib/ui/touch-reach";

/** Connector setup stays on the existing owner-vault and pod transport paths. */
export function PrivateOwnerConnectorsPanel(props: {
  open: boolean; onBack: () => void; onClose?: () => void; surface?: "drawer" | "profile";
  onPrepareRecovery?: PrepareRecovery;
  showAccessDetails?: boolean;
  activeConnector?: string | null; onActiveConnectorChange?: (id: string | null) => void;
  render?: (model: ConnectorsPanelPresentation) => ReactNode;
}) {
  const { userId } = useAuth();
  const { vaultKey, vaultOwnerToken } = useVault();
  const access = props.open && userId && vaultKey && vaultOwnerToken
    ? { userId, vaultKey, vaultOwnerToken } : null;
  const [query, setQuery] = useState("");
  const [localSelection, setSelection] = useState<string | null>(null);
  const [refreshingGoogle, setRefreshingGoogle] = useState(false);
  const drawerScrollRef = useRef<HTMLDivElement | null>(null);
  const requested = props.activeConnector !== undefined ? props.activeConnector : localSelection;
  // Drive cards, the feed and older links name the catalog id; this panel lists it as "drive".
  const selected = requested === "google_drive" ? "drive" : requested;
  useEffect(() => {
    if (props.surface === "profile" || !selected) return;
    drawerScrollRef.current?.scrollTo({ top: 0, behavior: "auto" });
  }, [props.surface, selected]);
  const google = usePrivateGoogleConnectorsModel({ open: props.open, visitKey: selected });
  const triggerGoogleRefresh = () => {
    if (refreshingGoogle) return;
    setRefreshingGoogle(true);
    void google.refresh({ force: true }).finally(() => setRefreshingGoogle(false));
  };
  const plaid = usePrivatePlaidConnectorModel({ open: props.open, access, visitKey: selected });
  const stripe = useStripeConnectorReadiness({ access, onPrepareRecovery: props.onPrepareRecovery });
  const select = (id: string | null) => { if (!props.open) return; setSelection(id); props.onActiveConnectorChange?.(id); };
  if (!props.open) return null;
  const render = (custom: CustomConnectorSettingsModel | null, customBody: ReactNode) => {
    const inDrawer = props.surface !== "profile";
    const entry = google.entries.find(item => item.connector === selected);
    const disabled = !google.enabled || google.busy !== null || google.mailAccountBusyId !== null;
    const showGoogleRefresh = Boolean(
      entry &&
        (entry.connected ||
          entry.status === RECONNECT_NEEDED ||
          entry.status === "Your agent could not verify this connection" ||
          google.handoff),
    );
    const entryAccounts = entry?.accounts ?? (entry?.connector === "gmail" ? google.mailAccounts : []);
    const showGoogleAccounts = Boolean(entry && entryAccounts.length > 0);
    // Keep Disconnect available for working accounts. A pending verification
    // adds a separate retry bound to the exact private credential.
    const verificationActions = entry ? entryAccounts.flatMap((account, index) => {
      if (account.custody === "hub" || account.status !== "connected" ||
          !entry.verification?.includes(account.accountId)) return [];
      const label = entryAccounts.length === 1 ? "Reconnect" : `Reconnect ${account.email || `account ${index + 1}`}`;
      return [{ key: account.accountId, label, disabled,
        run: () => void google.reconnectConnectorAccount(entry.connector, account) }];
    }) : [];
    // Permissions carry their own Allow changes control, beside what it unlocks.
    const allowChangesInPermissions = Boolean(entry?.allowChanges && entry.permissions.length > 0);
    const googleRefresh = showGoogleRefresh ? (
      <ShellActionSurface
        type="button"
        data-connector-action="refresh"
        aria-label="Refresh connection"
        title="Refresh connection"
        disabled={disabled || refreshingGoogle}
        onClick={triggerGoogleRefresh}
        className="size-9 text-[color:var(--app-secondary-label)] hover:text-foreground disabled:opacity-50"
      >
        <RefreshCw
          className={refreshingGoogle ? "size-4 animate-spin" : "size-4"}
          aria-hidden="true"
        />
      </ShellActionSurface>
    ) : null;
    const webDetailBody = entry ? (
      <section className="space-y-4" data-connector-detail={entry.connector} data-testid={`private-connector-detail-${entry.connector}`}>
        {google.confirmation && <ConnectorConfirm target={google.confirmation} busy={google.confirmation.busy}
          onConfirm={google.confirmation.confirm} onCancel={google.confirmation.cancel} />}
        {/* Header already renders `[Icon] <Label>` via origin-to-detail continuity; omit redundant eyebrow above the card. */}
        <SettingsGroup separatorInset>
          <SettingsRow title="Connection" description={entry.status} />
          {entry.accountsCheckedAt ? <SettingsRow title="Accounts checked" description={entry.accountsCheckedAt} /> : null}
          <SettingsRow title="Purpose" description={entry.purpose} />
          {entry.connected ? (
            <SettingsRow
              title="Background preparation"
              description={entry.backgroundPrep.description}
              trailing={
                entry.backgroundPrep.enabled === null ? undefined : (
                  <Switch
                    aria-label={`${entry.label} background preparation`}
                    checked={entry.backgroundPrep.enabled}
                    disabled={entry.backgroundPrep.busy}
                    onCheckedChange={checked => entry.backgroundPrep.change(checked)}
                  />
                )
              }
            />
          ) : null}
        </SettingsGroup>
        {showGoogleAccounts && entry ? (
          <SettingsGroup
            title="Connected accounts"
            titleAction={googleRefresh}
            headingClassName="items-center"
            separatorInset
            testId={entry.connector === "gmail" ? "private-gmail-accounts-group" : `private-${entry.connector}-accounts-group`}
          >
            {entryAccounts.map((account) => {
              const accountBusy = google.mailAccountBusyId === account.accountId;
              const accountStatus = googleAccountAccessLabel(account);
              return (
                <SettingsRow
                  key={account.accountId}
                  testId={entry.connector === "gmail" ? `private-gmail-account-${account.accountId}` : `private-${entry.connector}-account-${account.accountId}`}
                  title={account.email || "Google account"}
                  description={accountStatus}
                  trailing={
                    account.custody === "hub" ? (
                      <Button
                        variant="outline"
                        size="row"
                        className={ROW_TOUCH_REACH}
                        disabled={disabled}
                        onClick={() => void google.run(entry.connector, false)}
                      >
                        {google.busy === entry.connector ? "Working" : "Reconnect"}
                      </Button>
                    ) : account.status === "needs_reauth" ? (
                      <Button
                        variant="outline"
                        size="row"
                        className={ROW_TOUCH_REACH}
                        disabled={disabled}
                        onClick={() => void (google.reconnectConnectorAccount ? google.reconnectConnectorAccount(entry.connector, account) : google.reconnectMailAccount(account))}
                      >
                        {accountBusy ? "Working" : "Reconnect"}
                      </Button>
                    ) : (
                      <Button
                        variant="outline"
                        size="row"
                        className={ROW_TOUCH_REACH}
                        disabled={disabled}
                        aria-label={`Disconnect ${account.email || `${entry.label} account`}`}
                        onClick={() => google.requestDisconnect(entry.connector, account)}
                      >
                        {accountBusy ? "Working" : "Disconnect"}
                      </Button>
                    )
                  }
                />
              );
            })}
          </SettingsGroup>
        ) : null}
        {entry.permissions.length > 0 && <CalendarPermissionList permissions={entry.permissions}
          allowChanges={entry.allowChanges ? { disabled, run: () => void google.run(entry.connector, false) } : undefined} />}
        <div className="flex flex-wrap items-center gap-2" data-connector-action-bar="true">
          {verificationActions.map(action => (
            <Button key={action.key} variant="outline" size="compact" className={COMPACT_TOUCH_REACH}
              disabled={action.disabled} onClick={action.run}>
              {action.label}
            </Button>
          ))}
          {entry.canAddAccount ? (
            <Button
              variant="default"
              size="compact"
              className={COMPACT_TOUCH_REACH}
              data-testid={entry.connector === "gmail" ? "private-gmail-add-account" : `private-${entry.connector}-add-account`}
              data-connector-action="add-account"
              disabled={disabled}
              onClick={() => void (google.addConnectorAccount ? google.addConnectorAccount(entry.connector) : google.addMailAccount())}
            >
              {google.busy === entry.connector ? "Working" : "Add another account"}
            </Button>
          ) : null}
          {entry.allowChanges && !allowChangesInPermissions ? (
            <Button variant={entry.canAddAccount ? "outline" : "default"} size="compact" className={COMPACT_TOUCH_REACH} data-connector-action="primary" disabled={disabled} onClick={() => void google.run(entry.connector, false)}>
              Allow changes
            </Button>
          ) : null}
          {/* Each connected account has its own Disconnect above. */}
          {!entry.connected && entry.canConnect ? (
            <Button
              variant="default"
              size="compact"
              className={COMPACT_TOUCH_REACH}
              data-connector-action="primary"
              disabled={disabled}
              onClick={() => void google.run(entry.connector, false)}
            >
              {google.busy === entry.connector ? "Working" : entry.status === RECONNECT_NEEDED ? "Reconnect" : "Connect"}
            </Button>
          ) : null}
          {showGoogleAccounts ? null : googleRefresh}
        </div>
        {google.handoff ? <GoogleConnectorPhoneHandoff handoff={google.handoff} /> : null}
        {google.message ? (
          <div className="flex flex-wrap items-center gap-2">
            <p role="status" className="text-xs text-muted-foreground">{google.message}</p>
            {google.retrySignIn ? (
              <Button variant="outline" size="compact" className={COMPACT_TOUCH_REACH} data-connector-action="retry" disabled={disabled} onClick={google.retrySignIn}>
                Try again
              </Button>
            ) : null}
          </div>
        ) : null}
      </section>
    ) : selected === "plaid" ? (
      <section className="space-y-4" data-connector-detail="plaid" data-testid="private-connector-detail-plaid">
        <PrivatePlaidConnectorDetail model={plaid} showAccessDetails={props.showAccessDetails} />
      </section>
    ) : selected === "stripe" ? (
      <section className="space-y-4" data-connector-detail="stripe" data-testid="private-connector-detail-stripe">
        <StripeConnectorReadiness access={access} onPrepareRecovery={props.onPrepareRecovery} model={stripe} />
      </section>
    ) : null;
    const stripeSummaryDescription = stripe.checking && stripe.status === "unchecked"
      ? "Checking connection"
      : stripe.status === "verified"
        ? "Verified · Account and balance tools ready"
        : stripe.status === "connected"
          ? "Connected · Account tools need verification"
          : stripe.status === "saved"
            ? "Saved · Check connection"
            : stripe.status === "unavailable"
              ? "Your agent could not verify this connection"
              : "Not connected";
    const webBody = <div className={inDrawer ? "flex h-full min-h-0 flex-col bg-background text-foreground" : "min-w-0 space-y-5"}>
      {inDrawer ? (
        <header className="flex shrink-0 items-center justify-between gap-2 px-4 pb-3 pt-4">
          {selected ? (
            <ShellActionSurface
              className="size-11 text-foreground"
              onClick={() => select(null)}
              aria-label="Back to connectors"
            >
              <ArrowLeftIcon className="size-[22px]" aria-hidden="true" />
            </ShellActionSurface>
          ) : null}
          <h2 className="flex min-w-0 flex-1 items-center gap-2 break-words text-lg font-semibold">
            {entry ? (
              <ConnectorVectorGlyph id={entry.connector} variant="profile" className="!size-5 shrink-0" />
            ) : selected === "plaid" || selected === "stripe" ? (
              <ConnectorVectorGlyph id={selected} variant="profile" className="!size-5 shrink-0" />
            ) : null}
            <span className="break-words">
              {entry ? entry.label : selected === "plaid" ? "Plaid" : selected === "stripe" ? "Stripe" : "Connectors"}
            </span>
          </h2>
          {!selected ? (
            <ShellActionSurface
              className="size-11 text-foreground"
              onClick={() => { (props.onClose ?? props.onBack)(); }}
              aria-label="Close connectors"
            >
              <XIcon className="size-[22px]" aria-hidden="true" />
            </ShellActionSurface>
          ) : null}
        </header>
      ) : null}
      <div ref={inDrawer ? drawerScrollRef : undefined} className={inDrawer ? "min-h-0 flex-1 space-y-5 overflow-x-hidden overflow-y-auto overscroll-contain px-4 pb-[max(1.5rem,env(safe-area-inset-bottom))]" : "space-y-5"}>
        {webDetailBody ?? (
          <>
            <PrivateGoogleConnectorsPanel {...props} surface="profile" model={google} onSelectConnector={connector => select(connector)} />
            <PrivatePlaidConnectorGroup model={plaid} showAccessDetails={props.showAccessDetails} onSelectConnector={() => select("plaid")} />
            <SettingsGroup title="Payments" separatorInset testId="private-stripe-settings-group">
              <SettingsRow
                testId="private-stripe-row"
                leading={<ConnectorVectorGlyph id="stripe" variant="profile" />}
                title="Stripe"
                description={
                  props.showAccessDetails ? (
                    <>
                      <span>{stripeSummaryDescription}</span>
                      <span className="block pt-0.5">{connectorAccessPurpose("stripe")}</span>
                    </>
                  ) : (
                    stripeSummaryDescription
                  )
                }
                onClick={() => select("stripe")}
                chevron
              />
            </SettingsGroup>
            {customBody}
          </>
        )}
      </div>
    </div>;
    if (!props.render) return webBody;
    const entries = [...google.entries.map(entry => ({ id: entry.connector, name: entry.label, detail: entry.status,
      connected: entry.connected, onOpen: () => select(entry.connector) })),
      { id: "plaid", name: "Plaid", detail: plaid.statusLabel, connected: plaid.connected, onOpen: () => select("plaid") },
      { id: "stripe", name: "Stripe", detail: STRIPE_CONNECTION_STATUS[stripe.status], connected: stripe.status === "connected" || stripe.status === "verified", onOpen: () => select("stripe") }]
      .filter(entry => `${entry.name} ${entry.detail}`.toLowerCase().includes(query.toLowerCase()));
    const detail: ConnectorDetailPresentation | null = entry ? { kind: "private-google", status: entry.status, purpose: entry.purpose,
      permissions: entry.permissions,
      accounts: entryAccounts.map((account) => {
        const accountBusy = google.mailAccountBusyId === account.accountId;
        const accountStatus = googleAccountAccessLabel(account);
        return {
          key: account.accountId,
          email: account.email || "Google account",
          status: accountStatus,
          primaryAction: account.custody === "hub"
            ? {
                label: google.busy === entry.connector ? "Working" : "Reconnect",
                disabled,
                run: () => {
                  void google.run(entry.connector, false);
                },
              }
            : account.status === "needs_reauth"
            ? {
                label: accountBusy ? "Working" : "Reconnect",
                disabled,
                run: () => {
                  void (google.reconnectConnectorAccount
                    ? google.reconnectConnectorAccount(entry.connector, account)
                    : google.reconnectMailAccount(account));
                },
              }
            : {
                label: accountBusy ? "Working" : "Disconnect",
                disabled,
                destructive: true,
                run: () => google.requestDisconnect(entry.connector, account),
              },
        };
      }),
      message: google.message,
      notes: [
        ...(entry.accountsCheckedAt ? [`Accounts checked ${entry.accountsCheckedAt}`] : []),
        "Connect Google directly to Agent One. Your agent asks you to confirm changes.",
      ],
      busy: google.busy !== null || google.mailAccountBusyId !== null,
      background: entry.connected ? entry.backgroundPrep : null,
      actions: [
        ...verificationActions,
        ...(google.retrySignIn ? [{ label: "Try again", disabled, run: google.retrySignIn }] : []),
        ...(entry.canAddAccount ? [{ label: "Add another account", disabled, run: () => { void (google.addConnectorAccount ? google.addConnectorAccount(entry.connector) : google.addMailAccount()); } }] : []),
        ...(entry.allowChanges ? [{ label: "Allow changes", disabled, run: () => { void google.run(entry.connector, false); } }] : []),
        ...(!entry.connected && entry.canConnect ? [{ label: google.busy === entry.connector ? "Working" : entry.status === RECONNECT_NEEDED ? "Reconnect" : "Connect", disabled,
          run: () => { void google.run(entry.connector, false); } }] : []),
        { label: "Refresh", disabled: disabled || refreshingGoogle, run: triggerGoogleRefresh },
      ] } : selected === "plaid" ? plaid.detailPresentation
      : selected === "stripe" ? { kind: "private-stripe", status: stripe.checking ? "Checking Stripe tools and Sandbox account" : STRIPE_CONNECTION_STATUS[stripe.status],
      purpose: "Use Payments and earnings to fund purchases and receive earnings. Stripe tool sign-in is optional for sharing.", message: "", busy: stripe.busy || stripe.checking,
      notes: ["Enable MCP access in your Stripe Sandbox, then sign in and select that Sandbox.",
        ...(stripe.status !== "verified" ? ["Stripe account and balance tools still need verification."] : []),
        ...(stripe.verification?.verifiedAt ? [`Provider observation: ${new Date(stripe.verification.verifiedAt).toLocaleString()}. Purchases still require Consent review.`] : [])],
      actions: [
        { label: "Open payments and earnings", disabled: false, run: () => openProfilePane(window.location.pathname, window.location.search, { panel: "payouts", detail: null }, { returnsToOrigin: true }) },
        { label: "Connect or reconnect Stripe tools", disabled: !access || !props.onPrepareRecovery || stripe.busy || stripe.checking, run: () => { void stripe.connect(); } },
        { label: "Refresh", disabled: !access || stripe.busy || stripe.checking, run: () => { void stripe.check(); } },
      ] } : null;
    return props.render({ selectedConnector: selected ? { id: selected, name: entry?.label ?? (selected === "plaid" ? "Plaid" : selected === "stripe" ? "Stripe" : "Connector") } : null,
      detail, custom, nativeComplete: !google.handoff,
      catalog: { query, search: value => { if (props.open && value.length <= 256) setQuery(value); }, show: () => select(null),
        status: access ? "ready" : "locked", groups: (["Connected", "Available"] as const).map(title => ({ title, entries: entries.filter(item => item.connected === (title === "Connected")) })),
        retry: async () => { await google.refresh({ force: true }); return google.isCurrent(); } },
      confirmation: google.confirmation ?? plaid.confirmation,
      webBody });
  };
  return access ? <CustomConnectorsSettings access={access} onPrepareRecovery={props.onPrepareRecovery} render={render} /> : render(null, null);
}
