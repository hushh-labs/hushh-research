"use client";

import { createContext, useContext, useRef, type ReactNode } from "react";

import { SHELL_PILL_TRIGGER_CLASSNAME } from "@/components/app-ui/shell-action-surface-base";
import { TopBarRouteAccessory } from "@/components/app-ui/top-bar-route-accessory";
import { ChevronDown, Plus, SlidersHorizontal } from "@/components/icons";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Switch } from "@/components/ui/switch";
import { useMailboxNames } from "@/lib/mail/use-mailbox-names";
import styles from "./mail-brief.module.css";
import mailStyles from "./mail-workspace.module.css";

/** One mailbox the owner can switch on or off. A lapsed permission is listed, never silently skipped. */
export type MailHeaderAccount = { id: string; email: string; needsReconnect?: boolean };

export type MailHeaderProps = {
  busy?: boolean;
  /** Every connected mailbox. */
  accounts: readonly MailHeaderAccount[];
  /** The mailboxes switched on. All of Mail shows these together. */
  shown: readonly string[];
  /** Mailboxes the owner chose that cannot be read right now. */
  unavailable?: readonly string[];
  onShow?: (ids: readonly string[]) => void;
  /** Add account sits under the mailboxes, and only while another one still fits. */
  onAddAccount?: () => void;
  /** Opens the list of connected mailboxes, where each is signed in or disconnected by name. */
  onManage?: () => void;
  /** Choosing a listed mailbox whose permission lapsed signs it in again, with no extra step. */
  onReconnectAccount?: (id: string) => void;
  /** How many mailboxes the owner may connect. Add account disappears at this many. */
  maxAccounts?: number;
  /** What needs the owner in each mailbox One has already read, by mailbox id. */
  counts?: Readonly<Record<string, number>>;
};

/** Unread emails by mailbox id. One that is not known has no number. */
export type MailboxUnread = Readonly<Record<string, number | null | undefined>>;

const MailboxContext = createContext<MailHeaderProps | null>(null);
/** The mailboxes every place in Mail can switch between. */
export const MailboxProvider = MailboxContext.Provider;

/** An address in one line. A long one is shortened before the @, so two at different companies never look the same. */
export function MailAddress({ email }: { email: string }) {
  const at = email.lastIndexOf("@");
  if (at < 1) return <span className={styles.address}><span>{email}</span></span>;
  return <span className={styles.address} title={email}><span data-long={at > 8 ? "" : undefined}>{email.slice(0, at)}</span><span>{email.slice(at)}</span></span>;
}

/** A mailbox in a menu: its name and what is to be said about it, then its address. */
const MailboxRow = ({ name, email, about }: { name: string; email: string; about: string | null }) => (
  <span className={styles.mailboxName}>
    <span className={styles.mailboxLine}><span>{name}</span>{about ? <small>{about}</small> : null}</span>
    {name === email ? null : <MailAddress email={email} />}
  </span>
);

/** The knob of a menu row that is on or off. The row itself is what is pressed and announced. */
export const MenuSwitch = ({ on, locked }: { on: boolean; locked?: boolean }) => (
  <Switch checked={on} disabled={locked} tabIndex={-1} aria-hidden="true" className="pointer-events-none" />
);

/**
 * The mailboxes as switches in a menu, or null with none. Any of them can be on together, and one always is.
 * Mail follows each switch at once, and the menu stays open for the next one.
 */
