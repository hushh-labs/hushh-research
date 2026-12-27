"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import type { MailFollowup } from "@/lib/mail/mail-followup-model";
import { MailAddressField, type KnownPeople } from "./mail-address-field";
import styles from "./mail-draft-recipients.module.css";

type Draft = NonNullable<MailFollowup["draft"]>;
const MAX_EXTRA = 20;

/**
 * Everyone a reply goes to is on screen before it is approved. The person replied to is the email's
 * own and cannot be changed here. Reply all offers the others already on that email, and Cc and Bcc
 * hold only who the owner types or picks: nothing is added, and nothing is hidden, on the owner's behalf.
 */
export function MailDraftRecipients({
  draft,
  replyAllCc,
  people,
  onChange,
  onUnfinished,
  children,
}: {
  draft: Draft;
  /** The others on the email, as the mailbox reads them. Empty when the email had no one else. */
  replyAllCc: string[];
  people: KnownPeople;
  onChange: (next: Draft) => void;
  /** True while an address is typed but not added yet, so nothing is sent without it. */
  onUnfinished?: (unfinished: boolean) => void;
  /** The To and From lines. The compact Cc Bcc control sits at their top right. */
  children?: ReactNode;
}) {
  const id = useId();
  const [revealed, setRevealed] = useState(false);
  const firstField = useRef<HTMLInputElement>(null);
  const [cc, setCc] = useState("");
  const [bcc, setBcc] = useState("");
  const current = { cc: draft.cc ?? [], bcc: draft.bcc ?? [] };
  const total = current.cc.length + current.bcc.length;
  // Cc and Bcc stay out of the way until asked for; people already chosen are never hidden.
  const open = revealed || total > 0 || draft.replyAll === true;
  const unfinished = Boolean(cc.trim() || bcc.trim());
  useEffect(() => { onUnfinished?.(unfinished); }, [unfinished, onUnfinished]);
  useEffect(() => { if (revealed) firstField.current?.focus(); }, [revealed]);

  function add(kind: "cc" | "bcc", addresses: string[]): string | void {
    const from = kind === "cc" ? "bcc" : "cc";
    const added = addresses.filter((address) => !draft.to.toLowerCase().split(/,\s*/).includes(address) && !current[kind].includes(address));
    // Someone already in the other field moves, so a person put in Bcc is not still seen in Cc.
    const other = current[from].filter((address) => !added.includes(address));
    if (other.length + current[kind].length + added.length > MAX_EXTRA) return `You can add at most ${MAX_EXTRA} more people.`;
    if (added.length) onChange({ ...draft, [from]: other, [kind]: [...current[kind], ...added] });
  }
  function remove(kind: "cc" | "bcc", address: string) {
    onChange({ ...draft, [kind]: current[kind].filter((value) => value !== address) });
  }
  function toggleReplyAll(on: boolean) {
    const withoutThem = current.cc.filter((address) => !replyAllCc.includes(address));
    const next = on ? [...withoutThem, ...replyAllCc.filter((a) => !current.bcc.includes(a))] : withoutThem;
    onChange({ ...draft, cc: next, replyAll: on });
  }

  return (
    <div className={styles.wrap} data-testid="draft-recipients">
      <div className={styles.head}>
        {children}
        {!open && (
          <button type="button" className={styles.reveal} aria-expanded={false} aria-controls={`${id}-extra`} onClick={() => setRevealed(true)}>
            Cc Bcc
          </button>
        )}
      </div>
      {open && (
        <div id={`${id}-extra`} className={styles.panel}>
          {replyAllCc.length > 0 && (
            <label className={styles.toggle}>
              <input type="checkbox" checked={draft.replyAll === true} onChange={(event) => toggleReplyAll(event.target.checked)} />
              <span>
                Reply all
                <span className={styles.toggleNote}>Also sends to {replyAllCc.join(", ")}</span>
              </span>
            </label>
          )}
          {(["cc", "bcc"] as const).map((kind) => (
            <MailAddressField key={kind} label={kind === "cc" ? "Cc" : "Bcc"} inputLabel={kind === "cc" ? "Add Cc" : "Add Bcc"} people={people}
              field={kind === "cc" ? firstField : undefined} addresses={current[kind]} text={kind === "cc" ? cc : bcc}
              onText={kind === "cc" ? setCc : setBcc} onAdd={(addresses) => add(kind, addresses)} onRemove={(address) => remove(kind, address)} />
          ))}
        </div>
      )}
    </div>
  );
}
