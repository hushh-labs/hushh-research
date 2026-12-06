"use client";

import { useEffect, useState, type ComponentProps, type ReactNode } from "react";
import { ApiService } from "@/lib/services/api-service";

import {
  snapshotVaultSessionEpoch,
  isVaultSessionEpochCurrent,
} from "@/lib/vault/session-epoch";

import { MailFollowupsWorkspace } from "./mail-followups-workspace";

/**
 * The tracked conversations of an owner whose agent is private. Anyone else, and anyone whose
 * hosting cannot be read yet, sees the Follow-ups list the page already has, with nothing added.
 */
export function MailFollowupsEntry({
  session,
  fallback,
}: {
  session: ComponentProps<typeof MailFollowupsWorkspace>["session"];
  fallback: ReactNode;
}) {
  const [isPrivate, setIsPrivate] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const epoch = snapshotVaultSessionEpoch();
    const current = () =>
      !controller.signal.aborted && isVaultSessionEpochCurrent(epoch);
    ApiService.getPersonalAgentStatusForRouting()
      .then(({ hostingMode }) => {
        if (current() && (hostingMode === "byoc" || hostingMode === "hussh_pods")) setIsPrivate(true);
      })
      .catch(() => {
        /* The list stays; a later check can still open the board. */
      });
    return () => controller.abort();
  }, [session.userId, session.vaultOwnerToken]);
  return isPrivate ? <MailFollowupsWorkspace session={session} /> : <>{fallback}</>;
}
