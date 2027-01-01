import type { DirectoryPerson } from "@/lib/services/connections-service";
import { formatLocalDateTime } from "@/lib/utils/local-date-time";

export type ConnectPersonIdentity = Partial<Pick<
  DirectoryPerson,
  "displayName" | "email" | "maskedEmail" | "maskedPhone"
>>;

// Both server mask formats, bullet masks, plus contact-only email labels in partial previews.
const CONTACT_ONLY_NAME = /^(?:\d{2}\*+\d{2}|[*•]{2,}\s*\d{1,4}|[^\s@]+@[^\s@]+)$/;

const ACCOUNT_ID_LABEL = /^(?:sso|acct)_[a-f0-9]{32}$/i;

export function isContactOnlyPersonName(value?: string | null): boolean {
  const name = value?.trim();
  if (!name) return false;
  return CONTACT_ONLY_NAME.test(name) || ACCOUNT_ID_LABEL.test(name);
}

export function formatPhoneLastFourHint(maskedPhone?: string | null): string | null {
  const digits = String(maskedPhone || "").replace(/\D/g, "");
  if (digits.length < 4) return null;
  return `Ending in ${digits.slice(-4)}`;
}

export function hasHumanPersonName(person: ConnectPersonIdentity): boolean {
  const name = person.displayName?.trim();
  if (!name || isContactOnlyPersonName(name)) return false;
  const normalizedName = name.toLowerCase();
  const isContactFallback = [person.email, person.maskedEmail, person.maskedPhone]
    .some((contact) => contact?.trim().toLowerCase() === normalizedName);
  return !isContactFallback;
}

/** Presentation only: the shared directory can use a contact as its missing-name fallback. */
export function connectPersonName(
  person: ConnectPersonIdentity,
  fallback = "Hussh member",
): string {
  const name = person.displayName?.trim();
  if (!name || isContactOnlyPersonName(name)) return fallback;
  const normalizedName = name.toLowerCase();
  const isContactFallback = [person.email, person.maskedEmail, person.maskedPhone]
    .some((contact) => contact?.trim().toLowerCase() === normalizedName);
  return isContactFallback ? fallback : name;
}

/** Circle picker subtitle. The avatar badge communicates the Contacts source. */
export function connectPersonSelectionDetail(person: {
  email?: string | null;
  maskedEmail?: string | null;
  connectedAt?: string | null;
  connectedFromContacts?: boolean;
  isRia?: boolean;
}): string {
  const details: string[] = [];
  const contact = (person.email || person.maskedEmail || "").trim();
  if (contact) details.push(contact);
  const connected = formatLocalDateTime(person.connectedAt, { dateStyle: "medium", timeStyle: "short" });
  if (connected) details.push(`Connected ${connected}`);
  if (person.isRia) details.push("Verified advisor");
  return details.join(" · ") || (person.connectedFromContacts ? "" : "Connection details unavailable");
}
