"use client";

import { useId, useState, type ButtonHTMLAttributes, type ReactNode } from "react";

import type { LucideIcon } from "@/components/icons";
import brief from "./mail-brief.module.css";
import styles from "./mail-list.module.css";

/** What an Overview list shows at first, and how many more each "Show more" brings. */
export const LIST_FIRST = 5;
export const LIST_MORE = 10;

type Spots = { placed: string[]; known: ReadonlySet<string>; room: number; reserved: boolean; filling: boolean };

/**
 * Which rows of a list are on screen, so that nothing already there ever moves. `ids` come best first.
 *
 * A list drawn while the first check still runs (`reserve`) has the space of a full one from the start: what is
 * found next takes a free row at the end, and the rest joins the list's own count. A list drawn complete keeps its
 * size. What comes after that waits behind "N new", as does anything `pressing` that found no free row.
 */
export function useSpots(ids: readonly string[], { limit, reserve, loading, grows = false, away = false, pressing }: {
  limit: number;
  reserve: boolean;
  loading: boolean;
  /** Nothing is below this list, so it always has room for a full one. */
  grows?: boolean;
  /** Not in view, so everything can simply take its place. */
  away?: boolean;
  pressing?: (id: string) => boolean;
}) {
  const start = (reserved: boolean, filling: boolean): Spots =>
    ({ placed: ids.slice(0, limit), known: new Set(ids), room: reserved || grows ? limit : Math.min(limit, ids.length), reserved, filling });
  const [spots, setSpots] = useState<Spots | null>(null);
  let now = away || !spots ? start(!away && reserve, !away && reserve) : spots;
  // One that left stays in `placed`, so Undo puts it back where it was.
  const shown = now.placed.filter((id) => ids.includes(id)).slice(0, now.room);
  const added = ids.filter((id) => !shown.includes(id)).slice(0, now.room - shown.length);
  shown.push(...added);
  const filling = now.filling && loading;
  const found = (now.filling ? ids : added).filter((id) => !now.known.has(id));
  const newlyPlaced = added.filter((id) => !now.placed.includes(id));
  if (found.length || newlyPlaced.length || filling !== now.filling) {
    now = { ...now, placed: [...now.placed, ...newlyPlaced], known: new Set([...now.known, ...found]), filling };
  }
  const next = away ? null : now;
  if (next !== spots) setSpots(next);
  const last = Math.max(-1, ...shown.map((id) => ids.indexOf(id)));
  return {
    /** The rows with a place, then the others in the order they were found. */
    shown,
    rest: [...now.known].filter((id) => ids.includes(id) && !shown.includes(id)),
    waiting: ids.filter((id, index) => !shown.includes(id) && (!now.known.has(id) || (index < last && pressing?.(id)))),
    reserved: now.reserved,
    /** Everything in its right order, because the owner asked for it. */
    release: () => setSpots(start(now.reserved, now.filling)),
  };
}

/**
 * The one row Reminders and Recent updates are drawn with: an icon, a title over a note, then what can be
 * done with it. Both lists use it, so they always have the same height, type and icons. The whole row is one
 * button; a title that opens something of its own is a second one on top of it.
 */
export function MailListLine({ Icon, tone = "neutral", kind, title, titleId, note, end, onTitle, children, ...button }: {
  Icon: LucideIcon;
  tone?: "neutral" | "accent" | "done" | "warning";
  kind?: string;
  title: string;
  titleId?: string;
  note: ReactNode;
  /** What closes the tappable part: a time, a tag. */
  end?: ReactNode;
  /** What the title itself opens, when that is not what the row does. */
  onTitle?: () => void;
  /** The buttons after it. */
  children?: ReactNode;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "title">) {
  const [ownId, noteId] = [useId(), useId()];
  const id = titleId ?? ownId;
  return (
    <div className={styles.line}>
      <div className={styles.open}>
        <button type="button" className={styles.cover} aria-labelledby={`${id} ${noteId}`} {...button} />
        <span className={styles.icon} data-tone={tone} data-kind={kind} aria-hidden="true"><Icon className="size-4" /></span>
        <span className={styles.text}>
          {onTitle ? (
            <button type="button" id={id} className={`${styles.title} ${styles.titleButton}`} onClick={onTitle} data-swipe-through="" data-slot="title">{title}</button>
          ) : <span id={id} className={styles.title} data-slot="title">{title}</span>}
          <span id={noteId} className={styles.note} data-slot="note">{note}</span>
        </span>
        {end}
      </div>
      {children}
    </div>
  );
}

/** How much of the list is on screen, and the way to see more. Nothing when it all fits. */
export function MailListFooter({ name, visible, total, shown, onShow }: {
  /** For test ids: `reminders-pager`, `updates-more`. */
  name: string;
  visible: number;
  total: number;
  /** How many rows the owner asked for. */
  shown: number;
  onShow: (count: number) => void;
}) {
  if (total <= visible && shown <= LIST_FIRST) return null;
  return (
    <div className={styles.pager} data-testid={`${name}-pager`}>
      <span role="status" aria-live="polite">{visible ? `Showing ${visible} of ${total}` : `${total} older`}</span>
      <span className={styles.tools}>
        {shown > LIST_FIRST ? <button type="button" className={brief.link} onClick={() => onShow(LIST_FIRST)} data-testid={`${name}-fewer`}>Show fewer</button> : null}
        {total > visible ? <button type="button" className={brief.link} onClick={() => onShow(visible + LIST_MORE)} data-testid={`${name}-more`}>Show more</button> : null}
      </span>
    </div>
  );
}
