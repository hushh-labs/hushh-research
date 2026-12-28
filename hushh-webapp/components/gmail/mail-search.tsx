"use client";

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

import { ChevronLeft, Mail, Paperclip, Search, User, X } from "@/components/icons";
import { Drawer, DrawerContent, DrawerDescription, DrawerTitle } from "@/components/ui/drawer";
import { useIsMobile } from "@/hooks/use-mobile";
import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import { senderOf } from "@/lib/mail/mail-inbox-copy";
import type { InboxItem } from "@/lib/mail/mail-inbox-list";
import { formatMailTime } from "@/lib/mail/mail-overview-copy";
import { addressesOf, isFiltered, ME, type MailFilters } from "@/lib/mail/mail-filters";
import { isPlainSearch, mailSearchQuery, matchesFirst, searchLabel, searchWords, type MailPeople, type MailPerson, type MailSearch } from "@/lib/mail/mail-search-model";
import { useMailboxNames } from "@/lib/mail/use-mailbox-names";
import { MailInboxService } from "@/lib/services/mail-inbox-service";
import { cn } from "@/lib/utils";
import { Marked } from "./mail-marked";
import workspace from "./mail-workspace.module.css";
import styles from "./mail-search.module.css";

const PAUSE_MS = 250;
const SUGGESTED = 5;

type Found = { asked: string; items: InboxItem[]; failed: boolean; /** Mailboxes that could not be searched. */ missed: readonly string[] };
/** One tap narrows what is suggested, and the results after it. */
const QUICK: readonly { label: string; filter: MailFilters }[] = [
  { label: "Has attachment", filter: { attachment: true } }, { label: "Last 7 days", filter: { days: 7 } },
  { label: "From me", filter: { from: ME } }, { label: "Unread", filter: { unread: true } },
];

/**
 * The newest conversations for what is typed, once typing pauses. An answer to earlier letters is dropped,
 * and so is one from other mailboxes than those chosen now.
 */
