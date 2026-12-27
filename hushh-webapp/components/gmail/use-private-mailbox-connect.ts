"use client";

import { useCallback, useEffect, useState } from "react";

import type { MailAccountIntent } from "@/lib/one/connector-credential-seal";
import { requestGoogleConnectorPhoneHandoff } from "@/lib/one/google-connector-intent";
import {
  addAccountResult,
  connectGoogleConnector,
  connectRefusalMessage,
  signInWasCancelled,
  type GoogleConnectorConnectOptions,
} from "@/lib/one/google-native-connect";

type MailboxSession = { include: (accountId: string) => void; refresh: () => void };

export type PrivateMailboxConnectIntent = MailAccountIntent | { mode: "upgrade" };

export type PrivateMailboxConnectInput = {
  ownerId: string | null | undefined;
  vaultOwnerToken: string | null | undefined;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  /** False once the signed-in owner changed while Google was open. */
  isOwnerCurrent: (ownerId: string) => boolean;
  confirmTransition?: GoogleConnectorConnectOptions["confirmLegacyTransition"];
  session: MailboxSession | null | undefined;
  onUnlock: () => void;
};

const UNREACHABLE = "Mail could not be connected.";

/**
 * Add or reconnect a mailbox on the owner's private agent. A sign-in that adds
 * nothing says so in place and keeps the exact attempt, so Try again repeats
 * it: adding stays adding, reconnecting stays the same mailbox.
 */
export function usePrivateMailboxConnect(input: PrivateMailboxConnectInput) {
  const { ownerId, vaultOwnerToken, busy, setBusy, isOwnerCurrent, confirmTransition, session, onUnlock } = input;
  const [refusal, setRefusal] = useState<{ intent: PrivateMailboxConnectIntent; message: string } | null>(null);
  useEffect(() => { setRefusal(null); }, [ownerId]);

  const connect = useCallback(async (intent: PrivateMailboxConnectIntent) => {
    if (!ownerId || busy) return;
    if (!vaultOwnerToken) { onUnlock(); return; }
    const owner = ownerId;
    setRefusal(null);
    setBusy(true);
    try {
      const outcome = await connectGoogleConnector("gmail", {
        vaultOwnerCapability: vaultOwnerToken,
        ...(intent.mode === "upgrade" ? { upgradeCustody: true } : { mailAccount: intent }),
        confirmLegacyTransition: confirmTransition,
        isCurrent: () => isOwnerCurrent(owner),
      });
      if (!isOwnerCurrent(owner) || ("code" in outcome && signInWasCancelled(outcome.code))) return;
      if (intent.mode === "add") {
        const added = addAccountResult(outcome, "Mail");
        if (added.status === "added") {
          if (added.accountId) session?.include(added.accountId);
          session?.refresh();
        } else if (added.status === "handoff") {
          requestGoogleConnectorPhoneHandoff("gmail", undefined, false, true);
        } else {
          // Show the mailbox Google signed in again, and say that nothing was added.
          if (added.existingAccountId) session?.include(added.existingAccountId);
          setRefusal({ intent, message: added.message });
        }
        return;
      }
      if (outcome.ok) {
        if (outcome.accountId) session?.include(outcome.accountId);
        session?.refresh();
      } else if ("handoff" in outcome) {
        requestGoogleConnectorPhoneHandoff("gmail");
      } else {
        setRefusal({ intent, message: connectRefusalMessage(outcome.code, "Mail") });
      }
    } catch {
      if (isOwnerCurrent(owner)) setRefusal({ intent, message: UNREACHABLE });
    } finally {
      if (isOwnerCurrent(owner)) setBusy(false);
    }
  }, [busy, confirmTransition, isOwnerCurrent, onUnlock, ownerId, session, setBusy, vaultOwnerToken]);

  const retry = refusal ? () => { void connect(refusal.intent); } : null;
  return { connect, refusal: refusal?.message ?? null, retry };
}
