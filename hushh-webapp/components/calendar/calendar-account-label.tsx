import { calendarAccountKind } from "@/lib/calendar/calendar-account-kind";
import styles from "./calendar-account-switcher.module.css";

/** Letters the pill holds on one line at each width, and what its menu arrow takes from them. The widths are in the CSS. */
const ROOM = { wide: 33, large: 18, phone: 16.4, narrow: 9.3 }, ARROW = 2.6;

/** A name's length in average letters: "m" is wide and "i" is thin, and an address can be full of either. */
const lettersIn = (name: string) => [...name].reduce((sum, letter) => sum + (/[mw@]/i.test(letter) ? 1.6 : /[fijlrt1. ]/.test(letter) ? 0.6 : 1), 0);

/** The longest whole name with room: the address, the part before @, then whose account it is. Never a cut one. */
export function accountName(label: string, room: number): string {
  const names = label.includes("@") ? [label, label.split("@")[0]!, calendarAccountKind(label), "Google"]
    : label === "All calendars" ? [label, "All"] : [label];
  return names.find(name => lettersIn(name) <= room) ?? names.at(-1)!;
}

/**
 * What the pill says, always on one line. The screen's width picks between names worked out from the text alone,
 * so nothing is measured or drawn twice while the page moves. The pill's own label always has the whole address.
 */
export function CalendarAccountLabel({ label, arrow = false }: { label: string; arrow?: boolean }) {
  const widths = Object.keys(ROOM) as (keyof typeof ROOM)[];
  const at = widths.map(width => [width, accountName(label, ROOM[width] - (arrow ? ARROW : 0))] as const);
  return <span className={styles.pillLabel} title={label}>
    {[...new Set(at.map(([, name]) => name))].map(name =>
      <span key={name} data-hide={at.filter(([, shown]) => shown !== name).map(([width]) => width).join(" ")}>{name}</span>)}
  </span>;
}
