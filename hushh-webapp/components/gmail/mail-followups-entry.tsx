"use client";

import { useEffect, useState, type ComponentProps } from "react";
import { ApiService } from "@/lib/services/api-service";

import {
  snapshotVaultSessionEpoch,
  isVaultSessionEpochCurrent,
} from "@/lib/vault/session-epoch";

import { MailFollowupsWorkspace } from "./mail-followups-workspace";

import { MailActionButton } from "./mail-action-button";
import { MailPrivateAgentNotice } from "./mail-private-agent-notice";

export function MailFollowupsEntry(
  props: ComponentProps<typeof MailFollowupsWorkspace>,
) {
  const { session, onBack } = props;
  const [placement, setPlacement] = useState<"private" | "shared" | "error">();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const epoch = snapshotVaultSessionEpoch();
    const current = () =>
      !controller.signal.aborted && isVaultSessionEpochCurrent(epoch);
    // A board that is already open stays open while its hosting is checked again.
    setPlacement((known) => (known === "private" ? known : undefined));

    async function load() {
      const { hostingMode } =
        await ApiService.getPersonalAgentStatusForRouting();
      if (!current()) return;
      if (hostingMode === "byoc" || hostingMode === "hussh_pods") {
        setPlacement("private");
        return;
      }
      if (hostingMode !== "shared") throw new Error("Unknown mailbox hosting.");
      setPlacement("shared");
    }
    void load().catch(() => {
      if (current()) setPlacement((known) => (known === "private" ? known : "error"));
    });
    return () => controller.abort();
  }, [session.userId, session.vaultOwnerToken, attempt]);
  if (placement === "private") return <MailFollowupsWorkspace {...props} />;

  return (
    <>
      <MailActionButton onClick={onBack}>Back to Mail</MailActionButton>
      {placement === "shared" ? (
        <MailPrivateAgentNotice scope="followups" />
      ) : (
        <p role="status">{placement === "error" ? "Couldn’t reach Mail." : "Loading…"}</p>
      )}
      {placement === "error" && (
        <MailActionButton onClick={() => setAttempt((n) => n + 1)}>Try again</MailActionButton>
      )}
    </>
  );
}
