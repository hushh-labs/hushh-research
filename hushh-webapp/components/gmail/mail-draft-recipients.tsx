"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { z } from "zod";

import type { MailFollowup } from "@/lib/mail/mail-followup-model";
import styles from "./mail-draft-recipients.module.css";

type Draft = NonNullable<MailFollowup["draft"]>;
const MAX_EXTRA = 20;
const email = z.string().email();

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

/**
 * Everyone a reply goes to is on screen before it is approved. The person replied to is the email's
 * own and cannot be changed here. Reply all offers the others already on that email, and Cc and Bcc
 * hold only what the owner types: nothing is added, and nothing is hidden, on the owner's behalf.
 */
export function MailDraftRecipients({
  draft,
  replyAllCc,
  onChange,
  onUnfinished,
  children,
}: {
  draft: Draft;
  /** The others on the email, as the mailbox reads them. Empty when the email had no one else. */
  replyAllCc: string[];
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
  const [problem, setProblem] = useState<{ cc?: string; bcc?: string }>({});
  const say = (kind: "cc" | "bcc", text?: string) => setProblem((now) => ({ ...now, [kind]: text }));
  const current = { cc: draft.cc ?? [], bcc: draft.bcc ?? [] };
  const total = current.cc.length + current.bcc.length;
  // Cc and Bcc stay out of the way until asked for; people already chosen are never hidden.
  const open = revealed || total > 0 || draft.replyAll === true;
  const unfinished = Boolean(cc.trim() || bcc.trim());
  useEffect(() => { onUnfinished?.(unfinished); }, [unfinished, onUnfinished]);
  useEffect(() => { if (revealed) firstField.current?.focus(); }, [revealed]);

  function commit(kind: "cc" | "bcc", text: string, clear: () => void) {
    if (!text.trim()) return;
    const parsed = parseAddresses(text);
    if (parsed.problem) return say(kind, parsed.problem);
    const other = kind === "cc" ? current.bcc : current.cc;
    const added = parsed.addresses.filter(
      (address) => !draft.to.toLowerCase().split(/,\s*/).includes(address) && !current[kind].includes(address) && !other.includes(address),
    );
    if (total + added.length > MAX_EXTRA) return say(kind, `You can add at most ${MAX_EXTRA} more people.`);
    say(kind);
    clear();
    if (added.length) onChange({ ...draft, [kind]: [...current[kind], ...added] });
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
            <div key={kind} className={styles.row}>
              <label className={styles.label} htmlFor={`${id}-${kind}`}>{kind === "cc" ? "Cc" : "Bcc"}</label>
              {current[kind].length > 0 && (
                <ul className={styles.chips} aria-label={kind === "cc" ? "Cc recipients" : "Bcc recipients"}>
                  {current[kind].map((address) => (
                    <li key={address} className={styles.chip}>
                      <span>{address}</span>
                      <button type="button" aria-label={`Remove ${address} from ${kind === "cc" ? "Cc" : "Bcc"}`} onClick={() => remove(kind, address)}>×</button>
                    </li>
                  ))}
                </ul>
              )}
              <input
                id={`${id}-${kind}`}
                ref={kind === "cc" ? firstField : undefined}
                className={styles.input}
                type="text"
                inputMode="email"
                autoComplete="off"
                aria-label={kind === "cc" ? "Add Cc" : "Add Bcc"}
                aria-invalid={Boolean(problem[kind])}
                aria-describedby={problem[kind] ? `${id}-${kind}-problem` : undefined}
                value={kind === "cc" ? cc : bcc}
                onChange={(event) => {
                  (kind === "cc" ? setCc : setBcc)(event.target.value);
                  say(kind);
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return;
                  event.preventDefault();
                  commit(kind, kind === "cc" ? cc : bcc, () => (kind === "cc" ? setCc : setBcc)(""));
                }}
                onBlur={() => commit(kind, kind === "cc" ? cc : bcc, () => (kind === "cc" ? setCc : setBcc)(""))}
              />
              {problem[kind] ? <p id={`${id}-${kind}-problem`} className={styles.problem} role="alert">{problem[kind]}</p> : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
