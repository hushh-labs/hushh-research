"use client";

import { useState } from "react";
import { SHELL_PILL_TRIGGER_CLASSNAME } from "@/components/app-ui/shell-action-surface-base";
import { TopBarRouteAccessory } from "@/components/app-ui/top-bar-route-accessory";
import { Check, ChevronDown, Plus, SlidersHorizontal, Users } from "@/components/icons";
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { TaskDialogContent, TaskSurfaceBody, TaskSurfaceFooter } from "@hushh/morphy/ui/task-surfaces";
import { MAX_CALENDAR_ACCOUNTS, calendarMenuAccountLimit } from "@/lib/calendar/calendar-account-status";
import type { GoogleCalendarAccount, GoogleCalendarStatus } from "@/lib/services/google-calendar-service";
import styles from "@/components/gmail/mail-brief.module.css";
import mailStyles from "@/components/gmail/mail-workspace.module.css";
import own from "./calendar-account-switcher.module.css";
import { EmailIdentityMark } from "@/components/app-ui/email-identity-mark";
import { resolveEmailDomainBrand } from "@/lib/profile/email-domain-brands";
import { CalendarAccountLabel } from "./calendar-account-label";
import { CalendarPersonAvatar } from "./calendar-person-avatar";
import { verifiedCalendarAccountPhoto, type CalendarHusshPeople } from "@/lib/calendar/calendar-hussh-people";
import { ACCOUNT_DOTS, accountSlot } from "@/lib/calendar/calendar-timeline-model";
import { calendarAccountKind } from "@/lib/calendar/calendar-account-kind";
import type { CSSProperties } from "react";

const ALL = "all";
// One row grammar for every entry: a 34px icon, a text column that takes the width, an accessory on the right. All rows share one left padding.
const ROW = `${styles.accountRow} ${own.menuRow} min-h-[52px] rounded-[12px] px-2.5`;
const RADIO = `${ROW} [&>span:first-child]:hidden`;

export { calendarAccountKind };

type Manage = { onAddAccount: () => void; onDisconnect: (accountId: string) => void; onReconnect: (accountId: string) => void; busy: boolean };

/**
 * The Calendar account chip and menu, in the app's own top bar beside its profile avatar, placed and
 * styled exactly as Mail's mailbox chip. The bar names the screen and owns the avatar and the back
 * control, so Calendar adds none of its own. The menu says what it chooses ("Show schedule for"),
 * lists every account with the chosen one checked, then Add account, only while fewer than three accounts
 * are connected and the runtime really admits another (the menu never offers a fourth, though the backend
 * keeps its capacity of five and any account already connected stays listed), and Manage calendars, which
 * opens "Your calendars" to disconnect an account. A lapsed account is listed, and choosing it signs it in
 * again. Mail's header is not changed: this reuses its presentation only.
 */
