import { parseConsentInstant } from "@/lib/consent/consent-owner-copy";

export type ConsentHistorySection<T> = {
  key: "today" | "week" | "earlier";
  label: "Today" | "This week" | "Earlier";
  items: T[];
};

/**
 * History under three quiet headings, in the reader's own calendar. The week
 * starts on Monday, as it does in Calendar. Rows keep the order the server sent
 * within a heading, a heading with no rows is left out, and a row with no
 * readable time goes under Earlier because nothing says it is recent.
 */
export function consentHistorySections<
  T extends { issued_at?: number | string | null; expires_at?: number | string | null },
>(items: readonly T[], nowMs: number = Date.now()): ConsentHistorySection<T>[] {
  const now = new Date(nowMs);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  // Built from calendar parts, not a multiple of 24 hours, so a clock change
  // inside the week does not move its first day.
  const week = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - ((now.getDay() + 6) % 7),
  ).getTime();
  const sections: ConsentHistorySection<T>[] = [
    { key: "today", label: "Today", items: [] },
    { key: "week", label: "This week", items: [] },
    { key: "earlier", label: "Earlier", items: [] },
  ];
  for (const item of items) {
    const at = parseConsentInstant(item.issued_at) ?? parseConsentInstant(item.expires_at);
    const index = at === null || at < week ? 2 : at < today ? 1 : 0;
    sections[index]!.items.push(item);
  }
  return sections.filter((section) => section.items.length > 0);
}
