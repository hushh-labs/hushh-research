import { Button } from "@/components/ui/button";
import type { CalendarPermission } from "@/lib/calendar/calendar-permissions";

export function CalendarPermissionList({ permissions, allowChanges }: {
  permissions: readonly CalendarPermission[];
  /** Present only when Google has not granted edit access; opens Google sign-in. */
  allowChanges?: { disabled: boolean; run: () => void };
}) {
  return (
    <div role="group" className="divide-y rounded-lg border border-border px-3 text-sm" aria-label="Calendar permissions">
      <dl className="divide-y">
        {permissions.map(permission => (
          <div key={permission.id} className="flex min-h-11 flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2">
            <dt>{permission.label}</dt>
            <dd className="text-muted-foreground">{permission.status}</dd>
          </div>
        ))}
      </dl>
      {allowChanges ? (
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-3">
          <p className="min-w-0 flex-1 basis-48 text-muted-foreground">
            Let One create, reschedule and cancel events. You still confirm each change.
          </p>
          <Button variant="outline" size="row" data-connector-action="allow-changes" disabled={allowChanges.disabled} onClick={allowChanges.run}>
            Allow changes
          </Button>
        </div>
      ) : null}
    </div>
  );
}
