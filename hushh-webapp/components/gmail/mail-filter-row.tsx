"use client";

import { useState, type ReactNode } from "react";

import { Check, ChevronDown } from "@/components/icons";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { isFiltered, mailTimes, ME, typedPerson, type MailFilterKey, type MailFilterPerson, type MailFilters } from "@/lib/mail/mail-filters";
import type { MailPeople } from "@/lib/mail/mail-search-model";
import workspace from "./mail-workspace.module.css";
import styles from "./mail-search.module.css";

/** Narrows a list to one person: someone in mail already read, or any name or address typed. */
function PersonFilter({ word, value, people, onChange }: {
  word: "To" | "From";
  value?: MailFilterPerson;
  people: MailPeople;
  onChange: (person?: MailFilterPerson) => void;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const typed = typedPerson(text);
  const show = (next: boolean) => { setOpen(next); setText(""); };
  const pick = (person?: MailFilterPerson) => { show(false); onChange(person); };
  return (
    <Popover open={open} onOpenChange={show}>
      <PopoverTrigger asChild>
        <button type="button" data-on={value ? "" : undefined} aria-label={value ? `${word} ${value.name}. Change` : word}>
          <span>{value ? `${word} ${value.name}` : word}</span><ChevronDown aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={6} collisionPadding={16} swipeToDismiss={false} aria-label={word}
        className={`${workspace.typography} ${workspace.portal} ${styles.choose}`}>
        <form onSubmit={(event) => { event.preventDefault(); if (typed) pick(typed); }}>
          <input type="text" aria-label="Name or email address" placeholder="Name or email address" autoComplete="off" autoCorrect="off" spellCheck={false}
            enterKeyHint="done" maxLength={160} value={text} onChange={(event) => setText(event.target.value)} />
        </form>
        {value && !text ? <button type="button" className={styles.option} onClick={() => pick()}>Anyone</button> : null}
        {word === "From" && !text ? <button type="button" className={styles.option} onClick={() => pick(ME)}>Me</button> : null}
        {people.match(text).map((person) => (
          <button key={person.address} type="button" className={styles.option} onClick={() => pick(person)}>
            <span className={styles.main}><b>{person.name}</b><small>{person.address}</small></span>
          </button>
        ))}
        {typed ? <button type="button" className={styles.option} onClick={() => pick(typed)}>{word} “{typed.name}”</button> : null}
      </PopoverContent>
    </Popover>
  );
}

/** What narrows the list on screen. One press clears it all. */
export function MailFilterRow({ mailbox, offered, filters, people, onChange }: {
  /** Whose mail is listed, when there are several mailboxes. Clear leaves it as it is. */
  mailbox?: ReactNode;
  offered: readonly MailFilterKey[];
  filters: MailFilters;
  people: MailPeople;
  onChange: (filters: MailFilters) => void;
}) {
  const time = mailTimes.find(({ days }) => days === filters.days);
  const toggle = (key: "attachment" | "unread", label: string) => (
    <button key={key} type="button" aria-pressed={Boolean(filters[key])} onClick={() => onChange({ ...filters, [key]: !filters[key] })}>{label}</button>
  );
  return (
    <div role="group" aria-label="Filters" className={styles.filters}>
      {mailbox}
      {offered.map((key) => {
        if (key === "attachment") return toggle(key, "Has attachment");
        if (key === "unread") return toggle(key, "Unread");
        if (key !== "days") return (
          <PersonFilter key={key} word={key === "to" ? "To" : "From"} value={filters[key]} people={people} onChange={(person) => onChange({ ...filters, [key]: person })} />
        );
        return (
          <DropdownMenu key={key}>
            <DropdownMenuTrigger asChild>
              <button type="button" data-on={time ? "" : undefined} aria-label={`${time?.label ?? "Any time"}. Change`}>
                {/* As wide as its longest choice, so the filters beside it stay where they are. */}
                <span className={styles.time}><span>{time?.label ?? "Any time"}</span><span aria-hidden="true">Last 30 days</span></span><ChevronDown aria-hidden="true" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" sideOffset={6} className={`${workspace.typography} ${workspace.portal} ${styles.times}`}>
              {[{ days: undefined, label: "Any time" }, ...mailTimes].map(({ days, label }) => (
                <DropdownMenuItem key={label} aria-current={days === filters.days || undefined} onSelect={() => onChange({ ...filters, days })}>
                  <span className="flex-1">{label}</span>{days === filters.days ? <Check aria-hidden="true" className="size-4" /> : null}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        );
      })}
      {isFiltered(filters) ? <button type="button" className={styles.clear} onClick={() => onChange({})}>Clear</button> : null}
    </div>
  );
}
