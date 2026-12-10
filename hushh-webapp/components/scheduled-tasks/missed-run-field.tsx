"use client";

import { useId } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { MissedRunPolicy } from "@/lib/services/pod-scheduled-tasks";

export function MissedRunField({ value, onChange, disabled }: {
  value: MissedRunPolicy;
  onChange: (policy: MissedRunPolicy) => void;
  disabled: boolean;
}) {
  const id = useId();
  return (
    <div className="grid gap-1.5 text-sm">
      <label htmlFor={id}>Missed runs</label>
      <Select value={value} onValueChange={value => onChange(value as MissedRunPolicy)} disabled={disabled}>
        <SelectTrigger id={id} aria-describedby={`${id}-help`}><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="skip">Skip</SelectItem>
          <SelectItem value="run_latest_once">Run latest once</SelectItem>
        </SelectContent>
      </Select>
      <p id={`${id}-help`} className="text-xs text-muted-foreground">
        Runs become missed after 5 minutes. Run latest once can catch up on one run from the past 24 hours.
      </p>
    </div>
  );
}
