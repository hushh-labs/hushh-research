"use client";

import { useEffect, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { MorphyCombobox } from "@/lib/morphy-ux/ui/searchable-combobox";
import { localScheduleInput } from "@/lib/agent/file-schedule-proposal";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import type { PodScheduledTasksClient, ScheduleOccurrence, ScheduledTask } from "@/lib/services/pod-scheduled-tasks";

type Change = "skip_occurrence" | "reschedule_occurrence";

export function ScheduleOccurrenceDialog({ task, client, busy, open, onOpenChange, onConfirm }: {
  task: ScheduledTask;
  client: PodScheduledTasksClient;
  busy: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (operation: Change, originalRunAt: number, runAt?: number) => Promise<boolean | undefined>;
}) {
  const [options, setOptions] = useState<ScheduleOccurrence[] | null>(null);
  const [originalAt, setOriginalAt] = useState(0);
  const [change, setChange] = useState<Change>("skip_occurrence");
  const [when, setWhen] = useState("");
  const [error, setError] = useState("");
  const changeName = useId();
  const runSelectId = useId();
  useEffect(() => {
    if (!open) return;
    const work = new AbortController();
    setOptions(null);
    setOriginalAt(0);
    setChange("skip_occurrence");
    setWhen("");
    setError("");
    void client.occurrenceOptions(task, work.signal).then(slots => {
      if (!work.signal.aborted) setOptions(slots);
    }, () => {
      if (!work.signal.aborted) setError("Couldn't load upcoming runs. Refresh Tasks and try again.");
    });
    return () => work.abort();
  }, [client, open, task]);

  const close = () => {
    if (!busy) onOpenChange(false);
    return true;
  };
  useBackLayer(ROUTES.ONE_TASKS, open ? 3 : 0, close);
  const selected = options?.find(slot => slot.original_at === originalAt);
  const moving = change === "reschedule_occurrence";
  const runAt = Math.floor(Date.parse(when) / 1000);
  const validTime = runAt >= Date.now() / 1000 + 60 && runAt < task.authorization_expires_at &&
    runAt !== selected?.effective_at && localScheduleInput(runAt * 1000) === when;
  const formatter = new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium", timeStyle: "short", timeZone: task.timezone,
  });
  const label = (slot: ScheduleOccurrence) => {
    const due = formatter.format(slot.effective_at * 1000);
    return slot.effective_at === slot.original_at
      ? due
      : `${due} (moved from ${formatter.format(slot.original_at * 1000)})`;
  };

  return (
    <Dialog modal open={open} onOpenChange={value => { if (!busy) onOpenChange(value); }}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="compact" disabled={busy}>Manage a run</Button>
      </DialogTrigger>
      <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Manage a scheduled run</DialogTitle>
          <DialogDescription>Choose an upcoming run to skip or move. The other runs keep their schedule.</DialogDescription>
        </DialogHeader>
        <form className="grid gap-4" onSubmit={async event => {
          event.preventDefault();
          if (!busy && selected && (!moving || validTime) &&
              await onConfirm(change, selected.original_at, moving ? runAt : undefined)) onOpenChange(false);
        }}>
          {options ? (
            options.length ? (
              <>
                <div className="grid gap-1.5 text-sm">
                  <label htmlFor={runSelectId}>Scheduled run ({task.timezone})</label>
                  <MorphyCombobox
                    id={runSelectId}
                    value={originalAt ? String(originalAt) : ""}
                    placeholder="Choose a run"
                    disabled={busy}
                    options={options.map(slot => ({
                      value: String(slot.original_at),
                      label: label(slot),
                    }))}
                    onValueChange={val => {
                      const chosen = options.find(slot => slot.original_at === Number(val));
                      setOriginalAt(chosen?.original_at ?? 0);
                      setWhen(chosen ? localScheduleInput(chosen.effective_at * 1000) : "");
                    }}
                  />
                </div>
                <fieldset className="flex flex-wrap gap-4 text-sm" disabled={busy || !selected}>
                  <legend>Change</legend>
                  <label className="flex items-center gap-2">
                    <input type="radio" name={changeName} checked={!moving} onChange={() => setChange("skip_occurrence")} /> Skip
                  </label>
                  <label className="flex items-center gap-2">
                    <input type="radio" name={changeName} checked={moving} onChange={() => setChange("reschedule_occurrence")} /> Move
                  </label>
                </fieldset>
                {moving && (
                  <label className="grid gap-1.5 text-sm">
                    New time ({Intl.DateTimeFormat().resolvedOptions().timeZone})
                    <Input type="datetime-local" required value={when} disabled={busy}
                      onChange={event => setWhen(event.target.value)} />
                  </label>
                )}
              </>
            ) : <p role="status" className="text-sm">No upcoming runs to change.</p>
          ) : error ? <p role="alert" className="text-sm">{error}</p>
            : <p role="status" className="text-sm">Loading upcoming runs…</p>}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={busy} onClick={close}>Cancel</Button>
            <Button type="submit" disabled={busy || !selected || (moving && !validTime)}>
              {moving ? "Confirm new time" : "Skip this run"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
