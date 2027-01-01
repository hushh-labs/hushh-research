// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import type { LocalNotice, LocalRepeat } from "../../../../lib/desktop/agent";
import type { LocalVault } from "../vault/vault";
import type { LocalAgent } from "./agent";
import { scheduleChange, taskChange } from "./records";
import type { Schedule, Task } from "./records";

const LOOK_EVERY = 20_000;
/** When a task has a day but no time. */
const MORNING = "T09:00";

/** This computer's time as 2027-01-31T09:00, so it can be compared as text. */
export function localTime(date: Date) {
  const two = (value: number) => String(value).padStart(2, "0");
  const day = `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
  return `${day}T${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** The first run after `now`, or null when it runs once. Runs missed in between are skipped. */
export function nextRun(at: string, repeat: LocalRepeat, now: Date) {
  if (repeat === "once") return null;
  const next = new Date(at);
  do {
    next.setDate(next.getDate() + (repeat === "weekly" ? 7 : 1));
  } while (next <= now || (repeat === "weekdays" && [0, 6].includes(next.getDay())));
  return localTime(next);
}

/** Runs scheduled prompts, reminds of tasks and lets One learn from finished chats. It only works while the vault is open. */
export class Planner {
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly vault: LocalVault,
    private readonly agent: LocalAgent,
    private readonly tell: (notice: LocalNotice) => void,
  ) {}

  start() {
    this.stop();
    this.timer = setInterval(() => void this.look().catch(console.error), LOOK_EVERY);
    void this.look().catch(console.error);
  }

  stop() {
    clearInterval(this.timer);
  }

  async look(now = new Date()) {
    const { opened } = this.vault;
    if (!opened) return;
    const time = localTime(now);

    const isDue = ({ dueAt, completed, reminded }: Task) =>
      dueAt && !completed && !reminded && (dueAt.includes("T") ? dueAt : dueAt + MORNING) <= time;
    const reminding = await this.agent.inOrder(async () => {
      const due = (await opened.list<Task>("task")).filter(isDue);
      if (due.length) await opened.write(due.map((task) => taskChange({ ...task, reminded: true })));
      return due.length > 0;
    });
    if (reminding) this.tell("task_due");

    if (this.agent.busy) return;
    // Claim the run on the same queue as migration, removal and edits.
    const schedule = await this.agent.inOrder(async () => {
      const schedules = await opened.list<Schedule>("schedule");
      const due = schedules.find((entry) => !entry.paused && entry.nextAt <= time);
      if (!due || this.agent.busy || this.vault.opened !== opened) return;
      const nextAt = nextRun(due.nextAt, due.repeat, now);
      await opened.write([
        nextAt
          ? scheduleChange({ ...due, nextAt, version: due.version + 1 })
          : { id: due.id, remove: true },
      ]);
      return due;
    });
    if (this.vault.opened !== opened) return;
    if (!schedule) {
      if (!(await this.agent.reviewOne(now)) && (await this.agent.makeFeed(now))) this.tell("feed_ready");
      return;
    }
    const done = await this.agent.runScheduled(schedule).catch(async (error: Error) => {
      if (error.message !== "AGENT_BUSY") throw error;
      // A question came first. The next look tries again.
      await this.agent.inOrder(async () => {
        const current = await opened.get<Schedule>(schedule.id);
        if (schedule.repeat === "once" ? !current : current?.version === schedule.version + 1 && !current.paused)
          await opened.write([scheduleChange(schedule)]);
      });
      return null;
    });
    if (done === null) return;
    this.tell(done ? "schedule_done" : "schedule_failed");
  }
}