export function useMailboxMenu(unread?: MailboxUnread): {
  /** Whose mail is on screen, by name. */
  label: string;
  /** The same with the addresses. */
  title: string;
  /** Whether a mailbox is left out. */
  narrowed: boolean;
  /** Whether there is more than one to switch between. */
  several: boolean;
  busy: boolean;
  items: ReactNode;
} | null {
  const props = useContext(MailboxContext);
  const { nameOf } = useMailboxNames();
  if (!props?.accounts.length) return null;
  const { busy = false, accounts, shown, unavailable = [], onShow, onAddAccount, onReconnectAccount, maxAccounts = 3, counts } = props;
  const usable = accounts.filter((account) => !account.needsReconnect);
  const lapsed = accounts.filter((account) => account.needsReconnect);
  const narrowed = usable.some(({ id }) => !shown.includes(id));
  // With nothing readable on, the menu still names the mailbox the owner chose.
  const named = shown.length ? shown : unavailable;
  const all = !narrowed && shown.length > 1 && !unavailable.length;
  const on = accounts.length === 1 ? [accounts[0]!.email] : all ? [] : accounts.filter(({ id }) => named.includes(id)).map(({ email }) => email);
  // One or two are named. More would not fit beside the profile picture.
  const label = all ? "All mailboxes" : !on.length ? "Choose a mailbox" : on.length > 2 ? `${on.length} mailboxes` : on.map(nameOf).join(", ");
  const title = on.length ? on.map((email) => (nameOf(email) === email ? email : `${nameOf(email)} (${email})`)).join(", ") : label;
  const note = (id: string) => {
    const count = unread ? unread[id] : counts?.[id];
    return !count ? null : unread ? `${count.toLocaleString()} unread` : count === 1 ? "1 needs you" : `${count.toLocaleString()} need you`;
  };
  const items = (
    <>
      <DropdownMenuGroup aria-label="Mailboxes">
        {accounts.length > 1 ? <DropdownMenuLabel className={styles.menuLabel}>Show mail from</DropdownMenuLabel> : null}
        {usable.map(({ id, email }) => {
          const checked = shown.includes(id);
          const last = checked && shown.length === 1;
          const about = note(id);
          const name = nameOf(email);
          return (
            <DropdownMenuCheckboxItem key={id} checked={checked} disabled={busy} aria-disabled={last || undefined} data-testid="mail-account-option" aria-label={[...new Set([name, email, about])].filter(Boolean).join(", ")}
              className={`${styles.accountRow} min-h-11 rounded-[var(--mail-radius-inner)] px-3 py-1 pl-3 text-sm [&>span:first-child]:hidden`}
              // The menu stays, so several can be switched in one go.
              onSelect={(event) => event.preventDefault()}
              onCheckedChange={(next) => { if (!last || next) onShow?.(usable.map((row) => row.id).filter((row) => (row === id ? next : shown.includes(row)))); }}>
              <MailboxRow name={name} email={email} about={about} />
              {accounts.length > 1 ? <MenuSwitch on={checked} locked={last} /> : null}
            </DropdownMenuCheckboxItem>
          );
        })}
      </DropdownMenuGroup>
    {/* A mailbox whose permission lapsed still counts toward the three. Choosing it opens Google sign-in directly. */}
    {lapsed.map((account) => (
      <DropdownMenuItem
        key={account.id}
        disabled={busy}
        className={`${styles.accountRow} min-h-11 rounded-[var(--mail-radius-inner)] px-3 py-1 text-sm`}
        onSelect={() => onReconnectAccount?.(account.id)}
        data-testid="mail-account-lapsed"
      >
        <MailboxRow name={nameOf(account.email)} email={account.email} about="Needs sign-in" />
        <span className={styles.accountMeta}>
          <span className={styles.lapsedDot} aria-hidden="true" />
        </span>
      </DropdownMenuItem>
    ))}
    {onAddAccount && accounts.length < maxAccounts ? (
        <DropdownMenuItem
          disabled={busy}
          className={`${styles.accountRow} ${styles.addRow} min-h-11 rounded-[var(--mail-radius-inner)] px-3 py-1 text-sm`}
          onSelect={() => onAddAccount()}
          data-testid="mail-add-account"
        >
          <span className={styles.addIcon} aria-hidden="true">
            <Plus className="size-4" />
          </span>
          <span>Add account</span>
        </DropdownMenuItem>
    ) : null}
    </>
  );
  return { label, title, narrowed, several: accounts.length > 1, busy, items };
}

/**
 * Whose mail this is, beside the profile picture on every Mail tab, where Calendar has its account. Its menu has a switch for
 * each mailbox, then Add account while there is room, then Manage mailboxes, where each is disconnected by name.
 */
export function MailboxSwitch() {
  const mailboxes = useMailboxMenu();
  const onManage = useContext(MailboxContext)?.onManage;
  const managing = useRef(false);
  if (!mailboxes) return null;
  return (
    <TopBarRouteAccessory>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" className={`${SHELL_PILL_TRIGGER_CLASSNAME} ${mailStyles.typography} ${styles.mailbox}`} disabled={mailboxes.busy}
            title={mailboxes.title} aria-label={`Mailbox ${mailboxes.title}. Change`} data-testid="mail-account-chip">
            <MailAddress email={mailboxes.label} />
            <ChevronDown aria-hidden="true" className="size-4 shrink-0" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent data-one-type-scale="16-14-12" aria-labelledby={undefined} aria-label="Mailboxes" align="end" sideOffset={10} collisionPadding={16}
          className={`${mailStyles.typography} ${mailStyles.portal} ${styles.accountMenu}`}
          // The menu gives focus back to its button first, so closing the list later returns there too.
          onCloseAutoFocus={() => { if (managing.current) { managing.current = false; window.setTimeout(() => onManage?.(), 0); } }}>
          {mailboxes.items}
          {onManage ? (
            <DropdownMenuItem className={`${styles.accountRow} ${styles.addRow} min-h-11 rounded-[var(--mail-radius-inner)] px-3 py-1 text-sm`}
              onSelect={() => { managing.current = true; }} data-testid="mail-manage-mailboxes">
              <span className={styles.addIcon} aria-hidden="true"><SlidersHorizontal className="size-4" /></span>
              <span>Manage mailboxes</span>
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </TopBarRouteAccessory>
  );
}
