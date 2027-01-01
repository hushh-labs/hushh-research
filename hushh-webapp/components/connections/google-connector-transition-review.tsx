'use client';

import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { ConnectorConfirm } from '@/components/agent/connector-confirm';
import { isVaultSessionEpochCurrent } from '@/lib/vault/session-epoch';
import type { GoogleConnectorTransitionReview } from '@/lib/one/google-native-connect';

const LABELS = { gmail: 'Gmail', calendar: 'Google Calendar', drive: 'Google Drive', contacts: 'Google Contacts' } as const;

type Request = {
  id: string;
  ownerId: string;
  vaultEpoch: number;
  review: GoogleConnectorTransitionReview;
  resolve: (approved: boolean) => void;
};

/** Revocation happens before Google's sign-in. Only the current review can authorize it. */
export function useGoogleConnectorTransitionReview(ownerId: string | undefined, vaultEpoch: number) {
  const identity = useRef<{ ownerId?: string; vaultEpoch: number } | null>(null);
  const pending = useRef<Request | null>(null);
  const [request, setRequest] = useState<Request | null>(null);

  const settle = useCallback((expected: Request | null, approved: boolean) => {
    if (!expected || pending.current !== expected) return;
    pending.current = null;
    setRequest(null);
    expected.resolve(approved && identity.current?.ownerId === expected.ownerId &&
      identity.current.vaultEpoch === expected.vaultEpoch && isVaultSessionEpochCurrent(expected.vaultEpoch));
  }, []);
  const cancelTransition = useCallback(() => settle(pending.current, false), [settle]);
  useLayoutEffect(() => {
    identity.current = { ownerId, vaultEpoch };
    return () => {
      identity.current = null;
      cancelTransition();
    };
  }, [ownerId, vaultEpoch, cancelTransition]);

  const confirmTransition = useCallback((review: GoogleConnectorTransitionReview, _presentation?: 'calendar'): Promise<boolean> => {
    if (!ownerId || identity.current?.ownerId !== ownerId || identity.current.vaultEpoch !== vaultEpoch ||
        !isVaultSessionEpochCurrent(vaultEpoch) || pending.current) return Promise.resolve(false);
    return new Promise(resolve => {
      const next = { id: crypto.randomUUID(), ownerId, vaultEpoch, review, resolve };
      pending.current = next;
      setRequest(next);
    });
  }, [ownerId, vaultEpoch]);

  // The native settings page and the web overlay share the same single-use decision.
  const transitionPending = request !== null && request.ownerId === ownerId && request.vaultEpoch === vaultEpoch;
  if (!transitionPending) {
    return { confirmTransition, transitionDialog: null, transitionPending, cancelTransition, confirmation: null };
  }
  const confirmation = {
    reviewId: request.id,
    title: 'Replace Google access?',
    description: `This disconnects ${request.review.services.map(service => LABELS[service]).join(', ')} from One before you sign in. Other Google connections on the same account may also need a new sign-in. Cancelling the next step won’t restore access.`,
    action: 'Replace access',
    busy: false,
    confirm: () => settle(request, true),
    cancel: () => settle(request, false),
  };
  const transitionDialog = (
    <ConnectorConfirm target={confirmation} busy={confirmation.busy} onConfirm={confirmation.confirm} onCancel={confirmation.cancel} />
  );
  return { confirmTransition, transitionDialog, transitionPending, cancelTransition, confirmation };
}
