"use client";

import { Mail } from "@/components/icons";
import { useRef } from "react";
import styles from "./mail-overview.module.css";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { MailActionButton } from "./mail-action-button";
import mailStyles from "./mail-workspace.module.css";

/** The existing Mail identity, reused in the connected-account card. */
function MailOverviewIcon() {
  return (
    <span
      aria-hidden="true"
      data-testid="mail-connected-account-icon"
      className={mailStyles.accountIcon}
    >
      <Mail className="size-5" />
    </span>
  );
}

export function MailConnectedAccount({
  busy = false,
  onReconnect,
  onDisconnect,
}: {
  busy?: boolean;
  onReconnect: () => void;
  onDisconnect: () => void;
}) {
  const openingConfirmation = useRef(false);
  return (
    <div className={mailStyles.account}>
      <div className="flex min-w-0 items-center gap-3.5">
        <MailOverviewIcon />
        <div>
          <h2 className={mailStyles.sectionTitle}>Mail</h2>
          <p className={`${mailStyles.support} flex items-center gap-1.5 text-emerald-700 dark:text-emerald-400`}>
            <span aria-hidden="true" className="size-2.5 rounded-full bg-emerald-500" />
            Connected
          </p>
        </div>
      </div>
      <DropdownMenu onOpenChange={(open) => {
        if (open) openingConfirmation.current = false;
      }}>
        <DropdownMenuTrigger asChild>
          <MailActionButton
            type="button"
            disabled={busy}
            className="min-h-11 shrink-0 bg-transparent px-2 text-sm font-medium text-[color:var(--app-accent)] outline-none focus-visible:rounded-md focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)] disabled:opacity-50"
          >
            Manage
          </MailActionButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          data-one-type-scale="16-14-12"
          align="end"
          sideOffset={8}
          collisionPadding={16}
          className={`${mailStyles.typography} ${mailStyles.portal} w-48`}
          onCloseAutoFocus={(event) => {
            // Let the confirmation dialog own focus after Disconnect.
            if (openingConfirmation.current) event.preventDefault();
          }}
        >
          <DropdownMenuItem className="min-h-11 px-3" disabled={busy} onSelect={onReconnect}>
            Reconnect
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            className="min-h-11 px-3"
            variant="destructive"
            disabled={busy}
            onSelect={() => {
              openingConfirmation.current = true;
              onDisconnect();
            }}
          >
            Disconnect
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

export type MailOverviewProps = {
  /** Opens the existing reviewed draft card for a new message. */
  onCompose: () => void;
};

/**
 * What is left of the old Mail tools on the shared Overview: Compose. The Recent mail list, the
 * Search field and the Updated and Refresh line were retired from the Overview (see
 * docs/ui-contracts/mail.md). Reading, searching and opening mail stay available to what needs
 * them: a card's evidence, replies, and Track a conversation.
 */
export function MailOverview({ onCompose }: MailOverviewProps) {
  return (
    <section aria-label="Mail overview" className={styles.overview}>
      <div className={styles.headerRow}>
        <MailActionButton type="button" onClick={onCompose}>
          Compose
        </MailActionButton>
      </div>
    </section>
  );
}
