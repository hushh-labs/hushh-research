"use client";

import { useId, useState } from "react";
import { ChevronDown, ChevronUp, X } from "@/components/icons";
import { calendarHusshPerson, type CalendarHusshPeople } from "@/lib/calendar/calendar-hussh-people";
import { CalendarPersonAvatar } from "./calendar-person-avatar";
import styles from "./calendar-fields.module.css";

export function guestEmail(value: string): string | null {
  const email = value.trim().toLowerCase();
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email) && email.length <= 320 ? email : null;
}

/**
 * Pick guests from people you already know, or type an address. Photos come from Hushh profiles we already
 * have; nothing new is asked of Google.
 */
export function CalendarGuestPicker({ guests, onChange, people, userId, ownerEmail, text, onText, disabled }: {
  guests: string[]; onChange: (guests: string[]) => void; people: CalendarHusshPeople; userId: string; ownerEmail: string;
  /** What is typed but not yet added, so saving can take it too. */
  text: string; onText: (value: string) => void; disabled?: boolean;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const domain = ownerEmail.split("@")[1]?.toLowerCase();
  const query = text.trim().toLowerCase();
  const nameOf = (email: string) => calendarHusshPerson(people, email)?.displayName || email;
  const options = [...people]
    .filter(([email, person]) => person.userId !== userId && !guests.includes(email.toLowerCase()) &&
      (!query || `${person.displayName ?? ""} ${email}`.toLowerCase().includes(query)))
    .slice(0, 8);
  const at = Math.min(highlight, Math.max(0, options.length - 1));
  const add = (value: string) => {
    const email = guestEmail(value);
    if (!email) return false;
    if (!guests.includes(email)) onChange([...guests, email]);
    onText("");
    setHighlight(0);
    return true;
  };
  return <div className={styles.picker} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
    <div className={styles.box} data-open={open || undefined}>
      {guests.map(email => <span key={email} className={styles.chip}>
        <CalendarPersonAvatar name={nameOf(email)} photoUrl={calendarHusshPerson(people, email)?.photoUrl ?? null} size="xs" source="hussh" />
        <span>{nameOf(email)}</span>
        <button type="button" disabled={disabled} aria-label={`Remove ${email}`} onClick={() => onChange(guests.filter(value => value !== email))}><X aria-hidden /></button>
      </span>)}
      <input role="combobox" aria-label="Add guests" aria-expanded={open} aria-controls={`${id}-list`} autoComplete="off" autoFocus
        inputMode="email" disabled={disabled} value={text} placeholder="Name or email"
        onFocus={() => setOpen(true)} onClick={() => setOpen(true)}
        onChange={event => { onText(event.target.value); setOpen(true); setHighlight(0); }}
        onKeyDown={event => {
          if (event.key === "ArrowDown") { event.preventDefault(); setOpen(true); setHighlight(Math.min(at + 1, options.length - 1)); }
          else if (event.key === "ArrowUp") { event.preventDefault(); setHighlight(Math.max(at - 1, 0)); }
          else if (event.key === "Enter") {
            event.preventDefault();
            const option = open ? options[at] : undefined;
            if (!guestEmail(text) && option) add(option[0]);
            else add(text);
          } else if (event.key === "Escape" && open) { event.preventDefault(); event.stopPropagation(); setOpen(false); }
          else if (event.key === "Backspace" && !text && guests.length) onChange(guests.slice(0, -1));
        }} />
      {open ? <ChevronUp aria-hidden className={styles.boxArrow} /> : <ChevronDown aria-hidden className={styles.boxArrow} />}
    </div>
    {open && !disabled ? <div className={styles.listCard}>
      <ul id={`${id}-list`} role="listbox" aria-label="People">
        {options.map(([email, person], index) => <li key={email} role="presentation">
          <button type="button" role="option" aria-selected={index === at} onMouseDown={event => event.preventDefault()} onClick={() => add(email)}>
            <CalendarPersonAvatar name={person.displayName || email} photoUrl={person.photoUrl ?? null} size="sm" source="hussh" />
            <span><strong>{person.displayName || email}</strong><small>{email}</small></span>
            {domain && !email.toLowerCase().endsWith(`@${domain}`) ? <em>External</em> : null}
          </button>
        </li>)}
        {!options.length ? <li className={styles.noMatch}>{guestEmail(text) ? `Press Enter to add ${text.trim()}` : text.trim() ? "No match. Type a full email." : "Type a name or email."}</li> : null}
      </ul>
    </div> : null}
  </div>;
}
