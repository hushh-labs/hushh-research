import { invalidateInvitationSnapshots } from "./calendar-invitations-resource";
import { invalidateInsightsSnapshots } from "./calendar-insights-resource";
import { invalidateScheduleSnapshots } from "./calendar-schedule-resource";
import { CacheService } from "@/lib/services/cache-service";
import { markCalendarWrite } from "@/lib/services/google-calendar-transport";

export const calendarRefreshKey = (ownerId: string) => `calendar-schedule-refresh:${ownerId}`;

/** Publish only after the provider confirms a mutation; invitation snapshots are invalidated. */
export function notifyCalendarChanged(ownerId: string) {
  markCalendarWrite();
  invalidateInvitationSnapshots(ownerId);
  invalidateInsightsSnapshots(ownerId);
  invalidateScheduleSnapshots(ownerId);
  CacheService.getInstance().invalidatePattern("calendar_prep_range_");
  CacheService.getInstance().invalidatePattern("calendar_booking_workspace_");
  CacheService.getInstance().set(calendarRefreshKey(ownerId), Date.now(), 60_000);
}
