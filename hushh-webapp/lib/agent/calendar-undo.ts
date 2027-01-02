import { notifyCalendarChanged } from "@/lib/calendar/calendar-refresh";
import { GoogleCalendarService } from "@/lib/services/google-calendar-service";
import { GoogleCalendarError } from "@/lib/services/google-calendar-transport";
import { vaultUnlockPrompt } from "@/lib/vault/vault-copy";

/** The server's ready-made way back from one Calendar change. It works once, for a few minutes. */
export type CalendarUndo = {
  proposalId: string;
  accountId: string;
  /** What Undo itself does: take a new event off, move one back, or book a cancelled one again. */
  action: "create" | "reschedule" | "cancel";
  title: string;
  expiresAt: string;
  tellsGuests: boolean;
};

export function readCalendarUndo(value: unknown, change: { accountId: string; title: string }): CalendarUndo | null {
  const undo = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const { proposal_id: proposalId, action, expires_at: expiresAt, tells_guests: tellsGuests } = undo;
  if (typeof proposalId !== "string" || !proposalId || typeof expiresAt !== "string" ||
      !(Date.parse(expiresAt) > Date.now()) || tellsGuests !== false ||
      (action !== "create" && action !== "reschedule" && action !== "cancel")) return null;
  return { proposalId, action, expiresAt, tellsGuests, ...change };
}

const DONE: Record<CalendarUndo["action"], (title: string) => string> = {
  create: title => `Booked ${title} again.`,
  reschedule: title => `Undone. ${title} is back as it was.`,
  cancel: title => `Undone. ${title} is off your calendar.`,
};

export async function runCalendarUndo(undo: CalendarUndo, vaultOwnerToken: string, userId: string): Promise<string> {
  if (undo.tellsGuests !== false) throw new Error("Guests were already notified. Review a new change instead.");
  await GoogleCalendarService.executeProposal({
    vaultOwnerToken, userId, proposalId: undo.proposalId, accountId: undo.accountId, reviewContract: 1,
  });
  notifyCalendarChanged(userId);
  return DONE[undo.action](undo.title);
}

/** Why an Undo did not go through, and whether tapping it again could still help. */
export function calendarUndoFailure(error: unknown): { text: string; over: boolean } {
  const reason = (error as { reasonCode?: string } | null)?.reasonCode;
  if (reason === "calendar_undo_out_of_date") {
    return { text: "This event changed after that, so nothing was undone.", over: true };
  }
  if (reason === "vault_locked") return { text: vaultUnlockPrompt("and try again."), over: false };
  if (error instanceof GoogleCalendarError && error.status === 429) {
    return { text: "Google Calendar is busy right now. Try again in a minute.", over: false };
  }
  if (error instanceof GoogleCalendarError && error.status < 500) {
    return { text: "This can’t be undone any more. Ask One to change it instead.", over: true };
  }
  // It may still have gone through, so a second tap must not be the next step.
  return { text: "Google Calendar didn’t confirm this. Check Calendar before trying again.", over: true };
}