function useFound(boxes: readonly FollowupMailbox[], input: { query: string; filters: MailFilters } | null): Found | null {
  const [found, setFound] = useState<Found | null>(null);
  const asked = input ? JSON.stringify({ input, boxes: boxes.map((box) => JSON.stringify([box.account, box.connection])).sort() }) : "";
  useEffect(() => {
    if (!asked) return;
    const { input } = JSON.parse(asked) as { input: { query: string; filters: MailFilters } };
    const controller = new AbortController();
    const { signal } = controller;
    const timer = window.setTimeout(() => {
      void Promise.allSettled(boxes.map(async (box) =>
        (await MailInboxService.page(box, { folder: "all", ...input }, signal)).items.map((row) => ({ ...row, box })),
      )).then((answers) => {
        if (signal.aborted) return;
        const items = answers.flatMap((answer) => (answer.status === "fulfilled" ? answer.value : []))
          .sort((a, b) => (Date.parse(b.received_at ?? "") || 0) - (Date.parse(a.received_at ?? "") || 0));
        const missed = boxes.filter((_, index) => answers[index]!.status === "rejected").map((box) => box.address);
        setFound({ asked, items, failed: missed.length === boxes.length, missed });
      });
    }, PAUSE_MS);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [boxes, asked]);
  return found?.asked === asked ? found : null;
}

type Option = { id: string; group: "people" | "mail" | "all"; content: ReactNode; label: string; run: () => void };

/**
 * The one search box of the Inbox. On a wide screen its suggestions open under it; on a phone it opens
 * over the whole screen. Choosing one hands the search to the Inbox, which lists it like any other mail.
 */
export function MailSearchBox({ boxes, people, search, opened, onOpenChange, onSearch, onOpenMail, onClear, onTyped }: {
  boxes: readonly FollowupMailbox[];
  people: MailPeople;
  /** The search whose results are on screen, or null for the Inbox itself. */
  search: MailSearch | null;
  opened: boolean;
  onOpenChange: (open: boolean) => void;
  onSearch: (search: MailSearch) => void;
  onOpenMail: (item: InboxItem) => void;
  onClear: () => void;
  /** What is typed and not searched yet, or null when the box says what is on screen. */
  onTyped?: (search: MailSearch | null) => void;
}) {
  const phone = useIsMobile();
  const { nameOf } = useMailboxNames();
  const [text, setText] = useState(() => (search ? searchLabel(search) : ""));
  const [filters, setFilters] = useState<MailFilters>(search?.filters ?? {});
  /** The highlighted option by its id, so one that arrives above it never takes its place. */
  const [active, setActive] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const field = useRef<HTMLButtonElement>(null);
  const prefix = useId();

  // What is on screen is what the box says, however the search was started or changed.
  const shown = search ? searchLabel(search) : "";
  const [followed, setFollowed] = useState<MailSearch | null>(search);
  if (search !== followed) {
    setFollowed(search);
    setText(shown);
    setFilters(search?.filters ?? {});
    setActive(null);
  }
  useEffect(() => { if (opened && !phone) input.current?.focus({ preventScroll: true }); }, [opened, phone]);

  const typed: MailSearch = { text, person: search?.person && text === shown ? search.person : null, filters };
  useEffect(() => {
    onTyped?.(text === shown ? null : { text, person: null, filters });
  }, [onTyped, text, shown, filters]);
  const matched = opened && !typed.person ? people.rows(text) : [];
  const query = mailSearchQuery(typed, matched);
  const asking = Boolean(query) || isFiltered(filters);
  const found = useFound(boxes, opened && asking ? { query, filters } : null);

  /** Closed without a search, so the box says what is on screen again. */
  const close = () => { onOpenChange(false); setText(shown); setFilters(search?.filters ?? {}); setActive(null); };
  const finish = (next: () => void) => {
    // On a phone the closed box shows no words, so none may wait in it.
    if (phone) close();
    else { setActive(null); onOpenChange(false); }
    if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur();
    next();
  };
  const all = () => { if (asking) finish(() => onSearch(typed)); };
  const suggested = matchesFirst(found?.items ?? [], text).slice(0, SUGGESTED);
  const nothing = Boolean(found && !found.items.length);
  const near = nothing && !typed.person ? people.near(text) : [];
  const spelled = nothing && isPlainSearch(typed) ? people.spelled(text).texts.filter((words) => !near.some(({ name }) => name.toLowerCase() === words.toLowerCase())) : [];
  const marked = searchWords(typed);
  const now = useMemo(() => (found ? new Date() : null), [found]);
  const options: Option[] = !opened || !asking ? [] : [
    ...[...matched, ...near].map((person: MailPerson): Option => ({
      id: person.address, group: "people", label: `${person.name}, ${addressesOf(person).join(", ")}`,
      run: () => finish(() => onSearch({ text: "", person, filters })),
      content: <><User aria-hidden="true" /><span className={styles.main}><b>{person.name}</b><small>{addressesOf(person).join(", ")}</small></span></>,
    })),
    ...spelled.map((words): Option => ({
      id: `spelled ${words}`, group: "people", label: words, run: () => finish(() => onSearch({ text: words, person: null, filters })),
      content: <><Search aria-hidden="true" /><span className={styles.main}><b>{words}</b></span></>,
    })),
    ...suggested.map((item): Option => {
      const time = formatMailTime(item.received_at, now ?? undefined);
      return {
        id: item.source, group: "mail", run: () => finish(() => onOpenMail(item)),
        label: [senderOf(item), item.subject || "No subject", time, item.has_attachment ? "has attachment" : null].filter(Boolean).join(", "),
        content: (
          <>
            <Mail aria-hidden="true" />
            <span className={styles.main}><b><Marked text={item.subject.trim() || "No subject"} words={marked} /></b><small><Marked text={senderOf(item)} words={marked} /></small></span>
            <span className={styles.when}>{item.has_attachment ? <Paperclip aria-hidden="true" /> : null}{time}</span>
          </>
        ),
      };
    }),
    {
      id: "all", group: "all", run: all, label: text.trim() ? `All results for ${text.trim()}` : "All matching emails",
      content: <><Search aria-hidden="true" /><span className={styles.main}><b>{text.trim() ? `All results for “${text.trim()}”` : "All matching emails"}</b></span></>,
    },
  ];
  const chosen = options.find((option) => option.id === active);
  const optionId = (option: Option) => `${prefix}option-${options.indexOf(option)}`;

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!opened) { onOpenChange(true); return; }
      const step = event.key === "ArrowDown" ? 1 : -1;
      // One place before the first option is the text itself.
      const at = chosen ? options.indexOf(chosen) : -1;
      setActive(options[(at + 1 + step + options.length + 1) % (options.length + 1) - 1]?.id ?? null);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (chosen) chosen.run();
      else all();
    } else if (event.key === "Escape" && !phone) {
      event.preventDefault();
      event.stopPropagation();
      if (opened) close();
      else if (search) onClear();
    }
  }

  const group = (name: Option["group"], label: string) => {
    const own = options.filter((option) => option.group === name);
    return own.length ? (
      <div role="group" aria-label={label} className={styles.group}>
        {name === "all" ? null : <p aria-hidden="true">{label}</p>}
        {own.map((option) => (
          <div key={option.id} id={optionId(option)} role="option" aria-selected={option === chosen} aria-label={option.label} className={styles.option}
            onMouseDown={(event) => event.preventDefault()} onClick={option.run}>
            {option.content}
          </div>
        ))}
      </div>
    ) : null;
  };
  const status = !asking ? "" : found?.failed ? "Couldn’t load suggestions." : !found ? "Searching…"
    : [
      found.missed.length ? `Couldn’t search ${found.missed.map(nameOf).join(" or ")}.` : "",
      nothing ? `No emails found.${isPlainSearch(typed) ? " Search looks for whole words." : ""}` : "",
    ].filter(Boolean).join(" ");
  const box = (
    <div className={styles.field}>
      <Search aria-hidden="true" />
      <input ref={input} type="text" inputMode="search" enterKeyHint="search" role="combobox" aria-label="Search mail" placeholder="Search mail"
        aria-expanded={opened} aria-controls={`${prefix}list`} aria-autocomplete="list" aria-activedescendant={chosen ? optionId(chosen) : undefined}
        autoComplete="off" autoCorrect="off" spellCheck={false} maxLength={200} value={text}
        onFocus={() => { if (!opened) onOpenChange(true); }}
        onClick={() => { if (!opened) onOpenChange(true); }}
        onChange={(event) => { setText(event.target.value); setActive(null); if (!opened) onOpenChange(true); }}
        onKeyDown={onKeyDown} />
      {text || search ? (
        <button type="button" aria-label="Clear search" onMouseDown={(event) => event.preventDefault()}
          onClick={() => { setText(""); setFilters({}); setActive(null); if (search && !phone) { onOpenChange(false); onClear(); } else input.current?.focus({ preventScroll: true }); }}>
          <X aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
  const suggestions = (
    <>
      <div role="group" aria-label="Search filters" className={styles.filters}>
        {QUICK.map(({ label, filter }) => {
          const [key, value] = Object.entries(filter)[0] as [keyof MailFilters, unknown];
          const on = key === "from" ? filters.from?.address === ME.address : filters[key] === value;
          return (
            <button key={label} type="button" aria-pressed={on} onMouseDown={(event) => event.preventDefault()}
              onClick={() => { setFilters(on ? { ...filters, [key]: undefined } : { ...filters, ...filter }); setActive(null); }}>{label}</button>
          );
        })}
      </div>
      <div id={`${prefix}list`} role="listbox" aria-label="Suggestions">
        {group("people", near.length || spelled.length ? "Did you mean" : "People")}
        {group("mail", "Emails")}
        {group("all", "All results")}
      </div>
      <p role="status" className={status ? styles.status : "sr-only"}>{status}</p>
    </>
  );

  if (phone) {
    return (
      <div className={styles.search}>
        <div className={cn(styles.field, styles.resting)}>
          <Search aria-hidden="true" />
          <button ref={field} type="button" className={styles.opener} aria-label={shown ? `Search mail, ${shown}` : "Search mail"} aria-haspopup="dialog" onClick={() => onOpenChange(true)}>
            {shown || <span>Search mail</span>}
          </button>
          {search ? <button type="button" aria-label="Clear search" onClick={onClear}><X aria-hidden="true" /></button> : null}
        </div>
        <Drawer open={opened} modal onOpenChange={(open) => { if (open) onOpenChange(true); else close(); }}>
          <DrawerContent respectNativePresentationRegions data-vaul-no-drag=""
            className={cn("h-[100dvh] max-h-[100dvh] rounded-none border-none bg-[color:var(--app-card-surface-default-solid)]", workspace.typography, workspace.portal)}
            onOpenAutoFocus={(event) => { event.preventDefault(); input.current?.focus({ preventScroll: true }); }}
            onCloseAutoFocus={(event) => { event.preventDefault(); field.current?.focus({ preventScroll: true }); }}>
            <DrawerTitle className="sr-only">Search mail</DrawerTitle>
            <DrawerDescription className="sr-only">Find people and emails</DrawerDescription>
            <div className={styles.sheet}>
              <div className={styles.top}>
                <button type="button" aria-label="Close search" onClick={close}><ChevronLeft aria-hidden="true" /></button>
                {box}
              </div>
              <div className={styles.scroll}>{suggestions}</div>
            </div>
          </DrawerContent>
        </Drawer>
      </div>
    );
  }
  return (
    <div className={styles.search} onBlur={(event) => {
      if (opened && !event.currentTarget.contains(event.relatedTarget)) { onOpenChange(false); setActive(null); }
    }}>
      {box}
      {opened ? <div className={styles.panel}>{suggestions}</div> : null}
    </div>
  );
}
