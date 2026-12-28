/** Made-up calendar behind the invitations in the Inbox: one waits, one overlaps, one is answered, one is unknown. */
import type { CalendarInvitation } from "@/lib/services/google-calendar-service";
import { INVITED } from "./mail-inbox-boundaries";

export * from "../../lib/calendar/calendar-invitations-resource";
export * from "../../lib/calendar/invitation-review";
export * from "../../lib/services/private-google-connections";

const hex = (index: number) => INVITED[index] ?? index.toString(16).repeat(64);
const event = (index: number, over: object = {}) => ({
  mail_ref: hex(index), review_ref: hex(index), review_revision: hex(9), can_respond: true, response_status: "needsAction", conflicts: [], ...over,
}) as unknown as CalendarInvitation;
const wait = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

export const privateGoogleAccounts = async () => [
  { accountId: "work", isDefault: true, credentialId: "k", email: "neha@northwind.example", capabilities: { read: true, manage: true } },
];
export const invitationResourceKey = () => "invitations";
export async function loadInvitationResource() {
  // The specs measure the rows before this comes back, then after.
  await new Promise<void>((resolve) => { (window as unknown as { __calendar: () => void }).__calendar = resolve; });
  return {
    complete: true, start_at: "", end_at: "",
    events: [event(1), event(3, { conflicts: [{}], conflict_summary: "Overlaps Quarterly planning with the whole research partnerships team" }), event(5, { response_status: "accepted" })],
    review: { chat: "calendar-invitations", card: `${Math.floor(Date.now() / 1000)}.${"a".repeat(24)}`, total: 2, rows: [1, 3].map((index) => ({ ref: hex(index), revision: hex(9), proof: hex(8) })) },
  };
}
export async function submitInvitations(_session: unknown, [{ event: { review_ref: ref }, choice }]: { event: { review_ref: string }; choice: { response: string; scope: string } }[]) {
  await wait(60);
  return [{ ref, scope: choice.scope, response: choice.response, attempt: 0, status: choice.response, undo_until: Date.now() / 1000 + 1800 }];
}
export const undoReply = async (_session: unknown, result: object) => ({ ...result, status: "needsAction" });
