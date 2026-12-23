"use client";

import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { DisconnectRowIcon, GmailAgentIcon, SyncRowIcon } from "@/components/icons/agents";

/** The Mail workspace retains connection, authorization and operation ownership. */
export function MailActionsGroup({
  connected,
  needsReauthentication,
  configured,
  busy,
  onConnect,
  onRefresh,
  onOpenMail,
  onDisconnect,
}: {
  connected: boolean;
  needsReauthentication: boolean;
  configured: boolean;
  busy: boolean;
  onConnect: () => void;
  onRefresh: () => void;
  onOpenMail: () => void;
  onDisconnect: () => void;
}) {
  return (
    <SettingsGroup title="Actions" rowSizing="uniform" testId="mail-actions-group">
      {connected ? null : (
        <SettingsRow icon={GmailAgentIcon} iconTone="capability"
          title={needsReauthentication ? "Reconnect Gmail" : "Connect Gmail"}
          description="Review Mail data use, then connect."
          disabled={busy || !configured} chevron onClick={onConnect} />
      )}
      <SettingsRow icon={SyncRowIcon} iconTone="capability" title="Refresh status"
        description="Re-check your Gmail connection and inbox details."
        disabled={busy} chevron onClick={onRefresh} />
      <SettingsRow icon={GmailAgentIcon} iconTone="capability" title="Open Mail"
        description="See your overview, inbox and follow-ups."
        chevron onClick={onOpenMail} />
      {connected ? (
        <SettingsRow icon={DisconnectRowIcon} iconTone="capability" title="Disconnect Gmail"
          description="Stop Mail access and delete Mail data kept by Hussh."
          tone="destructive" disabled={busy} chevron onClick={onDisconnect} />
      ) : null}
    </SettingsGroup>
  );
}
