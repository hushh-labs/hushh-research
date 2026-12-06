'use client';

import { useCallback, useLayoutEffect, useRef } from 'react';
import { isVaultSessionEpochCurrent } from '@/lib/vault/session-epoch';
import type { GoogleConnectorTransitionReview } from '@/lib/one/google-native-connect';

/**
 * Compatibility hook for callers that previously mounted a blocking
 * "Replace Google access?" confirmation dialog. Legacy Google transitions now
 * proceed silently into Google's own per-connector OAuth consent screen while
 * preserving owner identity and vault-epoch freshness checks.
 */
export function useGoogleConnectorTransitionReview(ownerId: string | undefined, vaultEpoch: number) {
  const identity = useRef({ ownerId, vaultEpoch });
  useLayoutEffect(() => { identity.current = { ownerId, vaultEpoch }; }, [ownerId, vaultEpoch]);

  const confirmTransition = useCallback(
    (_review: GoogleConnectorTransitionReview, _presentation?: 'calendar'): Promise<boolean> => {
      const valid = Boolean(
        ownerId &&
          identity.current.ownerId === ownerId &&
          identity.current.vaultEpoch === vaultEpoch &&
          isVaultSessionEpochCurrent(vaultEpoch),
      );
      return Promise.resolve(valid);
    },
    [ownerId, vaultEpoch],
  );

  const noop = useCallback(() => undefined, []);

  return {
    confirmTransition,
    transitionDialog: null,
    transitionPending: false,
    cancelTransition: noop,
    review: null as GoogleConnectorTransitionReview | null,
    approveTransition: noop,
    cancelReview: noop,
  };
}
