/** What the owner is told when their pod will not take an approved send. Never a code. */
const REFUSALS: Readonly<Record<string, string>> = {
  SCHEDULE_REQUEST_CONFLICT: "A follow-up is already on record for this.",
  SCHEDULE_TIME_REFUSED: "That time has passed. Choose a later time.",
  SCHEDULE_AUTHORIZATION_HORIZON_REFUSED: "That time is too far ahead. Choose an earlier time.",
  SCHEDULE_NEW_APPROVAL_REQUIRED: "Approve this send again.",
  SCHEDULE_GMAIL_MANAGE_REQUIRED: "Allow One to send from this Gmail account, then try again.",
  SCHEDULE_MAIL_APPROVAL_INVALID: "This email changed. Open the follow-up again.",
  SCHEDULE_MAIL_ENVELOPE_CHANGED: "This email changed. Open the follow-up again.",
  SCHEDULE_DRAFT_ALREADY_SCHEDULED: "This email is already scheduled. Cancel the scheduled email first to choose another time.",
  SCHEDULE_DRAFT_ALREADY_SENT: "This email was already sent, so it was not scheduled.",
  SCHEDULE_MAIL_FILES_EXPIRED: "An attachment is no longer available, so nothing was scheduled. Remove it, attach it again and try again.",
  SCHEDULE_MAIL_FILES_NOT_KEPT: "Your files could not be stored until that time, so nothing was scheduled. Try again, or send it now.",
  SCHEDULE_LIMIT_REACHED: "Too many sends are waiting. Try again when one has gone.",
  SCHEDULE_OUTCOME_UNCERTAIN: "The last send could not be confirmed. Check your Sent mail first.",
  SCHEDULE_OWNER_POD_REQUIRED: "Sending is not available right now. Try again soon.",
  SCHEDULE_MODEL_UNAVAILABLE: "Sending is not available right now. Try again soon.",
  // The app's own checks: nothing was handed to the pod.
  SCHEDULE_OWNER_CHANGED: "Your sign-in was refreshed, so this was not scheduled. Try again.",
  SCHEDULE_OWNER_POD_CHANGED: "Your private agent changed, so this was not scheduled. Try again.",
  SCHEDULE_UNAVAILABLE: "Sending later is not available here. Send it now or save a draft.",
};

const FALLBACK = "This send could not be scheduled. Try again.";

/** One short sentence for a refusal code. A code that is not known, or not a code, gets the general sentence. */
export function sendRefusal(code: string): string {
  return REFUSALS[code] ?? FALLBACK;
}

/** The owner's words for any failure while approving a send. */
export function sendFailure(cause: unknown, code?: string, fallback = FALLBACK): string {
  if (code) return sendRefusal(code);
  const message = cause instanceof Error ? cause.message : "";
  // A readable sentence from the app is shown as it is; anything shaped like a code is not.
  return message && !/^[A-Z][A-Z0-9_]{3,}$/.test(message) ? message : REFUSALS[message] ?? fallback;
}
