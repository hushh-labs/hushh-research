// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";

import { Trash2 } from "@/components/icons";
import { ConfirmDialog } from "@/components/local-one/confirm-dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import type { LocalAgentBridge, LocalPlans, LocalRepeat } from "@/lib/desktop/agent";

const REPEATS: Record<LocalRepeat, string> = {
  once: "Once",
  daily: "Every day",
  weekdays: "Every weekday",
  weekly: "Every week",
};

function when(at: string) {
  const timed = at.includes("T");
  return new Date(timed ? at : `${at}T12:00`).toLocaleString(undefined, {
    dateStyle: "medium",
    ...(timed && { timeStyle: "short" }),
  });
}

/** The person's tasks, and the prompts One runs by itself. */
export function LocalPlansSheet({
  agent,
  open,
  onOpenChange,
}: {
  agent: LocalAgentBridge;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [{ tasks, schedules }, setPlans] = useState<LocalPlans>({ tasks: [], schedules: [] });
  const [removing, setRemoving] = useState<{ id: string; title: string } | null>(null);
  const load = useCallback(() => void agent.listPlans().then(setPlans), [agent]);

  useEffect(() => {
    if (!open) return;
    load();
    return agent.onNotice(load);
  }, [agent, load, open]);

  const change = (work: Promise<void>) => void work.then(load);
  const waiting = tasks.filter(({ completed }) => !completed);
  const done = tasks.filter(({ completed }) => completed);

  return (
    <Sheet open={open} onOpenChange={onOpenChange} modal>
      <SheetContent side="right" className="flex w-full flex-col gap-4 sm:max-w-lg">
        <SheetHeader>
          <SheetTitle>Tasks</SheetTitle>
          <SheetDescription>
            Ask One to add a task or to do something on a schedule. Reminders and schedules work
            while One is open and unlocked.
          </SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 space-y-6 overflow-y-auto px-4 pb-4">
          {tasks.length || schedules.length ? null : (
            <p className="text-sm text-muted-foreground">Nothing here yet.</p>
          )}
          {[
            { title: "To do", list: waiting },
            { title: "Done", list: done },
          ].map(({ title, list }) => (
            <Group key={title} title={title} empty={!list.length}>
              {list.map((task) => (
                <Row
                  key={task.id}
                  title={task.title}
                  detail={task.dueAt && when(task.dueAt)}
                  onRemove={() => setRemoving(task)}
                >
                  <Checkbox
                    aria-label={task.title}
                    checked={task.completed}
                    onCheckedChange={(checked) =>
                      change(agent.setTaskCompleted(task.id, checked === true))
                    }
                  />
                </Row>
              ))}
            </Group>
          ))}
          <Group title="Scheduled" empty={!schedules.length}>
            {schedules.map((schedule) => (
              <Row
                key={schedule.id}
                title={schedule.title}
                detail={`${REPEATS[schedule.repeat]}, next ${when(schedule.nextAt)}`}
                onRemove={() => setRemoving(schedule)}
              />
            ))}
          </Group>
        </div>
        <ConfirmDialog
          open={removing !== null}
          title="Remove this?"
          text={`“${removing?.title ?? ""}” will be gone for good.`}
          action="Remove"
          onCancel={() => setRemoving(null)}
          onConfirm={() => {
            if (removing) change(agent.removePlan(removing.id));
            setRemoving(null);
          }}
        />
      </SheetContent>
    </Sheet>
  );
}

function Group({ title, empty, children }: { title: string; empty: boolean; children: ReactNode }) {
  if (empty) return null;
  return (
    <section>
      <h3 className="pb-1 text-sm font-semibold text-muted-foreground">{title}</h3>
      <ul>{children}</ul>
    </section>
  );
}

function Row({
  title,
  detail,
  onRemove,
  children,
}: {
  title: string;
  detail: string;
  onRemove: () => void;
  children?: ReactNode;
}) {
  return (
    <li className="flex min-h-12 items-center gap-3 border-b border-border/60 py-2">
      {children}
      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <p>{title}</p>
        {detail ? <p className="text-sm text-muted-foreground">{detail}</p> : null}
      </div>
      <button
        type="button"
        aria-label={`Remove ${title}`}
        onClick={onRemove}
        className="grid size-9 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-foreground/10"
      >
        <Trash2 aria-hidden className="size-4" />
      </button>
    </li>
  );
}
