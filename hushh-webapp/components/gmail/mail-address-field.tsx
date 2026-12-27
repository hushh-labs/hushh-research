"use client";

import { useEffect, useEffectEvent, useId, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { z } from "zod";

import { mailAvatarIdentity } from "@/lib/mail/mail-avatar-identity";
import { typedPerson } from "@/lib/mail/mail-filters";
import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import { recentPeople } from "@/lib/mail/mail-recent-people";
import { MailPeople, type MailPerson } from "@/lib/mail/mail-search-model";
import { MailInboxService } from "@/lib/services/mail-inbox-service";
import { MailSmallFace } from "./mail-card-avatars";
import styles from "./mail-draft-recipients.module.css";
import search from "./mail-search.module.css";

const email = z.string().email();
const PAUSE_MS = 250;
const MIN_LETTERS = 2;

/** Typed addresses, once each, in the order given. `problem` names the first that is not an address. */
export function parseAddresses(text: string): { addresses: string[]; problem: string } {
  const found: string[] = [];
  for (const part of text.split(/[,;\s]+/).filter(Boolean)) {
    if (!email.safeParse(part).success) return { addresses: [], problem: `“${part.slice(0, 60)}” is not an email address.` };
    const address = part.toLowerCase();
    if (!found.includes(address)) found.push(address);
  }
  return { addresses: found, problem: "" };
}

export type KnownPeople = {
  /** People to write to, one row for each address. */
  match: (text: string) => MailPerson[];
  /** The person this address belongs to, when their mail was read. */
  at: (address: string) => MailPerson | undefined;
  /** Reads mail for people who fit what is typed, once typing pauses. */
  look: (text: string) => void;
};

/**
 * People the owner wrote to or has mail from, for To, Cc and Bcc. The same lookup as the search box, in memory only.
 * Nothing is read until a name is typed. When mail cannot be read, addresses can still be typed.
 */
export function useKnownPeople(boxes: readonly FollowupMailbox[]): KnownPeople {
  const [people] = useState(() => new MailPeople());
  const [, setRead] = useState(0);
  const newest = useRef<AbortController | null>(null);
  const asked = useRef<{ timer: number; controller: AbortController } | null>(null);
  const stop = () => {
    window.clearTimeout(asked.current?.timer);
    asked.current?.controller.abort();
  };
  useEffect(() => () => { stop(); newest.current?.abort(); newest.current = null; }, []);

  type Found = Parameters<MailPeople["add"]>[0];
  const add = (items: Found, signal: AbortSignal) => {
    if (signal.aborted) return;
    people.add(items);
    setRead((count) => count + 1);
  };
  const read = async (box: FollowupMailbox, input: Omit<Parameters<typeof MailInboxService.page>[1], "folder">, signal: AbortSignal) => {
    const { items } = await MailInboxService.page(box, { folder: "all", ...input }, signal);
    add(items.map((row) => ({ ...row, box })), signal);
  };
  /** Gmail matches whole words only, so a name that is half typed is found among recent people. */
  const readRecent = async (box: FollowupMailbox, signal: AbortSignal) => {
    const found = await recentPeople(box);
    if (found) return add(found.map(({ name, address }) => ({ sender: name, sender_address: address, box })), signal);
    // An older agent cannot say who they are. The newest mail names some of them.
    if (!signal.aborted) await read(box, {}, signal);
  };
  function look(text: string) {
    stop();
    const from = typedPerson(text);
    if (!from || text.trim().length < MIN_LETTERS || !parseAddresses(text).problem) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const first = newest.current ? null : (newest.current = new AbortController()).signal;
      for (const box of boxes) {
        if (first) void readRecent(box, first).catch(() => undefined);
        void read(box, { filters: { from } }, controller.signal).catch(() => undefined);
      }
    }, PAUSE_MS);
    asked.current = { timer, controller };
  }
  return { match: (text) => people.match(text, true), at: (address) => people.match(address).find((person) => person.address === address), look };
}

const sameName = (a: MailPerson, b: MailPerson) => a.address !== b.address && a.name.toLowerCase() === b.name.toLowerCase();

