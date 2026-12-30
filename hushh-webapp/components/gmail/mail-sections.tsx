"use client";

import { useContext, useMemo, useRef, type ComponentProps, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { TopBarRouteExtension } from "@/components/app-ui/top-bar-route-extension";
import { TopShellTabs } from "@/components/app-ui/top-shell-tabs";
import { ArrowsInLineVertical, CalendarClock, CheckCircle2, ChevronDown, Clock, EyeOff, FileText, Inbox, Receipt, Search, Send, ShieldAlert, Star, Tag, Trash2 } from "@/components/icons";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { inboxMenu, mailTab, tabsAt, type MailSection, type MailPlace } from "@/lib/mail/mail-inbox-sections";
import { ROUTES } from "@/lib/navigation/routes";
import { areScheduledTasksAvailable } from "@/lib/services/pod-scheduled-tasks";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";
import { useIsMobile } from "@/hooks/use-mobile";
import { MailStill } from "./gmail-workspace-navigation";
import brief from "./mail-brief.module.css";
import { MailAddress, MenuSwitch, useMailboxMenu, type MailboxUnread } from "./mail-header";
import styles from "./mail-sections.module.css";
import { NativeMailReactOnly } from "./native-mail-workspace";
import workspace from "./mail-workspace.module.css";

const ICONS = { inbox: Inbox, starred: Star, receipts: Receipt, sent: Send, drafts: FileText, spam: ShieldAlert, trash: Trash2, label: Tag } satisfies Record<MailSection, typeof Inbox>;
const ROW = `${brief.accountRow} min-h-11 rounded-[var(--mail-radius-inner)] px-3 py-1 text-sm`;
/** What a number beside a name counts, for someone who only hears it. */
const COUNTED: Partial<Record<MailSection, string>> = { inbox: " unread" };

/** Overview, Inbox and Follow-ups, in the top bar. The Inbox tab names the list that is open under it. */
export function MailTabs({ value, name, onChange }: { value: MailPlace; /** What the open list is called, when that is a label of the owner's. */ name?: string; onChange?: (place: MailPlace) => void }) {
  // A long label of the owner's is written out in the banner under the tabs.
  const tabs = useMemo(() => tabsAt(value, name && name.length > 12 ? "Label" : name).map((tab) => ({ ...tab, href: ROUTES.GMAIL })), [value, name]);
  const still = useContext(MailStill);
  const bar = (
    <NativeMailReactOnly>
      <TopBarRouteExtension width="agent">
        <div className={workspace.navigation} data-top-chrome-collapse-consumer="">
          <TopShellTabs ariaLabel="Mail"
            tabSet={{ id: "gmail-workspace", label: "Mail", queryParam: null, activeValue: mailTab(value), tabs }}
            onValueChange={(next) => onChange?.(next as MailPlace)} />
        </div>
      </TopBarRouteExtension>
    </NativeMailReactOnly>
  );
  return still ? createPortal(bar, still.tabs) : bar;
}

/** Something about the rows that is on or off, and how to change that. */
export type MailRowSwitch = { on: boolean; onChange: (on: boolean) => void };
/** A number, or what is said instead when it is only a lower limit, such as "500+". */
type Counted = number | string | null;
/** The owner's own labels, and the one that is open. */
export type MailLabels = { list: readonly { name: string; count: number | null }[]; open: string | null; onOpen: (name: string) => void };
type MenuProps = {
  counts?: Partial<Record<MailSection, Counted>>;
  labels?: MailLabels;
  /** The menu was opened, so what it counts can be read. */
  onMenu?: () => void;
  unreadIn?: MailboxUnread;
  snoozed?: { count: number; onOpen: () => void };
  compact?: MailRowSwitch;
  /** Rows without the first words of the email. */
  hidden?: MailRowSwitch;
};

/** Which list is open, as its icon, and the others by name; then whose mail it is and how the list looks. The banner above says the name of the open one. */
function InboxMenu({ value, onChange, counts = {}, labels, onMenu, unreadIn, snoozed, compact, hidden }: {
  /** Null while a search over all mail is open, which belongs to no list. */
  value: MailSection | null;
  onChange?: (place: MailSection) => void;
} & MenuProps) {
  const all = useMailboxMenu(unreadIn);
  const mailboxes = all?.several ? all : null;
  const only = mailboxes?.narrowed ? mailboxes.label : null, onlyFull = only && mailboxes?.title;
  const Open = value ? ICONS[value] : Search;
  const label = inboxMenu.find((list) => list.value === value)?.label ?? (value === "label" ? labels?.open ?? "Label" : "Results");
  const trigger = useRef<HTMLButtonElement>(null);
  const row = (key: string, text: string, Icon: typeof Inbox, count: Counted | undefined, counted: string, open: boolean) => {
    const said = typeof count === "number" ? count.toLocaleString() : count;
    return (
      <DropdownMenuRadioItem key={key} value={key} aria-label={count ? `${text}, ${said}${counted}` : text}
        className={`${ROW} pl-3 [&>span:first-child]:hidden`}>
        <Icon aria-hidden="true" className="size-[18px] flex-none" />
        <span className={`${brief.accountEmail} flex-1`} title={text}>{text}</span>
        <span className={brief.accountMeta}>
          {count ? <b>{said}</b> : null}
          {open ? <CheckCircle2 aria-hidden="true" className="size-5 text-[color:var(--app-accent)]" /> : null}
        </span>
      </DropdownMenuRadioItem>
    );
  };
  const toggle = (text: string, Icon: typeof Inbox, { on, onChange: change }: MailRowSwitch) => (
    <DropdownMenuCheckboxItem checked={on} onSelect={(event) => event.preventDefault()} onCheckedChange={change} className={`${ROW} pl-3 [&>span:first-child]:hidden`}>
      <Icon aria-hidden="true" className="size-[18px]" />
      <span className={`${brief.accountEmail} flex-1`}>{text}</span>
      <MenuSwitch on={on} />
    </DropdownMenuCheckboxItem>
  );
  return (
    <DropdownMenu onOpenChange={(open) => { if (open) onMenu?.(); }}>
      <DropdownMenuTrigger asChild>
        <button ref={trigger} type="button" className={styles.menu} data-on={only ? "" : undefined} title={only ? `${label}, ${onlyFull}` : label}
          aria-label={`${only ? `${label}, ${onlyFull}` : label}. Choose a list`}><Open aria-hidden="true" />{only ? <MailAddress email={only} /> : null}<ChevronDown aria-hidden="true" /></button>
      </DropdownMenuTrigger>
      <DropdownMenuContent data-one-type-scale="16-14-12" align="start" sideOffset={6} collisionPadding={16}
        // The button is at the top of the page, so focusing it must not scroll the list away from where it was left.
        onCloseAutoFocus={(event) => { event.preventDefault(); trigger.current?.focus({ preventScroll: true }); }}
        className={`${workspace.typography} ${workspace.portal} ${brief.accountMenu} ${styles.choices}`}>
        <DropdownMenuRadioGroup aria-label="Lists" value={value ?? ""} onValueChange={(next) => onChange?.(next as MailSection)}>
          {inboxMenu.map(({ value: name, label: text }) => row(name, text, ICONS[name], counts[name], COUNTED[name] ?? "", name === value))}
        </DropdownMenuRadioGroup>
        {snoozed ? (
          <>
            <DropdownMenuSeparator className={brief.menuRule} />
            <DropdownMenuItem aria-label={snoozed.count ? `Snoozed, ${snoozed.count.toLocaleString()}` : "Snoozed"} onSelect={snoozed.onOpen} className={ROW}>
              <Clock aria-hidden="true" className="size-[18px]" />
              <span className={`${brief.accountEmail} flex-1`}>Snoozed</span>
              <span className={brief.accountMeta}>{snoozed.count ? <b>{snoozed.count.toLocaleString()}</b> : null}</span>
            </DropdownMenuItem>
          </>
        ) : null}
        {areScheduledTasksAvailable() && !snoozed ? <DropdownMenuSeparator className={brief.menuRule} /> : null}
        {areScheduledTasksAvailable() ? (
          <DropdownMenuItem onSelect={() => requestInternalAppNavigation({ href: ROUTES.ONE_TASKS, source: "tap" })} className={ROW}>
            <CalendarClock aria-hidden="true" className="size-[18px]" />
            <span className={`${brief.accountEmail} flex-1`}>Scheduled emails</span>
          </DropdownMenuItem>
        ) : null}
        {mailboxes ? <><DropdownMenuSeparator className={brief.menuRule} />{mailboxes.items}</> : null}
        {compact || hidden ? <DropdownMenuSeparator className={brief.menuRule} /> : null}
        {compact ? toggle("Compact view", ArrowsInLineVertical, compact) : null}
        {hidden ? toggle("Hide previews", EyeOff, hidden) : null}
        {/* Last, so nothing above moves when they arrive. */}
        {labels?.list.length ? (
          <>
            <DropdownMenuSeparator className={brief.menuRule} />
            <p aria-hidden="true" className={styles.heading}>Labels</p>
            <DropdownMenuRadioGroup aria-label="Labels" value={(value === "label" && labels.open) || ""} onValueChange={labels.onOpen}>
              {labels.list.map(({ name, count }) => row(name, name, Tag, count, "", value === "label" && name === labels.open))}
            </DropdownMenuRadioGroup>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The one row of controls under a list's title: which list and whose mail, search, what the list offers, Compose. On a phone
 * Compose floats near the thumb. Choosing emails takes the row over until it is done.
 */
export function MailControls({ value, onChange, unreadIn = {}, compose, tools, choosing, children, ...menu }: {
  /** Null while the results of a search are open. */
  value: MailSection | null;
  onChange?: (place: MailPlace) => void;
  compose?: ReactNode;
  tools?: ReactNode;
  choosing?: ReactNode;
  /** The search. */
  children?: ReactNode;
} & MenuProps) {
  const still = useContext(MailStill), phone = useIsMobile();
  const composing = compose ? <div className={styles.compose}>{compose}</div> : null;
  return (
    <div className={styles.controls}>
      {/* Kept while choosing, so the search holds what was typed. */}
      <div className={styles.row} hidden={Boolean(choosing)}>
        <InboxMenu value={value} onChange={onChange} unreadIn={unreadIn} {...menu} />
        <div className={styles.search}>{children}</div>
        {tools}
        {phone && still ? null : composing}
      </div>
      {choosing ? <div className={styles.row}>{choosing}</div> : null}
      {phone && still && !choosing ? createPortal(composing, still.compose) : null}
    </div>
  );
}

/** A named button in the row of controls. A phone has room for its name alone. */
export function MailControl({ label, icon: Icon, ...button }: { label: string; icon: typeof Inbox } & Omit<ComponentProps<"button">, "children">) {
  return <button type="button" {...button} className={styles.control}><Icon aria-hidden="true" /><span>{label}</span></button>;
}
