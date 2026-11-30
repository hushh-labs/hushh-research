import { CalendarAgentPage } from "@/components/calendar/calendar-agent-page";
import { NativeGoogleOAuthReturn } from "@/components/calendar/native-google-oauth-return";

/** Calendar is a first-class One agent, not a profile integration. */
export default function CalendarPage() {
  // The native Mail connection for a secondary account needs this adapter to learn
  // the signed-in owner; without it the connection never starts in the app.
  return <><NativeGoogleOAuthReturn /><CalendarAgentPage /></>;
}