/** To, Cc or Bcc: one chip for each person, and a box that finds people by name. A person is only ever added by the owner. */
export function MailAddressField({ label, inputLabel, addresses, text, people, locked, disabled, field, onText, onAdd, onRemove, children }: {
  label: string;
  /** The name of the box where its label alone would not say enough. */
  inputLabel?: string;
  addresses: readonly string[];
  /** What is typed and not a chip yet. */
  text: string;
  people: KnownPeople;
  /** These people cannot be changed here. */
  locked?: boolean;
  disabled?: boolean;
  field?: RefObject<HTMLInputElement | null>;
  onText?: (text: string) => void;
  /** Says why these cannot be added, or nothing. */
  onAdd?: (addresses: string[]) => string | void;
  onRemove?: (address: string) => void;
  /** Shown in place of people when there are none to show. */
  children?: ReactNode;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [problem, setProblem] = useState("");
  const matched = open && !disabled && text.trim().length >= MIN_LETTERS ? people.match(text).filter(({ address }) => !addresses.includes(address)) : [];
  const chosen = matched[active];
  const twins = matched.some((person) => matched.some((other) => sameName(person, other)));

  // The window under this closes on Escape too. While the list is open, Escape is only for the list.
  const listed = matched.length > 0;
  const closeList = useEffectEvent((event: globalThis.KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
  });
  useEffect(() => {
    if (!listed) return;
    const onKey = (event: globalThis.KeyboardEvent) => closeList(event);
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [listed]);

  function add(found: string[]) {
    const refused = onAdd?.(found) ?? "";
    setProblem(refused);
    if (refused) return;
    setOpen(false);
    setActive(-1);
    onText?.("");
  }
  function commit(typed: string) {
    if (!typed.replace(/[,;\s]+/g, "")) return;
    const parsed = parseAddresses(typed);
    if (!parsed.problem) return add(parsed.addresses);
    // A name is never turned into an address without the owner choosing the person.
    setProblem(typed.includes("@") ? parsed.problem
      : people.match(typed).length ? "Choose a person from the list, or type the full email address."
      : `“${typed.trim().slice(0, 60)}” is not an email address.`);
  }
  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if ((event.key === "ArrowDown" || event.key === "ArrowUp") && matched.length) {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      // One place before the first person is the text itself.
      setActive((at) => (at + 1 + step + matched.length + 1) % (matched.length + 1) - 1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (chosen) add([chosen.address]);
      else commit(text);
    }
  }

  const chips = addresses.length ? (
    <ul className={styles.chips} aria-label={`${label} recipients`}>
      {addresses.map((address) => {
        const name = people.at(address)?.name;
        const identity = mailAvatarIdentity(name, address);
        return (
          <li key={address} className={styles.chip}>
            <MailSmallFace identity={identity} />
            <span>{name && name.toLowerCase() !== address ? <><b>{name}</b> {address}</> : address}</span>
            {locked ? null : <button type="button" aria-label={`Remove ${address} from ${label}`} disabled={disabled} onClick={() => onRemove?.(address)}>×</button>}
          </li>
        );
      })}
    </ul>
  ) : null;

  if (locked) {
    return (
      <div className={styles.row} role="group" aria-labelledby={`${id}-label`} data-locked="">
        <span id={`${id}-label`} className={styles.label}>{label}</span>
        {chips ?? <span className={styles.none}>{children}</span>}
      </div>
    );
  }
  return (
    <div className={styles.row}>
      <label className={styles.label} htmlFor={`${id}-input`}>{label}</label>
      {chips}
      <input
        ref={field}
        id={`${id}-input`}
        className={styles.input}
        type="text"
        inputMode="email"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={listed}
        aria-controls={`${id}-list`}
        aria-activedescendant={chosen ? `${id}-${active}` : undefined}
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        aria-label={inputLabel}
        aria-invalid={Boolean(problem)}
        aria-describedby={problem ? `${id}-problem` : undefined}
        value={text}
        readOnly={disabled}
        onChange={(event) => {
          const { value } = event.target;
          setProblem("");
          setActive(-1);
          setOpen(true);
          onText?.(value);
          people.look(value);
          if (/[,;]\s*$/.test(value)) commit(value);
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={onKeyDown}
        onBlur={() => { setOpen(false); setActive(-1); if (!disabled) commit(text); }}
      />
      {listed ? (
        <div className={styles.found}>
          <div id={`${id}-list`} role="listbox" aria-label="People">
            {matched.map((person, index) => (
              <div key={person.address} id={`${id}-${index}`} role="option" aria-selected={person === chosen} aria-label={`${person.name}, ${person.address}`} className={search.option}
                onMouseDown={(event) => event.preventDefault()} onClick={() => add([person.address])}>
                <MailSmallFace identity={mailAvatarIdentity(person.name, person.address)} />
                <span className={search.main}><b>{person.name}</b><small>{person.address}</small></span>
              </div>
            ))}
          </div>
          {twins ? <p role="status" className={search.status}>More than one person has this name. Check the address.</p> : null}
        </div>
      ) : null}
      {problem ? <p id={`${id}-problem`} className={styles.problem} role="alert">{problem}</p> : null}
    </div>
  );
}
