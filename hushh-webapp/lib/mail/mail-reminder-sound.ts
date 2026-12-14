import {
  prepareOneLocationNotificationSound,
  ringingMailReminders,
  startMailReminderAlarm,
  stopMailReminderAlarm,
} from "@/lib/one-location/notification-sound";

/**
 * The sound a due Mail reminder makes while it waits on screen. It is the same tone Location uses, rung
 * on a gentle interval, and it belongs to the reminder prompt: it starts when a reminder appears, and
 * stops when that reminder is opened, snoozed, dismissed, or the vault locks. The owner can mute it; it
 * is on until they do. The setting is only a yes or no on this device, never mail content.
 */
const SETTING = "one.mail.reminder_sound";

export function reminderSoundOn(): boolean {
  try {
    return window.localStorage.getItem(SETTING) !== "off";
  } catch {
    return true;
  }
}

export function setReminderSoundOn(on: boolean): void {
  try {
    window.localStorage.setItem(SETTING, on ? "on" : "off");
  } catch {
    /* A browser that cannot keep it simply asks again next time. */
  }
}

/**
 * Makes the sound match what is waiting: one alarm for each reminder key in `keys` (none when muted),
 * and no alarm for a reminder that is no longer waiting.
 */
export function syncReminderAlarms(keys: readonly string[], on: boolean): void {
  const wanted = new Set(on ? keys : []);
  for (const ringing of ringingMailReminders()) {
    if (!wanted.has(ringing)) stopMailReminderAlarm(ringing);
  }
  for (const key of wanted) startMailReminderAlarm(key);
}

export function silenceReminderAlarms(): void {
  stopMailReminderAlarm();
}

/** Audio may only start after the owner has touched the page: ready it on the first tap or key press. */
export function primeReminderAudio(): () => void {
  prepareOneLocationNotificationSound();
  const events = ["pointerdown", "touchend", "keydown"] as const;
  for (const event of events) {
    window.addEventListener(event, prepareOneLocationNotificationSound, { capture: true, passive: true });
  }
  return () => {
    for (const event of events) window.removeEventListener(event, prepareOneLocationNotificationSound, true);
  };
}
