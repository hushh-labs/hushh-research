"use client";

import { createContext, useContext, useMemo, useState, type ReactNode } from "react";

import { ChevronDown, Plus } from "@/components/icons";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Switch } from "@/components/ui/switch";
import styles from "./mail-brief.module.css";
import mailStyles from "./mail-workspace.module.css";

/** One mailbox the owner can switch on or off. A lapsed permission is listed, never silently skipped. */
export type MailHeaderAccount = { id: string; email: string; needsReconnect?: boolean };

export type MailHeaderProps = {
  busy?: boolean;
  /** Every connected mailbox. One alone needs no switch, so nothing is shown for it. */
  accounts: readonly MailHeaderAccount[];
  /** The mailboxes switched on. All of Mail shows these together. */
  shown: readonly string[];
  onShow?: (ids: readonly string[]) => void;
  /** Add account sits under the mailboxes, and only while another one still fits. */
  onAddAccount?: () => void;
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
type MailboxMenuState = { open: boolean; at?: { left: number; top: number; width: number; height: number } };
const MailboxMenuContext = createContext<{ open: boolean; show: (chip: HTMLElement) => void }>({ open: false, show: () => undefined });

/**
 * The mailboxes every place in Mail can switch between. It also holds the menu of the line under a heading: a switch
 * can start that whole place over, and the menu has to stay where it is.
 */
export function MailboxProvider({ value, children }: { value: MailHeaderProps | null; children: ReactNode }) {
  const [menu, setMenu] = useState<MailboxMenuState>({ open: false });
  const held = useMemo(() => ({
    open: menu.open,
    show: (chip: HTMLElement) => {
      const { left, top, width, height } = chip.getBoundingClientRect();
      setMenu({ open: true, at: { left, top, width, height } });
    },
  }), [menu.open]);
  return (
    <MailboxContext.Provider value={value}>
      <MailboxMenuContext.Provider value={held}>{children}</MailboxMenuContext.Provider>
      <MailboxMenu {...menu} onClose={() => setMenu(({ at }) => ({ open: false, at }))} />
    </MailboxContext.Provider>
  );
}

function MailboxMenu({ open, at, onClose }: MailboxMenuState & { onClose: () => void }) {
  const mailboxes = useMailboxMenu();
  if (!mailboxes) return null;
  return (
    <DropdownMenu open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      {/* Stands where the pressed line is, so the menu has a place even while that line is drawn again. */}
      <DropdownMenuTrigger asChild><span aria-hidden="true" className="pointer-events-none fixed" style={at} /></DropdownMenuTrigger>
      <DropdownMenuContent data-one-type-scale="16-14-12" aria-labelledby={undefined} aria-label="Mailboxes" align="start" sideOffset={6} collisionPadding={16}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const chips = [...document.querySelectorAll<HTMLElement>("[data-mailbox-chip]")];
          (chips.find((chip) => chip.getClientRects().length) ?? chips[0])?.focus({ preventScroll: true });
        }}
        className={`${mailStyles.typography} ${mailStyles.portal} ${styles.accountMenu}`}>
        {mailboxes.items}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** An address in one line. A long one is shortened before the @, so two at different companies never look the same. */
export function MailAddress({ email }: { email: string }) {
  const at = email.lastIndexOf("@");
  if (at < 1) return <span className={styles.address}><span>{email}</span></span>;
  return <span className={styles.address} title={email}><span data-long={at > 8 ? "" : undefined}>{email.slice(0, at)}</span><span>{email.slice(at)}</span></span>;
}

/** The knob of a menu row that is on or off. The row itself is what is pressed and announced. */
export const MenuSwitch = ({ on, locked }: { on: boolean; locked?: boolean }) => (
  <Switch checked={on} disabled={locked} tabIndex={-1} aria-hidden="true" className="pointer-events-none" />
);

/**
 * The mailboxes as switches in a menu, or null with fewer than two. Any of them can be on together, and one always is.
 * Mail follows each switch at once, and the menu stays open for the next one.
 */
export function useMailboxMenu(unread?: MailboxUnread): {
  /** Whose mail is on screen. */
  label: string;
  /** Whether a mailbox is left out. */
  narrowed: boolean;
  busy: boolean;
  items: ReactNode;
} | null {
  const props = useContext(MailboxContext);
  if (!props || props.accounts.length < 2) return null;
  const { busy = false, accounts, shown, onShow, onAddAccount, onReconnectAccount, maxAccounts = 3, counts } = props;
  const usable = accounts.filter((account) => !account.needsReconnect);
  const lapsed = accounts.filter((account) => account.needsReconnect);
  const narrowed = usable.some(({ id }) => !shown.includes(id));
  const label = !shown.length ? "Choose a mailbox" : !narrowed && shown.length > 1 ? "All mailboxes"
    : shown.length > 1 ? `${shown.length} mailboxes` : usable.find(({ id }) => id === shown[0])?.email ?? "Choose a mailbox";
  const note = (id: string) => {
    const count = unread ? unread[id] : counts?.[id];
    return !count ? null : unread ? `${count.toLocaleString()} unread` : count === 1 ? "1 needs you" : `${count.toLocaleString()} need you`;
  };
  const items = (
    <>
      <DropdownMenuGroup aria-label="Mailboxes">
        {usable.map(({ id, email }) => {
          const checked = shown.includes(id);
          const last = checked && shown.length === 1;
          const about = note(id);
          return (
            <DropdownMenuCheckboxItem key={id} checked={checked} disabled={busy} aria-disabled={last || undefined} data-testid="mail-account-option" aria-label={about ? `${email}, ${about}` : email}
              className={`${styles.accountRow} min-h-11 rounded-[var(--mail-radius-inner)] px-3 py-1 pl-3 text-sm [&>span:first-child]:hidden`}
              // The menu stays, so several can be switched in one go.
              onSelect={(event) => event.preventDefault()}
              onCheckedChange={(next) => { if (!last || next) onShow?.(usable.map((row) => row.id).filter((row) => (row === id ? next : shown.includes(row)))); }}>
              <span className={styles.mailboxName}><MailAddress email={email} />{about ? <small>{about}</small> : null}</span>
              <MenuSwitch on={checked} locked={last} />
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
        <MailAddress email={account.email} />
        <span className={styles.accountMeta}>
          <span className={styles.lapsedDot} aria-hidden="true" />
          <span className="sr-only">Sign-in needed</span>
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
  return { label, narrowed, busy, items };
}

/**
 * Whose mail this is, as a quiet line under a heading, for an owner with several mailboxes. Its menu has a switch for
 * each, then Add account while there is room. Disconnect is not here: each is disconnected by name from Manage mailboxes.
 */
export function MailboxSwitch() {
  const menu = useContext(MailboxMenuContext);
  const mailboxes = useMailboxMenu();
  if (!mailboxes) return null;
  return (
    <button type="button" className={styles.mailbox} disabled={mailboxes.busy} aria-haspopup="menu" aria-expanded={menu.open} aria-label={`Mailbox ${mailboxes.label}. Change`}
      data-mailbox-chip="" data-testid="mail-account-chip" onClick={(event) => menu.show(event.currentTarget)}>
      <span>{mailboxes.label}</span>
      <ChevronDown aria-hidden="true" />
    </button>
  );
}
