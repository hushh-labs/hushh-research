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
export const ownWords = (body: string) => body.split(FORWARDED)[0]!;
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

/**
 * The person greeted who is not among those who will see it, or only in Bcc. Empty when everyone fits.
 * `owner` is the owner's own name and address: a note to themselves greets them by name.
 */
export function greetingDoubt({ to, cc = [], bcc = [], body }: Draft, owner?: { name?: string; address: string }): string {
  const found = GREETING.exec(ownWords(body))?.[1];
  if (!found) return "";
  const seen = [...to.split(","), ...cc].map((address) => address.trim()).filter(Boolean);
  for (const person of found.split(/\s*(?:&|\band\b)\s*/iu)) {
    const names = words(person).filter((word) => word.length > 1);
    // A sentence, or a group: no one is named.
    if (!names.length || names.length > 3 || names.some((name) => NOBODY.has(name)) || !/^\p{Lu}|^\p{Lo}/u.test(person.trim())) continue;
    const isOwner = names.some((name) => words(owner?.name ?? "").includes(name));
    const among = (addresses: readonly string[]) =>
      addresses.some((address) => (isOwner && address.toLowerCase() === owner?.address.toLowerCase()) || names.some((name) => couldBe(name, address)));
    if (among(seen)) continue;
    return among(bcc) ? `The greeting names ${person.trim()}, who is only in Bcc.` : `The greeting names ${person.trim()}, who is not in To or Cc.`;
  }
  return "";
}

const ATTACHED = /\b(?:attached|attaching|attachments?|enclosed)\b/iu;
/** Their file, or none at all, is not a file the owner forgot. */
const NOT_MINE = /\b(?:you(?:'ve|’ve| have)?|your|no|not|without|any|an? earlier|previous(?:ly)?) (?:\w+ )?(?:attached|attachments?|enclosed)\b/giu;

/**
 * Kinds of document that are not each other. Words with a common second meaning are left out ("bill",
 * "quote", "statement"), and kinds that are often sent for one another count as one.
 */
const KINDS: readonly (readonly [name: string, words: RegExp])[] = [
  ["an invoice", /\b(?:invoices?|receipts?|quotations?|purchase orders?)\b/],
  ["a resume", /\b(?:cv|curriculum vitae|cover letter|resumes?)\b/],
  ["a contract", /\b(?:contracts?|agreements?|nda|lease|offer letter)\b/],
  ["a payslip", /\b(?:pay ?slips?|salary slips?)\b/],
  ["a presentation", /\b(?:presentations?|pitch deck|slide deck|slides)\b/],
  ["a passport", /\bpassports?\b/],
  ["a boarding pass", /\bboarding pass(?:es)?\b/],
];
/** "Resume the project" is not a document. It is one only at the end of the subject, or before "for" or "of". */
const RESUMING = /\bresumes?\b(?! ?$| (?:for|of|from|and)\b)/;
/** Onboarding is no kind of document, and most papers belong to it. One about money does not. */
const ONBOARDING = /\bonboarding\b/;
const FINANCE = /\b(?:finances?|financials?|budgets?|balance sheet|profit and loss)\b/;
const kindsIn = (text: string) => KINDS.filter(([, words]) => words.test(text)).map(([name]) => name);

/** The subject names one kind of document and every file's name names another. Nothing is said when either is unclear. */
export function documentDoubt({ subject, attachments = [] }: Pick<NonNullable<MailFollowup["draft"]>, "subject" | "attachments">): string {
  const about = words(subject).join(" ");
  const wanted = kindsIn(about);
  if (!attachments.length) return "";
  // "JaneDoe_Resume2024.pdf" is three words and a number.
  const names = attachments.map(({ name }) => words(name.replace(/\.[^.]+$/, "").replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")).join(" "));
  if (ONBOARDING.test(about) && !FINANCE.test(about) && names.every((name) => FINANCE.test(name) && !ONBOARDING.test(name)))
    return `The subject is about onboarding, but the ${names.length === 1 ? "file looks" : "files look"} like finance.`;
  if (wanted.length !== 1 || RESUMING.test(about)) return "";
  const kinds = names.map(kindsIn);
  if (kinds.some((found) => found.length !== 1 || found[0] === wanted[0])) return "";
  return attachments.length === 1
    ? `The subject is about ${wanted[0]}, but the file looks like ${kinds[0]![0]}.`
    : `The subject is about ${wanted[0]}, but the files look like something else.`;
}

/** The words promise a file and there is none. */
export const attachmentDoubt = ({ body, attachments }: Draft): string =>
  !attachments?.length && ATTACHED.test(ownWords(body).replace(NOT_MINE, "")) ? "Your message mentions an attachment, but no file is attached." : "";
