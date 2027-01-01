import type { CalendarInvitation } from "@/lib/services/google-calendar-service";
import { allDayInvitationLabel, intervalOf, organizerFirstName } from "./calendar-invitation-model";
import { ownerFirstName } from "./calendar-invitation-replies";
import { timeWords } from "./calendar-proposal-mail";
import type { Decision, Scope } from "./invitation-review";
import { nextDate } from "./invitation-series";

/**
 * The email that goes to the organizer with an answer. Google does not always tell an organizer who
 * replied, so One writes it in the owner's words and the owner reads, edits and sends it.
 */

/** Why the owner can't come: the word on the button, and the sentence it puts in the email. */
export const DECLINE_REASONS = [
  { label: "Another commitment", sentence: "I have another commitment." },
  { label: "Travelling", sentence: "I’ll be travelling." },
] as const;

export function answerSubject(event: Pick<CalendarInvitation, "title">): string {
  return Array.from(`Re: ${event.title?.trim() || "Meeting"}`).slice(0, 256).join("").trim();
}

export function answerBody({ event, answer, scope = "instance", zone, ownerName, reason }: {
  event: CalendarInvitation; answer: Decision; scope?: Scope; zone: string; ownerName?: string | null; reason?: string;
}): string {
  const title = event.title?.trim(), span = intervalOf(event.start, event.end);
  const when = allDayInvitationLabel(event) || (span ? timeWords(span.start, span.end, zone) : "");
  const one = title ? `“${title}”` : "the meeting";
  const meeting = scope === "series" ? (title ? `all the “${title}” meetings` : "all the meetings")
    : scope === "following" ? `${one} from ${nextDate(event)} onwards` : `${one}${when ? ` on ${when}` : ""}`;
  const words = answer === "accepted" ? `Yes, I’ll be there for ${meeting}.`
    : answer === "declined" ? [`Sorry, I can’t make ${meeting}.`, DECLINE_REASONS.find(item => item.label === reason)?.sentence].filter(Boolean).join(" ")
      : `I may be able to join ${meeting}. I’ll confirm soon.`;
  const first = event.organizer?.displayName || event.organizer?.email ? ownerFirstName(organizerFirstName(event.organizer)) : "", owner = ownerFirstName(ownerName);
  return [first ? `Hi ${first},` : "Hello,", words, owner && `Best regards,\n${owner}`].filter(Boolean).join("\n\n");
}
