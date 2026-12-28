"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronUp, X } from "@/components/icons";
import { searchGuests } from "@/lib/calendar/calendar-guest-search";
import { calendarHusshPerson, type CalendarHusshPeople } from "@/lib/calendar/calendar-hussh-people";
import { personTone } from "@/lib/calendar/calendar-person-tone";
import { CalendarPersonAvatar } from "./calendar-person-avatar";
import styles from "./calendar-fields.module.css";

export function guestEmail(value: string): string | null {
  const email = value.trim().toLowerCase();
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email) && email.length <= 320 ? email : null;
}

/** Two letters from a name, or from the part of an address before the @. */
function initialsOf(name: string): string {
  const letters = name.replace(/@.*$/, "").split(/[\s._-]+/).map(word => word.match(/\p{L}/u)?.[0]).filter(Boolean);
  return (letters.slice(0, 2).join("") || name.slice(0, 1)).toUpperCase();
}

/**
 * Pick guests from people you already know or have met, or type an address. Photos come from Hussh profiles we already
 * have; nothing new is asked of Google.
 */
export function CalendarGuestPicker({ inputId, guests, onChange, people, userId, text, onText, disabled, familiarity }: {
  inputId: string; guests: string[]; onChange: (guests: string[]) => void; people: CalendarHusshPeople; userId: string;
  /** What is typed but not yet added, so saving can take it too. */
  text: string; onText: (value: string) => void; disabled?: boolean;
  /** How often the owner meets each address, so the people they meet most come first. */
  familiarity?: ReadonlyMap<string, number>;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  // Whether the owner pointed at a row themselves. A close match is only added when they did.
  const [pointed, setPointed] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const query = text.trim();
  const chosen = new Set(guests.map(email => email.toLowerCase()));
  const { people: matches, near } = useMemo(() => {
    const picked = new Set(guests.map(email => email.toLowerCase()));
    return searchGuests([...people].filter(([email, person]) => person.userId !== userId && !picked.has(email.toLowerCase()))
      .map(([email, person]) => ({ email, name: person.displayName ?? null })), query, familiarity);
  }, [people, userId, guests, query, familiarity]);
  // A full address nobody here has is its own row, so a phone needs no Enter key.
  const typed = guestEmail(text);
  const fresh = typed && !chosen.has(typed) && !matches.some(person => person.email.toLowerCase() === typed) ? typed : null;
  const options = [...(fresh ? [fresh] : []), ...matches.map(person => person.email)];
  const at = Math.min(highlight, Math.max(0, options.length - 1));
  const showing = open && !disabled;

  useEffect(() => {
    if (showing) card.current?.scrollIntoView?.({ block: "nearest" });
  }, [showing]);
  useEffect(() => {
    const view = list.current;
    const row = view?.children[at] as HTMLElement | undefined;
    if (!showing || !view || !row) return;
    if (row.offsetTop < view.scrollTop) view.scrollTop = row.offsetTop;
    else if (row.offsetTop + row.offsetHeight > view.scrollTop + view.clientHeight) view.scrollTop = row.offsetTop + row.offsetHeight - view.clientHeight;
  }, [showing, at]);
  // The newest guest and the typing line stay in view as the box fills.
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [guests.length]);

  const add = (value: string) => {
    const email = guestEmail(value);
    if (!email) return false;
    if (!chosen.has(email)) onChange([...guests, email]);
    onText("");
    setHighlight(0);
    return true;
  };
  const face = (email: string, size: "sm" | "lg") => {
    const person = calendarHusshPerson(people, email);
    const name = person?.displayName || email;
    return <CalendarPersonAvatar name={name} photoUrl={person?.photoUrl ?? null} size={size} source="hussh"
      fallbackText={initialsOf(name)} tone={personTone(email)} className={styles.face} />;
  };
  const nameOf = (email: string) => calendarHusshPerson(people, email)?.displayName || email;

  return <div className={styles.picker} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
    <div className={styles.control}>
      <div ref={box} className={styles.box} onClick={() => input.current?.focus()}>
        {guests.map(email => <span key={email} className={styles.chip}>
          {face(email, "sm")}
          <span>{nameOf(email)}</span>
          <button type="button" disabled={disabled} aria-label={`Remove ${email}`} onClick={() => onChange(guests.filter(value => value !== email))}><X aria-hidden /></button>
        </span>)}
        <input ref={input} id={inputId} role="combobox" aria-expanded={showing} aria-controls={`${id}-list`} autoComplete="off"
          inputMode="email" autoCapitalize="none" spellCheck={false} disabled={disabled} value={text}
          placeholder={guests.length ? "Add more..." : "Add guests by name or email..."}
          onFocus={() => setOpen(true)} onClick={() => setOpen(true)}
          onChange={event => { onText(event.target.value); setOpen(true); setHighlight(0); setPointed(false); }}
          onKeyDown={event => {
            if (event.key === "ArrowDown") { event.preventDefault(); setOpen(true); setHighlight(near && !pointed ? 0 : Math.max(0, Math.min(showing ? at + 1 : 0, options.length - 1))); setPointed(true); }
            else if (event.key === "ArrowUp") { event.preventDefault(); setHighlight(Math.max(at - 1, 0)); setPointed(true); }
            else if (event.key === "Enter") {
              event.preventDefault();
              const option = showing ? options[at] : undefined;
              if (!typed && option) { if (!near || pointed) add(option); }
              else add(text);
            } else if (event.key === "Escape" && showing) { event.preventDefault(); event.stopPropagation(); setOpen(false); }
            else if (event.key === "Backspace" && !text && guests.length) onChange(guests.slice(0, -1));
          }} />
      </div>
      <button type="button" className={styles.arrow} disabled={disabled} tabIndex={-1} aria-label={showing ? "Hide people" : "Show people"}
        onMouseDown={event => event.preventDefault()}
        onClick={() => { if (showing) { setOpen(false); return; } input.current?.focus(); setOpen(true); }}>
        {showing ? <ChevronUp aria-hidden /> : <ChevronDown aria-hidden />}
      </button>
    </div>
    {showing ? <div ref={card} className={styles.card}>
      <ul id={`${id}-list`} ref={list} role="listbox" aria-label="People" tabIndex={-1} data-swipe-views-horizontal-scroll>
        {options.map((email, index) => <li key={email} role="presentation">
          <button type="button" role="option" className={styles.option} aria-selected={index === at && !(near && !pointed)}
            onMouseMove={() => { setPointed(true); setHighlight(index); }} onMouseDown={event => event.preventDefault()} onClick={() => add(email)}>
            {face(email, "lg")}
            <span><strong>{email === fresh ? "Invite by email" : nameOf(email)}</strong><small>{email}</small></span>
          </button>
        </li>)}
        {!options.length ? <li className={styles.empty}>
          <span>{query ? "No matching contact. Enter a full email address to invite." : "Start typing a name or full email address."}</span>
          {query && !typed ? <button type="button" className={styles.emptyAction} onMouseDown={event => event.preventDefault()} onClick={() => { input.current?.focus(); }}>{query.includes("@") ? "Finish the email address to invite" : "Invite by email"}</button> : null}
        </li> : null}
      </ul>
      {matches.length > 0 || near ? <div className={styles.foot}>
        <span className={styles.keys}>↑↓ navigate · Enter to select · Esc to close</span>
        <span>{near ? "No exact match. Close names" : `${matches.length} ${matches.length === 1 ? "person" : "people"}`}</span>
      </div> : null}
    </div> : null}
  </div>;
}
