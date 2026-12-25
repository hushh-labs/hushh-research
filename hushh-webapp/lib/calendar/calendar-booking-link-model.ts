import { bookingUrl, type Account, type Link } from "@/lib/services/calendar-booking-links";
import type { GoogleCalendarStatus } from "@/lib/services/google-calendar-service";

/** What the owner chooses for a new link. Everything else comes from the server's own defaults. */
export const LINK_DURATIONS = [15, 30, 45, 60, 90, 120, 150, 180] as const;
export type LinkDuration = (typeof LINK_DURATIONS)[number];

/** A length as people say it: minutes up to an hour, hours above it. */
export function durationLabel(minutes: number) {
  return minutes > 60 ? `${minutes / 60} hr` : `${minutes} min`;
}

export const LINK_PLACES = [
  { kind: "google_meet", label: "Google Meet" },
  { kind: "phone", label: "Phone" },
  { kind: "in_person", label: "In person" },
] as const;
export type LinkPlaceKind = (typeof LINK_PLACES)[number]["kind"];

export type LinkFields = {
  title: string;
  duration_minutes: LinkDuration;
  location_config: { kind: LinkPlaceKind; value: string };
  /** One guest, one booking: the link stops working after its first use. */
  max_uses?: 1;
};

/** The title a link carries until the owner types one of their own. */
export function defaultLinkTitle(minutes: number) {
  return minutes > 60 ? `${minutes / 60} Hour Meeting` : `${minutes} Min Meeting`;
}

export function placeLabel(kind: string) {
  return LINK_PLACES.find((place) => place.kind === kind)?.label ?? (kind === "custom_link" ? "Custom link" : kind.replace("_", " "));
}

/** The line under a link's title, such as "30 min · Google Meet". */
export function linkSummary(link: Link) {
  // One malformed record must never take the whole Calendar down, so a link with no place still lists.
  const kind = (link.event.location_config as Partial<Link["event"]["location_config"]> | undefined)?.kind;
  const length = durationLabel(link.event.duration_minutes);
  return kind ? `${length} · ${placeLabel(kind)}` : length;
}

/** The server echoes exactly one use. A missing, null, zero or text limit is not one use. */
export function isOneUse(event: { max_uses?: unknown } | null | undefined) {
  return event?.max_uses === 1;
}

/** What a single-use link must be once saved: one use, still active, and not yet used. */
export function isFreshOneUseLink(link: Link) {
  return isOneUse(link.event) && link.event.is_active === true && link.uses === 0;
}

/** A link guests can still use: active, within its expiration and use limit. */
export function linkIsShareable(link: Link) {
  return Boolean(link.event.is_active)
    && (!link.event.expires_at || Date.parse(link.event.expires_at) > Date.now())
    && (!link.event.max_uses || link.uses < link.event.max_uses);
}

/** A link made since short addresses began carries a 10 character id, shared as /b/<id>. */
const SHORT_LINK_ID = /^[A-Za-z0-9_-]{10}$/;

export function linkAddress(link: Link) {
  if (link.url?.startsWith("https://")) return link.url;
  return SHORT_LINK_ID.test(link.id) ? `${window.location.origin}/b/${link.id}` : bookingUrl(link.public_token);
}

/**
 * The writable account a new link books into: the one chosen in Calendar when it can be written to.
 * Anything else is left to the server, which picks the primary writable account.
 */
export function chosenDestination(accounts: Account[], preferred?: string, email?: string | null) {
  return accounts.find((account) => account.writable && account.id === preferred
    && (!email || (account.email ?? account.label).toLowerCase() === email.toLowerCase()));
}

/** The healthy connected accounts Calendar already knows, before the server has answered. */
export function statusAccounts(status?: GoogleCalendarStatus): Account[] {
  if (status?.accounts)
    return status.accounts
      .filter((account) => account.connected && account.status === "connected")
      .map((account) => ({ id: account.account_id, label: account.google_email || account.account_id, email: account.google_email, writable: account.access_level === "manage" }));
  if (status?.connected)
    return [{ id: "default", label: status.google_email ? `Primary · ${status.google_email}` : "Primary", email: status.google_email, writable: status.access_level === "manage" }];
  return [];
}

/**
 * Copies text that may still be on its way. The clipboard write starts inside the tap, with the text
 * promised, so browsers that only allow a copy during a tap still accept it after the link is created.
 * Resolves false, never rejects, when the browser refuses.
 */
export function copyWhenReady(text: Promise<string>): Promise<boolean> {
  try {
    if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
      const item = new ClipboardItem({ "text/plain": text.then((value) => new Blob([value], { type: "text/plain" })) });
      return navigator.clipboard.write([item]).then(() => true, () => false);
    }
  } catch {
    // Fall through to the plain write below.
  }
  return text.then((value) => navigator.clipboard.writeText(value)).then(() => true, () => false);
}
