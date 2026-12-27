'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { SettingsGroup, SettingsRow } from '@/components/app-ui/settings-ui';
import { ConnectorVectorGlyph } from '@/components/agent/connector-brand-mark';
import { useAuth } from '@/hooks/use-auth';
import { useVault } from '@/lib/vault/vault-context';
import { ConnectorConfirm } from '@/components/agent/connector-confirm';
import type { ConnectorsPanelPresentation } from '@/components/agent/connectors-panel';
import {
  fetchPrivateGoogleConnectorStatuses,
  peekPrivateGoogleConnectorStatuses,
  type PrivateGoogleConnectorStatusValue,
} from '@/lib/cache/connector-status-cache';
import { GOOGLE_CONNECTORS, type GoogleConnector } from '@/lib/one/connector-credential-seal';
import { connectGoogleConnector, connectRefusalMessage, signInWasCancelled, type PhoneHandoff } from '@/lib/one/google-native-connect';
import { GoogleConnectorPhoneHandoff } from './google-connector-phone-handoff';
import { snapshotVaultSessionEpoch, isVaultSessionEpochCurrent } from '@/lib/vault/session-epoch';
import { useGoogleConnectorTransitionReview } from './google-connector-transition-review';
import { connectorAccessPurpose, RECONNECT_NEEDED } from '@/lib/agent/connector-access-copy';
import {
  GOOGLE_APPS_CLEARANCE_NOTE,
  isProductionVisitorPostureEnabled,
} from '@/lib/agent/production-visitor-posture';
import { snapshotValidatedAuthSessionOwner, isValidatedAuthSessionOwnerCurrent } from '@/lib/auth/session-owner';
import { announceMailAccounts } from '@/lib/mail/mail-accounts-read';
import { calendarPermissionRows } from '@/lib/calendar/calendar-permissions';
import { MAX_CALENDAR_ACCOUNTS, lapsedAccountsNote } from '@/lib/calendar/calendar-account-status';
import {
  DEFAULT_POD_BACKGROUND_CONFIG,
  readPodBackgroundConfig,
  setConnectorBackgroundPrep,
  type PodBackgroundConfig,
} from '@/lib/services/pod-background-config';
import {
  PRIVATE_GOOGLE_CONNECTOR_CHANGED,
  PRIVATE_MAIL_GRANTS_CHANGED,
  disconnectPrivateGoogleAccount,
  privateGoogleAccounts,
  type PrivateGoogleAccount,
  type PrivateMailAccount,
} from '@/lib/services/private-google-connections';

const MAX_PRIVATE_MAIL_ACCOUNTS = 20;

const LABELS: Record<GoogleConnector, string> = { gmail: 'Gmail', calendar: 'Google Calendar', drive: 'Google Drive', contacts: 'Google Contacts' };
type Status = PrivateGoogleConnectorStatusValue;

