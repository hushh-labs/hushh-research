'use client';

import { snapshotVaultSessionEpoch, isVaultSessionEpochCurrent } from '@/lib/vault/session-epoch';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/hooks/use-auth';
import { useVault } from '@/lib/vault/vault-context';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import calendarPresentation from '@/components/calendar/calendar-presentation.module.css';
import { Button } from '@/components/ui/button';
import { ApiService } from '@/lib/services/api-service';
import { ROUTES } from '@/lib/navigation/routes';
import { parseGoogleConnectorIntent, googleConnectorWantsCalendarList, googleConnectorWantsOtherContacts, GOOGLE_CONNECTOR_HANDOFF_EVENT } from '@/lib/one/google-connector-intent';
import { privateMailAccounts } from '@/lib/services/private-google-connections';
import { connectGoogleConnector, connectRefusalMessage, signInWasCancelled } from '@/lib/one/google-native-connect';
import { GoogleConnectorPhoneHandoff } from './google-connector-phone-handoff';
import { phoneHandoff } from '@/lib/one/google-native-connect';
import type { GoogleConnector } from '@/lib/one/connector-credential-seal';
import { useGoogleConnectorTransitionReview } from './google-connector-transition-review';

/** Only an intent arrives. The phone supplies its own auth, unlock and signed pod admission. */
export function NativePrivateGoogleConnectorHandoff() {
  const router = useRouter();
  const { user, userId, loading } = useAuth();
  const { vaultKey, vaultOwnerToken } = useVault();
  const { confirmTransition, transitionDialog, transitionPending, cancelTransition } = useGoogleConnectorTransitionReview(userId ?? undefined, snapshotVaultSessionEpoch());
  const [connector, setConnector] = useState<GoogleConnector | null>(null);
  const [calendarOrigin, setCalendarOrigin] = useState(false);
  const calendar = connector === 'calendar' || calendarOrigin;
  const [includeOtherContacts, setIncludeOtherContacts] = useState(false);
  const [includeCalendarList, setIncludeCalendarList] = useState(false);
  const [addMailbox, setAddMailbox] = useState(false);
  const [paused, setPaused] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const intentEpoch = useRef(0);
  const owner = useRef(userId);
  owner.current = userId;
  useEffect(() => {
    const receive = (event: Event) => {
      const detail: unknown = (event as CustomEvent).detail;
      const tagged = detail !== null && typeof detail === 'object' && 'link' in detail ? detail : null;
      const link = tagged ? tagged.link : detail;
      const next = typeof link === 'string' ? parseGoogleConnectorIntent(link) : null;
      if (next && typeof link === 'string') {
        setIncludeOtherContacts(googleConnectorWantsOtherContacts(link));
        setIncludeCalendarList(googleConnectorWantsCalendarList(link));
        intentEpoch.current += 1; cancelTransition(); setConnector(next.connector); setAddMailbox(next.addMailbox); setMessage(''); setPaused(false); setBusy(false);
        setCalendarOrigin(Boolean(tagged && 'presentation' in tagged && tagged.presentation === 'calendar'));
      }
    };
    window.addEventListener(GOOGLE_CONNECTOR_HANDOFF_EVENT, receive);
    return () => window.removeEventListener(GOOGLE_CONNECTOR_HANDOFF_EVENT, receive);
  }, [cancelTransition]);
  useEffect(() => { if (user && vaultKey && vaultOwnerToken) setPaused(false); }, [user, vaultKey, vaultOwnerToken]);
  useLayoutEffect(() => { setMessage(''); setBusy(false); }, [userId, vaultKey, vaultOwnerToken]);
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    let disposed = false;
    let remove: (() => void) | undefined;
    let liveArrival = false;
    const consume = (raw: string) => {
      const next = parseGoogleConnectorIntent(raw);
      if (next && !disposed) { intentEpoch.current += 1; cancelTransition(); setConnector(next.connector); setAddMailbox(next.addMailbox); setCalendarOrigin(false); setIncludeOtherContacts(googleConnectorWantsOtherContacts(raw)); setIncludeCalendarList(googleConnectorWantsCalendarList(raw)); setMessage(''); setBusy(false); }
    };
    void import('@capacitor/app').then(async ({ App }) => {
      const listener = await App.addListener('appUrlOpen', (event) => { liveArrival = true; consume(event.url); });
      if (disposed) { void listener.remove(); return; }
      remove = () => { void listener.remove(); };
      const launched = await App.getLaunchUrl();
      if (launched?.url && !liveArrival) consume(launched.url);
    }).catch(() => undefined);
    return () => { disposed = true; remove?.(); };
  }, [cancelTransition]);
  const connect = async () => {
    const uid = userId;
    if (!connector || !uid || !vaultKey || !vaultOwnerToken || busy) return;
    const epoch = snapshotVaultSessionEpoch();
    const intent = intentEpoch.current;
    const current = () => owner.current === uid && intentEpoch.current === intent && isVaultSessionEpochCurrent(epoch);
    setBusy(true); setMessage('');
    try {
      const outcome = await connectGoogleConnector(connector, { isCurrent: current, vaultOwnerCapability: vaultOwnerToken, includeOtherContacts, includeCalendarList,
        ...(addMailbox ? { mailAccount: { mode: "add" as const } } : {}),
        confirmLegacyTransition: terms => confirmTransition(terms, calendar ? 'calendar' : undefined) });
      if (!current()) return;
      if (!outcome.ok) { if (!signInWasCancelled(outcome.code)) setMessage(connectRefusalMessage(outcome.code, connector)); return; }
      if (addMailbox) {
        const accounts = await privateMailAccounts();
        if (current()) setMessage(accounts.some(account => account.accountId === outcome.accountId && account.status === 'connected') ? outcome.legacyCleanup === 'unconfirmed' ? 'Mailbox connected. The previous Google connection still needs verification.' : 'Your mailbox is connected to your private agent.' : 'Your agent could not confirm the mailbox. Refresh Mail.');
        return;
      }
      const response = await ApiService.ownerPodRequest(`connectors/${connector}`, { method: 'GET' });
      const confirmed = await response.json() as { connectorId?: string; status?: string };
      if (!current()) return;
      setMessage(response.ok && confirmed.connectorId === connector && confirmed.status === 'connected'
        ? outcome.legacyCleanup === 'unconfirmed' ? 'Google connected. The previous connection still needs verification.' : 'Google is connected to Agent One.'
        : 'Your agent could not confirm the connection. Try again.');
    } catch { if (current()) setMessage('Agent One could not be reached. Try again.'); }
    finally { if (current()) setBusy(false); }
  };
  return <><Dialog modal open={connector !== null && !paused && !transitionPending} onOpenChange={(open) => { if (!open && !busy) { intentEpoch.current += 1; setConnector(null); setMessage(''); } }}>
    <DialogContent className={calendar ? calendarPresentation.portal : undefined} data-connect-type-scale={calendar ? "page" : undefined}>
      <DialogTitle>Connect {connector === 'gmail' ? 'Gmail' : `Google ${connector ?? ''}`}</DialogTitle>
      <DialogDescription>{includeOtherContacts ? 'Allow Agent One to look up people Google saved in Other Contacts for scheduling.' : includeCalendarList ? 'Allow Agent One to list your subscribed Google calendars.' : 'This phone connects Google to the private agent of the account signed in here.'}</DialogDescription>
      {!Capacitor.isNativePlatform() && connector ? <GoogleConnectorPhoneHandoff handoff={phoneHandoff(connector, includeOtherContacts, includeCalendarList, addMailbox)} calendar={calendar} /> : !loading && !user ? <Button onClick={() => { setPaused(true); router.push(ROUTES.LOGIN); }}>Sign in on this phone</Button> :
        !vaultKey || !vaultOwnerToken ? <Button disabled={loading} onClick={() => { setPaused(true); router.push(ROUTES.PROFILE_CONNECTORS); }}>Unlock your vault</Button> :
          <Button disabled={busy} onClick={() => void connect()}>{busy ? 'Connecting…' : 'Continue with Google'}</Button>}
      {message && <p role="status" className={calendar ? calendarPresentation.support : "text-sm"}>{message}</p>}
    </DialogContent>
  </Dialog>{transitionDialog}</>;
}
