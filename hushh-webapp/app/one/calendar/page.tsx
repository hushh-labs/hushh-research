import { CalendarAgentPage } from "@/components/calendar/calendar-agent-page";
import { NativeGoogleOAuthReturn } from "@/components/calendar/native-google-oauth-return";
import { PausedCapabilityRedirect } from "@/components/onboarding/paused-capability-redirect";
import { ROUTES } from "@/lib/navigation/routes";
import { isOneCapabilityEnabled } from "@/lib/onboarding/one-capabilities";

/** Calendar is a first-class One agent, not a profile integration. */
export default function CalendarPage() {
  if (!isOneCapabilityEnabled("calendar")) {
    return <PausedCapabilityRedirect href={ROUTES.ONE_HOME} label="Opening One…" />;
  }
  // The native Mail connection for a secondary account needs this adapter to learn
  // the signed-in owner; without it the connection never starts in the app.
  return <><NativeGoogleOAuthReturn /><CalendarAgentPage /></>;
}