export function usePrivateGoogleConnectorsModel({ open, visitKey }: { open: boolean; visitKey?: string | null }) {
  const { userId } = useAuth();
  const { vaultKey, vaultOwnerToken } = useVault();
  const vaultEpoch = snapshotVaultSessionEpoch();
  const transition = useGoogleConnectorTransitionReview(userId ?? undefined, vaultEpoch);
  const { cancelTransition } = transition;
  const auth = snapshotValidatedAuthSessionOwner();
  const authUserId = auth?.userId, authGeneration = auth?.generation;
  const enabled = Boolean(open && userId && vaultKey && vaultOwnerToken);
  // Separate owner/vault scope from row selection (`visitKey`) so clicking into
  // a connector row or pressing Back never wipes warm connector statuses or
  // triggers 4 redundant status probes per navigation. When `enabled` drops
  // false (vault locked or token cleared), hide statuses immediately.
  const ownerScope = useMemo(() => ({ open, enabled, uid: userId, vaultEpoch,
    auth: authUserId && authGeneration !== undefined ? { userId: authUserId, generation: authGeneration } : null,
  }), [open, enabled, userId, vaultEpoch, authUserId, authGeneration]);
  const visit = useMemo(() => ({ ...ownerScope, visitKey }), [ownerScope, visitKey]);
  const liveOwner = useRef<typeof ownerScope | null>(null);
  const live = useRef<typeof visit | null>(null);
  const pending = useRef<object | null>(null);
  const reads = useRef(0);
  type Review = { id: string; account: PrivateMailAccount; visit: typeof visit; sequence: number };
  const [review, setReview] = useState<Review | null>(null);
  const activeReview = useRef<Review | null>(null);
  const clearReview = useCallback(() => {
    activeReview.current = null;
    setReview(null);
  }, []);
  useLayoutEffect(() => {
    liveOwner.current = ownerScope;
    return () => { if (liveOwner.current === ownerScope) liveOwner.current = null; };
  }, [ownerScope]);
  useLayoutEffect(() => {
    live.current = visit;
    pending.current = null;
    return () => { if (live.current === visit) live.current = null; };
  }, [visit]);
  const isOwnerCurrent = useCallback(
    () =>
      liveOwner.current === ownerScope &&
      ownerScope.open &&
      !!ownerScope.auth &&
      isValidatedAuthSessionOwnerCurrent(ownerScope.auth) &&
      isVaultSessionEpochCurrent(ownerScope.vaultEpoch),
    [ownerScope],
  );
  const isCurrent = useCallback(
    () => live.current === visit && isOwnerCurrent(),
    [visit, isOwnerCurrent],
  );
  const initialWarm = enabled ? peekPrivateGoogleConnectorStatuses(userId, vaultEpoch)?.data : undefined;
  const [statuses, setStatuses] = useState<Partial<Record<GoogleConnector, Status>>>(() => initialWarm?.statuses ?? {});
  const [readable, setReadable] = useState<Partial<Record<GoogleConnector, boolean>>>(() => initialWarm?.readable ?? {});
  const [managed, setManaged] = useState<Partial<Record<GoogleConnector, boolean>>>(() => initialWarm?.managed ?? {});
  const [checkingDetail, setCheckingDetail] = useState<GoogleConnector | null>(null);
  const [busy, setBusy] = useState<GoogleConnector | null>(null);
  const [accountChecks, setAccountChecks] = useState<Partial<Record<GoogleConnector, {
    accounts: PrivateGoogleAccount[];
    checkedAt: string;
  } | null>>>({});
  const accountsByConnector = useMemo(() => {
    const lists: Partial<Record<GoogleConnector, PrivateGoogleAccount[]>> = {};
    for (const connector of GOOGLE_CONNECTORS) {
      const check = accountChecks[connector];
      if (check) lists[connector] = check.accounts;
    }
    return lists;
  }, [accountChecks]);
  const mailAccounts = (accountsByConnector.gmail ?? []).filter(
    (account): account is PrivateMailAccount => account.custody !== 'hub',
  );
  const [mailAccountBusyId, setMailAccountBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  // The sign-in that Google refused, so the message can offer it again.
  const [failedSignIn, setFailedSignIn] = useState<{ connector: GoogleConnector; adding: boolean } | null>(null);
  const [handoff, setHandoff] = useState<PhoneHandoff | null>(null);
  const [backgroundConfig, setBackgroundConfig] = useState<PodBackgroundConfig>(DEFAULT_POD_BACKGROUND_CONFIG);
  const [backgroundBusy, setBackgroundBusy] = useState<GoogleConnector | null>(null);
  const activeDetailConnector = GOOGLE_CONNECTORS.find(item => item === visitKey) ?? null;
  const loadConnectorAccounts = useCallback(async (connector: GoogleConnector, signal?: AbortSignal) => {
    return privateGoogleAccounts(connector, signal).catch(() => null);
  }, []);
  const refresh = useCallback(async (options?: { force?: boolean; includeAccounts?: boolean; connector?: GoogleConnector }) => {
    if (!enabled || !userId || !isOwnerCurrent()) return;
    clearReview();
    const sequence = ++reads.current;
    setCheckingDetail(activeDetailConnector);
    const overview = !activeDetailConnector;
    setAccountChecks(prev => {
      if (options?.includeAccounts) return {};
      const next = { ...prev };
      delete next[activeDetailConnector ?? "calendar"];
      if (options?.connector) delete next[options.connector];
      return next;
    });
    const current = () => isOwnerCurrent() && reads.current === sequence;
    const target = options?.connector ?? activeDetailConnector;
    const refreshRow = async (connector: GoogleConnector) => {
      const snapshot = await fetchPrivateGoogleConnectorStatuses(userId, vaultEpoch, {
        connector, isCurrent: isOwnerCurrent,
        force: options?.force === true && (!target || options.includeAccounts || connector === target),
      });
      if (!snapshot || !current()) return;
      const status = snapshot.statuses[connector];
      if (connector === activeDetailConnector) setCheckingDetail(null);
      setStatuses(prev => ({ ...prev, [connector]: status }));
      setManaged(prev => ({ ...prev, [connector]: snapshot.managed[connector] }));
      setReadable(prev => ({ ...prev, [connector]: snapshot.readable[connector] }));
      if (status === 'unavailable' || (status === 'absent' && connector !== 'calendar')) return;
      // The summary covers the primary only. Another account may still work, or need reconnecting.
      const verifyCalendar = overview && connector === "calendar";
      if (!verifyCalendar && connector !== activeDetailConnector && connector !== options?.connector &&
          !(options?.includeAccounts && status === 'connected')) return;
      const accounts = await loadConnectorAccounts(connector);
      if (!current()) return;
      const checkedAt = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      setAccountChecks(prev => ({ ...prev, [connector]: accounts ? { accounts, checkedAt } : null }));
      if (accounts && connector === 'gmail') announceMailAccounts(accounts);
    };
    // Start every row, but release the detail's refresh control as soon as its own check finishes.
    const rows = GOOGLE_CONNECTORS.map(refreshRow);
    if (target) await rows[GOOGLE_CONNECTORS.indexOf(target)];
    else await Promise.all(rows);
  }, [enabled, userId, vaultEpoch, isOwnerCurrent, activeDetailConnector, loadConnectorAccounts, clearReview]);
  useEffect(() => {
    if (!enabled || !userId) return;
    const onChanged = (event?: Event) => {
      const changedConnector = (event as CustomEvent<{ connector?: GoogleConnector }> | undefined)?.detail?.connector;
      void refresh({
        force: true,
        includeAccounts: true,
        ...(changedConnector ? { connector: changedConnector } : {}),
      });
    };
    window.addEventListener(PRIVATE_MAIL_GRANTS_CHANGED, onChanged);
    window.addEventListener(PRIVATE_GOOGLE_CONNECTOR_CHANGED, onChanged);
    return () => {
      window.removeEventListener(PRIVATE_MAIL_GRANTS_CHANGED, onChanged);
      window.removeEventListener(PRIVATE_GOOGLE_CONNECTOR_CHANGED, onChanged);
    };
  }, [enabled, userId, refresh]);
  // Re-hydrate synchronously from bounded L1 SWR strictly on owner/vault/enabled changes.
  useLayoutEffect(() => {
    const warm = ownerScope.enabled
      ? peekPrivateGoogleConnectorStatuses(ownerScope.uid, ownerScope.vaultEpoch)?.data
      : undefined;
    setAccountChecks({});
    setStatuses(warm?.statuses ?? {});
    setManaged(warm?.managed ?? {});
    setReadable(warm?.readable ?? {});
    setBusy(null);
  }, [ownerScope]);
  useLayoutEffect(() => {
    clearReview();
    return () => { activeReview.current = null; };
  }, [visit, vaultOwnerToken, clearReview]);
  // Row switches only clear transient per-row feedback (never cached status state).
  useLayoutEffect(() => {
    setBusy(null);
    setMessage('');
    setHandoff(null);
    setBackgroundBusy(null);
    setMailAccountBusyId(null);
  }, [visit]);
  useEffect(() => { if (!open) cancelTransition(); }, [open, cancelTransition]);
  useEffect(() => () => cancelTransition(), [visit, cancelTransition]);
  useEffect(() => {
    if (!enabled || !userId) return;
    const warm = peekPrivateGoogleConnectorStatuses(userId, vaultEpoch);
    if (warm?.isFresh && !activeDetailConnector && warm.data.statuses.calendar === 'unavailable') {
      setStatuses(warm.data.statuses);
      setManaged(warm.data.managed);
      setReadable(warm.data.readable);
      return;
    }
    // Cold or stale: render any stale warm snapshot already hydrated above and
    // quietly revalidate in the background with single-flight dedupe.
    void refresh();
  }, [enabled, userId, vaultEpoch, activeDetailConnector, refresh]);
  useEffect(() => {
    if (!enabled || !activeDetailConnector || !isCurrent()) return;
    const controller = new AbortController();
    void readPodBackgroundConfig({ signal: controller.signal, isCurrent })
      .then(cfg => { if (cfg && isCurrent()) setBackgroundConfig(cfg); })
      .catch(() => undefined);
    return () => controller.abort();
  }, [enabled, activeDetailConnector, isCurrent]);
  const changeBackgroundPrep = async (connector: GoogleConnector, next: boolean) => {
    if (!enabled || !isCurrent() || backgroundBusy !== null) return;
    const current = isCurrent;
    setBackgroundBusy(connector);
    setMessage('');
    try {
      const updated = await setConnectorBackgroundPrep(connector, next, { isCurrent: current });
      if (current()) setBackgroundConfig(updated);
    } catch {
      if (current()) setMessage('Agent One could not update background settings. Try again.');
    } finally {
      if (current()) setBackgroundBusy(null);
    }
  };
  const run = async (connector: GoogleConnector, disconnect: boolean) => {
    if (!enabled || !isCurrent() || pending.current) return;
    const entry = entries.find(item => item.connector === connector);
    if (!entry || !(disconnect ? entry.canDisconnect : entry.canConnect || entry.canUpgrade || entry.allowChanges)) return;
    if (disconnect) {
      const [only] = entry.accounts;
      if (only && entry.accounts.length === 1) requestDisconnect(connector, only);
      return;
    }
    const operation = {}; pending.current = operation;
    const current = isCurrent;
    setBusy(connector); setMessage(''); setHandoff(null); setFailedSignIn(null);
    try {
      const outcome = await connectGoogleConnector(connector, {
        ...(connector === 'calendar' ? { includeCalendarList: true } : {}),
        ...(entry.canUpgrade ? { upgradeCustody: true } : {}),
        vaultOwnerCapability: vaultOwnerToken,
        isCurrent: current,
      });
      if (!current()) return;
      if (!outcome.ok) {
        if ('handoff' in outcome) setHandoff(outcome.handoff);
        else if (!signInWasCancelled(outcome.code)) { setMessage(connectRefusalMessage(outcome.code, LABELS[connector])); setFailedSignIn({ connector, adding: false }); }
        return;
      }
      if (outcome.legacyCleanup === 'unconfirmed') setMessage('Google connected. The previous connection still needs verification.');
      if (current()) await refresh({ force: true, includeAccounts: true, connector });
    } catch { if (current()) setMessage('Agent One could not be reached. Try again.'); }
    finally { if (pending.current === operation) { pending.current = null; if (current()) setBusy(null); } }
  };
  const addConnectorAccount = async (connector: GoogleConnector = 'gmail') => {
    if (!enabled || !isCurrent() || pending.current) return;
    const operation = {}; pending.current = operation;
    const current = isCurrent;
    setBusy(connector); setMessage(''); setHandoff(null); setFailedSignIn(null);
    try {
      const outcome = await connectGoogleConnector(connector, {
        ...(connector === 'calendar' ? { includeCalendarList: true } : {}),
        mailAccount: { mode: 'add' },
        vaultOwnerCapability: vaultOwnerToken,
        isCurrent: current,
      });
      if (!current()) return;
      if (!outcome.ok) {
        if ('handoff' in outcome) setHandoff(outcome.handoff);
        else if (!signInWasCancelled(outcome.code)) { setMessage(connectRefusalMessage(outcome.code, LABELS[connector])); setFailedSignIn({ connector, adding: true }); }
        return;
      }
      if (current()) await refresh({ force: true, includeAccounts: true });
    } catch { if (current()) setMessage('Agent One could not be reached. Try again.'); }
    finally { if (pending.current === operation) { pending.current = null; if (current()) setBusy(null); } }
  };
  const addMailAccount = () => addConnectorAccount('gmail');
  // Try again repeats the exact sign-in that failed: adding an account stays
  // adding one, so the person never has to find the right button again.
  const retrySignIn = failedSignIn
    ? () => { void (failedSignIn.adding ? addConnectorAccount(failedSignIn.connector) : run(failedSignIn.connector, false)); }
    : null;
  const reconnectConnectorAccount = async (connector: GoogleConnector, account: PrivateGoogleAccount) => {
    if (account.custody === 'hub' || account.connectorId !== connector) return;
    if (!enabled || !isCurrent() || pending.current) return;
    const operation = {}; pending.current = operation;
    const current = isCurrent;
    setMailAccountBusyId(account.accountId); setMessage(''); setHandoff(null);
    try {
      const outcome = await connectGoogleConnector(connector, {
        ...(connector === 'calendar' ? { includeCalendarList: true } : {}),
        mailAccount: { mode: 'reconnect', accountId: account.accountId, credentialId: account.credentialId },
        vaultOwnerCapability: vaultOwnerToken,
        isCurrent: current,
      });
      if (!current()) return;
      if (!outcome.ok) {
        if ('handoff' in outcome) setHandoff(outcome.handoff);
        else if (!signInWasCancelled(outcome.code)) setMessage(connectRefusalMessage(outcome.code, LABELS[connector]));
        return;
      }
      if (current()) await refresh({ force: true, includeAccounts: true });
    } catch { if (current()) setMessage('Agent One could not be reached. Try again.'); }
    finally { if (pending.current === operation) { pending.current = null; if (current()) setMailAccountBusyId(null); } }
  };
  const reconnectMailAccount = (account: PrivateMailAccount) => reconnectConnectorAccount('gmail', account);
  const requestDisconnect = (connector: GoogleConnector, account: PrivateGoogleAccount) => {
    if (!enabled || !isCurrent() || pending.current || activeReview.current ||
        authUserId !== userId || account.custody === 'hub' || account.connectorId !== connector ||
        account.status !== 'connected' || !account.credentialId) return;
    const next = { id: crypto.randomUUID(), account, visit, sequence: reads.current };
    activeReview.current = next;
    setReview(next);
  };

  const confirmDisconnect = async (selected: Review) => {
    const { account, sequence } = selected;
    const connector = account.connectorId;
    const current = () => isCurrent() && selected.visit === visit && activeReview.current === selected &&
      reads.current === sequence;
    if (!enabled || pending.current || !current()) return;
    const operation = {};
    pending.current = operation;
    setMailAccountBusyId(account.accountId);
    setMessage('');
    try {
      // A reconnect can replace a credential without changing the account row.
      const accounts = await loadConnectorAccounts(connector);
      if (!current()) return;
      const fresh = accounts?.find(item => item.accountId === account.accountId);
      clearReview();
      if (!fresh || fresh.custody === 'hub' || fresh.status !== 'connected' ||
          fresh.connectorId !== connector || fresh.credentialId !== account.credentialId ||
          fresh.email !== account.email || fresh.isDefault !== account.isDefault) {
        setMessage('The account could not be verified. Review the current connection and try again.');
        return;
      }
      const receipt = await disconnectPrivateGoogleAccount(connector, account.accountId, account.credentialId);
      if (!isCurrent()) return;
      if (receipt.disconnected !== true) {
        setMessage('The account is still connected. Review the current connection and try again.');
      } else if (receipt.providerRevoked !== true) {
        setMessage(`This ${LABELS[connector]} account is disconnected in One. Google could not confirm revocation. Review access in your Google account.`);
      }
    } catch {
      if (isCurrent()) setMessage(`Could not verify the ${LABELS[connector]} disconnect. Refresh and try again.`);
    } finally {
      if (pending.current === operation) {
        pending.current = null;
        if (isCurrent()) {
          setMailAccountBusyId(null);
          if (!activeReview.current) void refresh({ force: true, connector });
        }
      }
    }
  };
  const confirmation: ConnectorsPanelPresentation['confirmation'] = review && review.visit === visit ? {
    reviewId: review.id,
    title: `Disconnect ${LABELS[review.account.connectorId]}?`,
    description: `One will stop using ${LABELS[review.account.connectorId]} for ${review.account.email || (review.account.isDefault ? 'the primary account' : 'this selected account')}.`,
    action: 'Disconnect',
    busy: mailAccountBusyId !== null,
    confirm: () => { void confirmDisconnect(review); },
    cancel: () => { if (activeReview.current === review) clearReview(); },
  } : null;
  const entries = GOOGLE_CONNECTORS.map(connector => {
    const isCalendar = connector === 'calendar';
    const providerAccounts = statuses[connector] === 'connected' || statuses[connector] === 'needs_reauth' ||
      (isCalendar && statuses[connector] === 'absent')
      ? accountsByConnector[connector] ?? [] : [];
    const check = accountChecks[connector];
    const defaults = providerAccounts.filter(account => account.isDefault);
    const primary = defaults.length === 1 ? defaults[0] : undefined;
    const hosted = primary?.custody === 'hub';
    const primaryConnected = statuses[connector] === 'connected';
    const detail = activeDetailConnector === connector;
    const calendarDetail = connector === 'calendar' && detail;
    const calendarRead = !!readable[connector] && primary?.capabilities.read === true;
    const calendarAccess = isCalendar && primaryConnected && primary?.status === 'connected'
      ? { read: calendarRead, manage: calendarRead && !!managed[connector] && primary.capabilities.manage }
      : null;
    const missingCheck = (detail || isCalendar) && primaryConnected && !primary;
    // Calendar works while any account can be read; the rest are named beside that.
    const working = isCalendar ? providerAccounts.filter(account => account.status === 'connected' &&
      (account === primary ? calendarRead : account.capabilities.read)) : [];
    const lapsed = isCalendar ? providerAccounts.filter(account => !working.includes(account)) : [];
    const connected = !isCalendar ? primaryConnected
      : providerAccounts.length ? working.length > 0 : primaryConnected && !!readable.calendar;
    const accountLead = primary?.email ?? (providerAccounts.length === 1 ? providerAccounts[0]?.email : null);
    const lead = accountLead || (providerAccounts.length > 1 ? `${providerAccounts.length} accounts` : 'Connected');
    const status = (() => {
      if (statuses[connector] === 'unavailable') return 'Your agent could not verify this connection';
      if (isCalendar && check === undefined && (detail || !activeDetailConnector) &&
          (statuses.calendar === 'needs_reauth' || (primaryConnected && !readable.calendar))) return 'Checking accounts…';
      if (lapsed.length && !missingCheck) return working.length
        ? `Connected · ${lapsedAccountsNote(lapsed.map(account => account.email))}` : RECONNECT_NEEDED;
      if (statuses[connector] === 'needs_reauth' && !working.length) return RECONNECT_NEEDED;
      if (!primaryConnected && !working.length) return statuses[connector] ? 'Not connected' : 'Checking connection…';
      if (detail && check === undefined) return 'Checking accounts…';
      // A failed list only blocks a claim about changes; the summary still proves read-only access.
      const summaryIsEnough = isCalendar && !detail && !managed.calendar;
      if ((check === null && !summaryIsEnough) || (missingCheck && providerAccounts.length)) return 'Could not verify accounts. Refresh to try again.';
      if (check && !providerAccounts.length) return 'No accounts found. Refresh to check access.';
      if (providerAccounts.some(account => account.status === 'needs_reauth')) return RECONNECT_NEEDED;
      if (!working.length && (!readable[connector] || (primary && !primary.capabilities.read)))
        return isCalendar ? RECONNECT_NEEDED : 'Read access not granted';
      if (connector !== 'gmail' && connector !== 'calendar') return accountLead || 'Connected to Agent One';
      if (connector === "calendar" && managed.calendar && !calendarAccess) {
        // Another connector's detail keeps the catalog but defers Calendar inventory.
        return activeDetailConnector ? "Connected" : "Checking accounts…";
      }
      const changesAllowed = isCalendar ? calendarAccess?.manage ?? working.some(account => account.capabilities.manage)
        : managed[connector] && (!primary || primary.capabilities.manage);
      return changesAllowed
        ? `${lead} · can make changes you approve`
        : `${lead} · reading only`;
    })();
    const lockedDown = backgroundConfig.sessionOnlyLockdown;
    const bgEnabled = !lockedDown && backgroundConfig.backgroundPrepEnabled && backgroundConfig.connectors[connector];
    return { connector, label: LABELS[connector], status, purpose: connectorAccessPurpose(connector), connected,
      accounts: calendarAccess ? providerAccounts.map(account => account === primary
        ? { ...account, capabilities: { ...account.capabilities, ...calendarAccess } }
        : account) : providerAccounts,
      accountsCheckedAt: check?.checkedAt,
      canConnect: enabled && checkingDetail !== connector && (statuses[connector] === 'absent' || statuses[connector] === 'needs_reauth' || (isCalendar && primaryConnected && !connected)),
      canUpgrade: primaryConnected && hosted && enabled && checkingDetail !== connector,
      canDisconnect: primaryConnected && !hosted && providerAccounts.length === 1 && primary?.status === 'connected',
      canAddAccount: connected && !hosted && !missingCheck && providerAccounts.length < (connector === 'calendar' ? MAX_CALENDAR_ACCOUNTS : MAX_PRIVATE_MAIL_ACCOUNTS),
      permissions: calendarAccess ? calendarPermissionRows(calendarAccess) : [],
      allowChanges: calendarDetail ? connected && !!calendarAccess && !calendarAccess.manage
        : primaryConnected && connected && !missingCheck && (connector === 'gmail' || connector === 'calendar') && !managed[connector],
      backgroundPrep: {
        enabled: lockedDown ? null : bgEnabled,
        busy: backgroundBusy === connector,
        description: lockedDown
          ? 'Paused while Session-only lockdown is on in Hosting.'
          : bgEnabled
            ? `Lets One look when there is something new in ${LABELS[connector]} while you’re away, up to ${backgroundConfig.dailyWakeCap} times a day, to prepare drafts and save useful details. It can’t send or delete anything.`
            : `One does not prepare anything from ${LABELS[connector]} while you’re away.`,
        change: (next: boolean) => { void changeBackgroundPrep(connector, next); },
      } };
  });
  return { open, enabled, entries, busy, accountsByConnector, mailAccounts, mailAccountBusyId, addConnectorAccount, addMailAccount, reconnectConnectorAccount, reconnectMailAccount, requestDisconnect, confirmation, message, retrySignIn, handoff, refresh, run, transition, isCurrent };
}

export type PrivateGoogleConnectorsModel = ReturnType<typeof usePrivateGoogleConnectorsModel>;

export function PrivateGoogleConnectorsPanel(props: {
  open: boolean; onBack: () => void; onClose?: () => void; surface?: 'drawer' | 'profile';
  showAccessDetails?: boolean; model?: PrivateGoogleConnectorsModel;
  onSelectConnector?: (connector: GoogleConnector) => void;
}) {
  return props.model ? <PrivateGoogleConnectorsView {...props} model={props.model} /> : <OwnedPrivateGoogleConnectorsPanel {...props} />;
}
function OwnedPrivateGoogleConnectorsPanel(props: Parameters<typeof PrivateGoogleConnectorsPanel>[0]) {
  return <PrivateGoogleConnectorsView {...props} model={usePrivateGoogleConnectorsModel(props)} />;
}
function PrivateGoogleConnectorsView({ open, onBack, onClose, surface, showAccessDetails = false, onSelectConnector, model }: Parameters<typeof PrivateGoogleConnectorsPanel>[0] & { model: PrivateGoogleConnectorsModel }) {
  const { enabled, busy, message, handoff, refresh, run, entries, transition: { transitionDialog } } = model;
  if (!open) return null;
  const progressiveDisclosure = Boolean(onSelectConnector);
  return <section className="space-y-3" data-testid="private-google-connectors">
    {!progressiveDisclosure && model.confirmation && <ConnectorConfirm target={model.confirmation}
      busy={model.confirmation.busy} onConfirm={model.confirmation.confirm} onCancel={model.confirmation.cancel} />}
    {surface !== 'profile' && <Button variant="ghost" onClick={onClose ?? onBack}>Back</Button>}
    {surface !== 'profile' ? <p className="text-sm text-muted-foreground">Connect Google directly to Agent One. Your agent asks you to confirm changes.</p> : null}
    {isProductionVisitorPostureEnabled() ? <p role="note" data-testid="connector-google-clearance-note" className="text-xs leading-5 text-muted-foreground">{GOOGLE_APPS_CLEARANCE_NOTE}</p> : null}
    {!enabled && <p role="status" className="px-1 text-xs text-muted-foreground">Sign in and unlock your vault to connect Google.</p>}
    <SettingsGroup title="Google Workspace" separatorInset>
      {entries.map(({ connector, status, connected, allowChanges, canConnect, canUpgrade, canDisconnect }) => {
        const rowDescription = showAccessDetails ? (
          <><span>{status}</span><span className="block pt-0.5">{connectorAccessPurpose(connector)}</span></>
        ) : status;
        if (progressiveDisclosure && onSelectConnector) {
          return (
            <SettingsRow
              key={connector}
              testId={`private-connector-row-${connector}`}
              leading={<ConnectorVectorGlyph id={connector} variant="profile" />}
              title={LABELS[connector]}
              description={rowDescription}
              textOverflow={showAccessDetails ? undefined : 'truncate'}
              onClick={() => onSelectConnector(connector)}
              chevron
            />
          );
        }
        return (
          <SettingsRow
            key={connector}
            testId={`private-connector-row-${connector}`}
            leading={<ConnectorVectorGlyph id={connector} variant="profile" />}
            title={LABELS[connector]}
            textOverflow={showAccessDetails ? undefined : 'truncate'}
            description={rowDescription}
            trailing={
              <div className="flex items-center gap-2" onClick={event => event.stopPropagation()}>
                {allowChanges && <Button variant="outline" size="row" data-connector-action="primary" disabled={!enabled || busy !== null} onClick={() => void run(connector, false)}>Allow changes</Button>}
                {canUpgrade && !allowChanges && (
                  <Button variant="outline" size="row" data-connector-action="primary" disabled={!enabled || busy !== null} onClick={() => void run(connector, false)}>
                    {busy === connector ? 'Working…' : 'Reconnect'}
                  </Button>
                )}
                {((!connected && canConnect) || canDisconnect) && <Button variant="outline" size="row" data-connector-action={connected ? 'destructive' : 'secondary'} disabled={!enabled || busy !== null}
                  onClick={() => void run(connector, connected)}>
                  {busy === connector ? 'Working…' : connected ? 'Disconnect' : status === RECONNECT_NEEDED ? 'Reconnect' : 'Connect'}
                </Button>}
              </div>
            }
          />
        );
      })}
    </SettingsGroup>
    {handoff && <GoogleConnectorPhoneHandoff handoff={handoff} />}
    {message && <p role="status" className="px-1 text-xs text-muted-foreground">{message}</p>}
    {handoff && <Button variant="outline" size="compact" onClick={() => void refresh({ force: true })}>Refresh</Button>}
    {transitionDialog}
  </section>;
}
