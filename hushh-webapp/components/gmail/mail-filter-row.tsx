"use client";

import { useId, useState } from "react";

import { Check, ChevronDown } from "@/components/icons";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { addressesOf, isFiltered, mailTimes, ME, typedPerson, type MailFilterKey, type MailFilterPerson, type MailFilters } from "@/lib/mail/mail-filters";
import type { MailPeople } from "@/lib/mail/mail-search-model";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import workspace from "./mail-workspace.module.css";
import styles from "./mail-search.module.css";

/** Narrows a list to one person: someone in mail already read, or any name or address typed. It opens above the rows, never over them. */
function PersonChoice({ id, word, value, people, onChange, onClose }: {
  id: string;
  word: "To" | "From";
  value?: MailFilterPerson;
  people: MailPeople;
  onChange: (person?: MailFilterPerson) => void;
  onClose: () => void;
}) {
  const [text, setText] = useState("");
  const typed = typedPerson(text);
  return (
    <div id={id} role="group" aria-label={word} className={styles.choose}
      onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); } }}>
      <form onSubmit={(event) => { event.preventDefault(); if (typed) onChange(typed); }}>
        <input ref={focusOnce} type="text" aria-label="Name or email address" placeholder="Name or email address" autoComplete="off" autoCorrect="off" spellCheck={false}
          enterKeyHint="done" maxLength={160} value={text} onChange={(event) => setText(event.target.value)} />
      </form>
      {value && !text ? <button type="button" className={styles.option} onClick={() => onChange()}>Anyone</button> : null}
      {word === "From" && !text ? <button type="button" className={styles.option} onClick={() => onChange(ME)}>Me</button> : null}
      {people.rows(text, word === "To").map((person) => (
        <button key={person.address} type="button" className={styles.option} onClick={() => onChange(person)}>
          <span className={styles.main}><b>{person.name}</b><small>{addressesOf(person).join(", ")}</small></span>
        </button>
      ))}
      {typed ? <button type="button" className={styles.option} onClick={() => onChange(typed)}>{word} “{typed.name}”</button> : null}
    </div>
  );
}
const focusOnce = (input: HTMLInputElement | null) => input?.focus({ preventScroll: true });

/** What narrows the list on screen. One press clears it all. */
export function MailFilterRow({ offered, filters, people, backDepth, onChange }: {
  offered: readonly MailFilterKey[];
  filters: MailFilters;
  people: MailPeople;
  /** Where Back closes an open choice: above everything under it. 0 while an email covers this row. */
  backDepth: number;
  onChange: (filters: MailFilters) => void;
}) {
  const id = useId();
  const [choosing, setChoosing] = useState<"to" | "from" | null>(null);
  const person = choosing && offered.includes(choosing) ? choosing : null;
  const close = () => {
    setChoosing(null);
    if (person) document.getElementById(`${id}${person}`)?.focus({ preventScroll: true });
  };
  useBackLayer(ROUTES.GMAIL, person ? backDepth : 0, () => { close(); return true; });
  const time = mailTimes.find(({ days }) => days === filters.days);
  const toggle = (key: "attachment" | "unread", label: string) => (
    <button key={key} type="button" aria-pressed={Boolean(filters[key])} onClick={() => onChange({ ...filters, [key]: !filters[key] })}>{label}</button>
  );
  return (
    <div className={styles.narrow}>
      <div role="group" aria-label="Filters" className={styles.filters}>
        {offered.map((key) => {
          if (key === "attachment") return toggle(key, "Has attachment");
          if (key === "unread") return toggle(key, "Unread");
          if (key !== "days") {
            const word = key === "to" ? "To" : "From";
            const value = filters[key];
            return (
              <button key={key} id={`${id}${key}`} type="button" data-on={value ? "" : undefined} aria-label={value ? `${word} ${value.name}. Change` : word}
                aria-expanded={person === key} aria-controls={person === key ? `${id}choice` : undefined} onClick={() => setChoosing(person === key ? null : key)}>
                <span>{value ? `${word} ${value.name}` : word}</span><ChevronDown aria-hidden="true" />
              </button>
            );
          }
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
        {isFiltered(filters) ? <button type="button" className={styles.clear} onClick={() => { setChoosing(null); onChange({}); }}>Clear</button> : null}
      </div>
      {person ? (
        <PersonChoice key={person} id={`${id}choice`} word={person === "to" ? "To" : "From"} value={filters[person]} people={people} onClose={close}
          onChange={(chosen) => { close(); onChange({ ...filters, [person]: chosen }); }} />
      ) : null}
    </div>
  );
}