export function CalendarAccountSwitcher({ accounts, value, onSelect, includeAll, status, disabled, manage, people }: {
  accounts: GoogleCalendarAccount[]; value: string; onSelect: (accountId: string) => void;
  /** The Schedule can show every connected calendar at once; a screen that needs one account cannot. */
  includeAll: boolean; status: GoogleCalendarStatus; disabled: boolean; manage: Manage; people?: CalendarHusshPeople;
}) {
  const [managing, setManaging] = useState(false);
  const usable = accounts.filter(account => account.connected);
  const lapsed = accounts.filter(account => !account.connected);
  const all = includeAll && accounts.length > 1 && value === ALL;
  const chosen = accounts.find(account => account.account_id === value) ?? (all ? null : usable[0] ?? null);
  const label = all ? "All calendars" : chosen?.google_email || (accounts.length === 1 ? accounts[0]!.google_email || "Google account" : accounts.length ? "Choose account" : "Calendar");
  const limit = calendarMenuAccountLimit(status);
  const canAdd = accounts.length < limit;
  // Said only for the real ceiling, never for an agent that has not listed its accounts.
  const atLimit = accounts.length >= limit && limit >= MAX_CALENDAR_ACCOUNTS;
  const busy = disabled || manage.busy;
  // The chosen row ends in a filled blue circle with a white tick.
  const checked = <span className={own.tick} role="img" aria-label="Selected"><Check aria-hidden size={12} strokeWidth={2.5} /></span>;
  const ids = accounts.map(account => account.account_id);
  const dotOf = (accountId: string) => ({ "--dot": ACCOUNT_DOTS[accountSlot(ids, accountId)] }) as CSSProperties;
  const accessory = (children: React.ReactNode) => <TopBarRouteAccessory>
    <div className={`flex min-w-0 items-center ${mailStyles.typography}`} data-testid="calendar-account-switcher" data-placement="top-bar">{children}</div>
  </TopBarRouteAccessory>;
  // Nothing is connected yet: the one thing to do is offered directly, as Mail does.
  if (!accounts.length) return canAdd ? accessory(<button type="button" className={SHELL_PILL_TRIGGER_CLASSNAME} disabled={busy} onClick={manage.onAddAccount}><Plus aria-hidden="true" className="size-4" /><span>Add account</span></button>) : null;
  // One connected account has nothing to choose between: the chip opens "Your calendars" directly.
  const single = accounts.length === 1;
  return <>
    {accessory(single ? <button type="button" className={`${SHELL_PILL_TRIGGER_CLASSNAME} ${own.pill}`} disabled={disabled} aria-haspopup="dialog" aria-label={`Your calendar, ${label}`} data-testid="calendar-account-chip" onClick={() => setManaging(true)}>
      <i className={own.pillDot} style={dotOf(accounts[0]!.account_id)} aria-hidden="true" />
      <CalendarAccountLabel key={label} label={label} className={own.pillLabel} />
    </button> : <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className={`${SHELL_PILL_TRIGGER_CLASSNAME} ${own.pill}`} disabled={disabled} aria-label={`${includeAll ? "Show schedule for" : "Manage accounts,"} ${label}`} data-testid="calendar-account-chip">
          {chosen ? <i className={own.pillDot} style={dotOf(chosen.account_id)} aria-hidden="true" /> : null}
          <CalendarAccountLabel key={label} label={label} className={own.pillLabel} />
          <ChevronDown aria-hidden="true" className="size-4 shrink-0" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={10} collisionPadding={16} className={`${mailStyles.typography} ${mailStyles.portal} ${styles.accountMenu} ${own.menu}`} data-one-type-scale="16-14-12">
        <DropdownMenuLabel className={own.menuLabel}>{includeAll ? "Show schedule for" : "Calendar account"}</DropdownMenuLabel>
        <DropdownMenuRadioGroup aria-label="Calendars" value={all ? ALL : chosen?.account_id ?? ""} onValueChange={onSelect}>
          {includeAll && accounts.length > 1 ? <DropdownMenuRadioItem value={ALL} disabled={disabled} className={RADIO}>
            <span className={own.slot} data-tone="all" aria-hidden="true"><Users size={16} strokeWidth={1.75} /></span>
            <span className={own.stack}><strong>All calendars</strong><small>{usable.length} accounts</small></span>
            {all ? <span className={`${styles.accountMeta} ${own.accessory}`}>{checked}</span> : null}
          </DropdownMenuRadioItem> : null}
          {usable.map(account => <DropdownMenuRadioItem key={account.account_id} value={account.account_id} disabled={disabled} className={RADIO}>
            <span className={own.slot} style={dotOf(account.account_id)}>
              {resolveEmailDomainBrand(account.google_email) ? <EmailIdentityMark email={account.google_email} size={22} /> :
                <CalendarPersonAvatar name={account.google_email || "Google account"} size="sm" source="hussh"
                photoUrl={people ? verifiedCalendarAccountPhoto(account, account.google_email || "", people) : null} />}
              <i className={own.status} aria-hidden="true" />
            </span>
            <span className={own.stack}><strong>{account.google_email || "Google account"}</strong><small>{calendarAccountKind(account.google_email)}</small></span>
            {!all && account.account_id === chosen?.account_id ? <span className={`${styles.accountMeta} ${own.accessory}`}>{checked}</span> : null}
          </DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
        {/* An account whose permission lapsed still counts toward the limit. Choosing it opens Google sign-in directly. */}
        {lapsed.map(account => <DropdownMenuItem key={account.account_id} disabled={busy} className={ROW} onSelect={() => manage.onReconnect(account.account_id)}>
          <span className={own.slot} style={dotOf(account.account_id)} data-lapsed="true" aria-hidden="true">{resolveEmailDomainBrand(account.google_email) ? <EmailIdentityMark email={account.google_email} size={22} /> : (account.google_email || "G").charAt(0).toUpperCase()}<i className={own.status} /></span>
          <span className={own.stack}><strong>{account.google_email || "Google account"}</strong><small>Reconnect needed</small></span>
          <span className={`${styles.accountMeta} ${own.accessory}`}><span className={styles.lapsedDot} aria-hidden="true" /><span className="sr-only">Reconnect needed</span></span>
        </DropdownMenuItem>)}
        <DropdownMenuSeparator className={styles.menuRule} />
        {canAdd ? <DropdownMenuItem disabled={busy} className={`${ROW} ${styles.addRow}`} onSelect={() => manage.onAddAccount()}>
          <span className={own.slot} data-tone="add" aria-hidden="true"><Plus size={16} strokeWidth={1.75} /></span>
          <span className={own.stack}><strong>Add account</strong></span>
          <span className={own.count} aria-hidden="true">{accounts.length}/{limit}</span>
        </DropdownMenuItem> : null}
        <DropdownMenuItem disabled={busy} className={`${ROW} ${own.link}`} onSelect={() => setManaging(true)}>
          <span className={own.slot} data-tone="add" aria-hidden="true"><SlidersHorizontal size={16} strokeWidth={1.75} /></span>
          <span className={own.stack}><strong>Manage calendars</strong></span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>)}
    <Dialog modal open={managing} onOpenChange={setManaging}>
      <TaskDialogContent size="form" className={`${own.dialog} ${mailStyles.typography} ${mailStyles.portal}`} data-one-type-scale="16-14-12" data-connect-type-scale="page">
        <DialogHeader className={own.dialogHead}>
          <DialogTitle>Your calendars</DialogTitle>
          <DialogDescription className="sr-only">Calendars connected to your account. Disconnect one to stop using it.</DialogDescription>
        </DialogHeader>
        <TaskSurfaceBody>
          <ul className={own.list}>
            {accounts.map(account => <li key={account.account_id} className={own.row}>
              <span className={own.badge} aria-hidden="true">{(calendarAccountKind(account.google_email).charAt(0) || "G").toUpperCase()}</span>
              <span className={own.stack}>
                <strong>{calendarAccountKind(account.google_email)}{account.account_id === "default" ? " · Primary" : ""}</strong>
                <small>{account.google_email || "Google account"}{account.connected ? "" : " · Reconnect needed"}</small>
              </span>
              <span>
                {!account.connected ? <button type="button" className={own.action} disabled={busy} onClick={() => { setManaging(false); manage.onReconnect(account.account_id); }}>Sign in</button> : null}
                <button type="button" className={`${own.action} ${own.destructive}`} disabled={busy} aria-label={`Disconnect ${account.google_email || "account"}`} onClick={() => { setManaging(false); manage.onDisconnect(account.account_id); }}>Disconnect</button>
              </span>
            </li>)}
          </ul>
        </TaskSurfaceBody>
        {canAdd ? <TaskSurfaceFooter className={own.foot}>
          <button type="button" className={own.action} disabled={busy} onClick={() => { setManaging(false); manage.onAddAccount(); }}>Add account</button>
        </TaskSurfaceFooter> : atLimit ? <TaskSurfaceFooter className={own.foot}>
          <p role="status" className={own.limit}>Calendar supports up to {limit} accounts. Disconnect one to add another.</p>
        </TaskSurfaceFooter> : null}
      </TaskDialogContent>
    </Dialog>
  </>;
}
