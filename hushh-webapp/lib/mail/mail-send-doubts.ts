/** What the words of an email say that the email itself does not match. Each one is asked about, never changed. */
import type { MailFollowup } from "./mail-followup-model";

type Draft = Pick<NonNullable<MailFollowup["draft"]>, "to" | "cc" | "bcc" | "body" | "attachments">;

const GREETING = /^\s*(?:hi|hello|hey|dear|good (?:morning|afternoon|evening))[ ,]+([^\n,!.:;]{1,80})/iu;
/** A greeting for a group or a role names nobody. */
const NOBODY = new Set(("all everyone everybody team folks there both sir madam maam sirs guys friends again and or the to mr mrs ms miss dr prof hiring manager customer support sales office colleagues " +
  "committee board staff department recruiter concerned whom it may").split(" "));
/** An address like this does not say who reads it. */
const SHARED = /^(?:info|contact|hello|hi|support|sales|admin|office|team|desk|help|billing|accounts?|hr|careers|jobs|mail|no-?reply|service|enquiries|inquiries)\b/;
/** An email that is passed on is below this line. Its words are not the owner's. */
const FORWARDED = /^[ \t]*-{2,}[ \t]*Forwarded message[ \t]*-{2,}[ \t]*$/imu;
const ownWords = (body: string) => body.split(FORWARDED)[0]!;
const letters = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const words = (text: string) => letters(text).split(/[^\p{L}]+/u).filter(Boolean);

/** Whether this address could be this person's. One that only gives an initial, or no name, could be anyone's. */
function couldBe(name: string, address: string) {
  const [mailbox = "", domain = ""] = letters(address).split("@");
  if (SHARED.test(mailbox)) return true;
  const parts = words(mailbox);
  if (!parts.length || mailbox.replace(/[^\p{L}]/gu, "").includes(name) || domain.startsWith(name)) return true;
  return parts.some((part) => (part.length >= 3 && name.startsWith(part)) || (part.length === 1 && name.startsWith(part)));
}

/** Someone an email still needs the address of, and the field they belong in. The name can be empty. */
export type MissingPerson = { field: "to" | "cc" | "bcc"; name: string; question: string };

/** The questions no address answers yet. One address answers one question, in its own field, and only for a person it fits. */
export function unanswered(missing: readonly MissingPerson[], on: Readonly<Record<MissingPerson["field"], readonly string[]>>): MissingPerson[] {
  const left = { to: [...on.to], cc: [...on.cc], bcc: [...on.bcc] };
  // A question without a name takes any address, so those with one choose first.
  const named = [...missing].sort((a, b) => Number(!words(a.name).length) - Number(!words(b.name).length));
  return named.filter(({ field, name }) => {
    // By first name: people who share a family name are not each other.
    const first = words(name)[0];
    const found = left[field].findIndex((address) => !first || (!SHARED.test(address) && couldBe(first, address)));
    if (found >= 0) left[field].splice(found, 1);
    return found < 0;
  });
}

/** The person greeted who is not among those who will see it, or only in Bcc. Empty when everyone fits. */
export function greetingDoubt({ to, cc = [], bcc = [], body }: Draft): string {
  const found = GREETING.exec(ownWords(body))?.[1];
  if (!found) return "";
  const seen = [...to.split(","), ...cc].map((address) => address.trim()).filter(Boolean);
  for (const person of found.split(/\s*(?:&|\band\b)\s*/iu)) {
    const names = words(person).filter((word) => word.length > 1);
    // A sentence, or a group: no one is named.
    if (!names.length || names.length > 3 || names.some((name) => NOBODY.has(name)) || !/^\p{Lu}|^\p{Lo}/u.test(person.trim())) continue;
    const among = (addresses: readonly string[]) => addresses.some((address) => names.some((name) => couldBe(name, address)));
    if (among(seen)) continue;
    return among(bcc) ? `The greeting names ${person.trim()}, who is only in Bcc.` : `The greeting names ${person.trim()}, who is not in To or Cc.`;
  }
  return "";
}

const ATTACHED = /\b(?:attached|attaching|attachments?|enclosed)\b/iu;
/** Their file, or none at all, is not a file the owner forgot. */
const NOT_MINE = /\b(?:you(?:'ve|’ve| have)?|your|no|not|without|any|an? earlier|previous(?:ly)?) (?:\w+ )?(?:attached|attachments?|enclosed)\b/giu;

/** The words promise a file and there is none. */
export const attachmentDoubt = ({ body, attachments }: Draft): string =>
  !attachments?.length && ATTACHED.test(ownWords(body).replace(NOT_MINE, "")) ? "Your message mentions an attachment, but no file is attached." : "";
