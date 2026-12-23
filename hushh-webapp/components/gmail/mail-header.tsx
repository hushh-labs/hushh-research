"use client";

import { createContext, useContext } from "react";

import { AtSign, CheckCircle2, ChevronDown, Plus } from "@/components/icons";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import styles from "./mail-brief.module.css";
import controls from "./mail-sections.module.css";
import mailStyles from "./mail-workspace.module.css";

/** One mailbox the owner can switch to. A lapsed permission is listed, never silently skipped. */
export type MailHeaderAccount = { id: string; email: string; needsReconnect?: boolean };

export type MailHeaderProps = {
  email: string | null;
  busy?: boolean;
  /** Every connected mailbox. One alone needs no switch, so nothing is shown for it. */
  accounts: readonly MailHeaderAccount[];
  selectedId?: string | null;
  /** With several readable mailboxes, the menu leads with All mailboxes (`selectedId` "all"): every mailbox read together. */
  allMail?: { count?: number };
  onChoose?: (id: string) => void;
  /** Add account sits at the bottom of the menu, and only while another mailbox still fits. */
  onAddAccount?: () => void;
  /** Choosing a listed mailbox whose permission lapsed signs it in again, with no extra step. */
  onReconnectAccount?: (id: string) => void;
  /** How many mailboxes the owner may connect. Add account disappears at this many. */
  maxAccounts?: number;
  /** What needs the owner in each mailbox One has already read, by mailbox id. */
  counts?: Readonly<Record<string, number>>;
};

/** Unread emails by mailbox id. One that is not known has no number, and leaves the sum without one. */
export type MailboxUnread = Readonly<Record<string, number | null | undefined>>;

const countBadge = (count: number | null | undefined) =>
  typeof count === "number" && count > 0 ? (
    <span className={styles.count} aria-hidden="true" data-testid="mail-attention-count">
      {count.toLocaleString()}
    </span>
  ) : null;

const MailboxContext = createContext<MailHeaderProps | null>(null);
/** The mailboxes every place in Mail can switch between. */
export const MailboxProvider = MailboxContext.Provider;

/** The mailboxes as menu rows, or null with fewer than two: one alone needs no switch. Beside a list they count what is unread in it. */
function useMailboxItems(unread?: MailboxUnread) {
  const props = useContext(MailboxContext);
  if (!props || props.accounts.length < 2) return null;
  const { busy = false, accounts, selectedId = null, allMail, onChoose, onAddAccount, onReconnectAccount, maxAccounts = 3 } = props;
  const counts = unread ?? props.counts;
  const unreadOf = (count?: number | null) => (unread && count ? <span className="sr-only">, {count.toLocaleString()} unread</span> : null);
  const canAdd = Boolean(onAddAccount) && accounts.length < maxAccounts;
  const usable = accounts.filter((account) => !account.needsReconnect);
  const lapsed = accounts.filter((account) => account.needsReconnect);
  const all = unread ? usable.reduce<number | null>((sum, { id }) => (sum === null || unread[id] == null ? null : sum + unread[id]), 0) : allMail?.count;
  return (
    <>
    <DropdownMenuRadioGroup aria-label="Mailboxes" value={selectedId ?? ""} onValueChange={(id) => onChoose?.(id)}>
      {allMail ? (
        <DropdownMenuRadioItem
          value="all"
          disabled={busy}
          className={`${styles.accountRow} min-h-12 rounded-[var(--mail-radius-inner)] px-3.5 pl-3.5 text-sm [&>span:first-child]:hidden`}
          data-testid="mail-account-all"
        >
          <span className={styles.accountEmail}>All mailboxes{unreadOf(all)}</span>
          <span className={styles.accountMeta}>
            {selectedId === "all" ? (
              <CheckCircle2 aria-label="Selected" className="size-5 text-[color:var(--app-accent)]" />
            ) : null}
            {countBadge(all)}
          </span>
        </DropdownMenuRadioItem>
      ) : null}
      {usable.map((account) => (
        <DropdownMenuRadioItem
          key={account.id}
          value={account.id}
          disabled={busy}
          className={`${styles.accountRow} min-h-12 rounded-[var(--mail-radius-inner)] px-3.5 pl-3.5 text-sm [&>span:first-child]:hidden`}
          data-testid="mail-account-option"
        >
          <span className={styles.accountEmail}>{account.email}{unreadOf(unread?.[account.id])}</span>
          <span className={styles.accountMeta}>
            {account.id === selectedId ? (
              <CheckCircle2 aria-label="Selected" className="size-5 text-[color:var(--app-accent)]" />
            ) : null}
            {countBadge(counts?.[account.id])}
          </span>
        </DropdownMenuRadioItem>
      ))}
    </DropdownMenuRadioGroup>
    {/* A mailbox whose permission lapsed still counts toward the three. Choosing it opens Google sign-in directly. */}
    {lapsed.map((account) => (
      <DropdownMenuItem
        key={account.id}
        disabled={busy}
        className={`${styles.accountRow} min-h-12 rounded-[var(--mail-radius-inner)] px-3.5 text-sm`}
        onSelect={() => onReconnectAccount?.(account.id)}
        data-testid="mail-account-lapsed"
      >
        <span className={styles.accountEmail}>{account.email}</span>
        <span className={styles.accountMeta}>
          <span className={styles.lapsedDot} aria-hidden="true" />
          <span className="sr-only">Sign-in needed</span>
        </span>
      </DropdownMenuItem>
    ))}
    {canAdd ? (
      <>
        <DropdownMenuSeparator className={styles.menuRule} />
        <DropdownMenuItem
          disabled={busy}
          className={`${styles.accountRow} ${styles.addRow} min-h-12 rounded-[var(--mail-radius-inner)] px-3.5 text-sm`}
          onSelect={() => onAddAccount?.()}
          data-testid="mail-add-account"
        >
          <span className={styles.addIcon} aria-hidden="true">
            <Plus className="size-4" />
          </span>
          <span>Add account</span>
        </DropdownMenuItem>
      </>
    ) : null}
    </>
  );
}

/**
 * Whose mail this is, as a quiet line under a heading, for an owner with several mailboxes. Its menu lists them (the
 * chosen one checked, each with what needs them), then Add account while there is room. Disconnect is not here: a menu
 * row cannot say which one it would remove, so each is disconnected by name from Manage mailboxes.
 */
export function MailboxSwitch({ filter }: {
  /** Among the controls of a list, with what is unread in each mailbox. It stands out once it narrows the list. */
  filter?: { unread: MailboxUnread };
}) {
  const props = useContext(MailboxContext);
  const items = useMailboxItems(filter?.unread);
  if (!props || !items) return null;
  const label = props.email ?? "Choose a mailbox";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className={filter ? `${controls.menu} ${controls.mailbox}` : styles.mailbox} title={filter ? label : undefined} data-on={filter && props.selectedId !== "all" ? "" : undefined} disabled={props.busy} aria-label={`Mailbox ${label}. Change`} data-testid="mail-account-chip">
          {filter ? <AtSign aria-hidden="true" /> : null}
          <span>{label}</span>
          <ChevronDown aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent data-one-type-scale="16-14-12" align="start" sideOffset={6} collisionPadding={16}
        className={`${mailStyles.typography} ${mailStyles.portal} ${styles.accountMenu}`}>
        {items}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Whether there is more than one mailbox to choose from. */
export const useSeveralMailboxes = () => (useContext(MailboxContext)?.accounts.length ?? 0) > 1;
