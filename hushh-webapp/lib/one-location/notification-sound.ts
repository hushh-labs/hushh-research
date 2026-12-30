let context: AudioContext | null = null;
const activeTones = new Map<() => void, string | undefined>();
const emergencyGrants = new Set<string | undefined>();
let emergencyLoop: ReturnType<typeof setInterval> | undefined;
let emergencySounded = false;
let vibrationGrant: string | undefined;
let vibrating = false;

export function stopOneLocationNotificationSound(grantId?: string): void {
  if (grantId) emergencyGrants.delete(grantId);
  else emergencyGrants.clear();
  if (emergencyGrants.size === 0 && emergencyLoop !== undefined) {
    clearInterval(emergencyLoop);
    emergencyLoop = undefined;
    emergencySounded = false;
  }
  for (const [stop, owner] of activeTones) {
    if (!grantId || owner === grantId || (owner === undefined && emergencyGrants.size === 0)) stop();
  }
  if (vibrating && (!grantId || vibrationGrant === grantId || emergencyGrants.size === 0)) {
    vibrating = false;
    try { navigator.vibrate(0); } catch { /* Device policy. */ }
  }
}

const unlockEvents = ["pointerdown", "touchend", "keydown"] as const;
let owners = 0;
let locationOwners = 0;
let listening = false;
let foreground = false;

function syncUnlockListeners(): void {
  const needed = owners > 0 && context?.state !== "running";
  if (needed === listening) return;
  listening = needed;
  for (const event of unlockEvents) {
    if (needed) window.addEventListener(event, prepareOneLocationNotificationSound, { capture: true, passive: true });
    else window.removeEventListener(event, prepareOneLocationNotificationSound, true);
  }
}

export function prepareOneLocationNotificationSound(): void {
  if (typeof window === "undefined") return;
  const Audio = window.AudioContext ||
    (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Audio) return;
  try {
    if (!context || context.state === "closed") {
      context = new Audio();
      context.onstatechange = syncUnlockListeners;
    }
    if (context.state !== "running") void context.resume().catch(() => undefined);
  } catch {
    // Device sound policy remains authoritative; the system alert is the fallback.
  }
  syncUnlockListeners();
}

function onVisibility(event: Event): void {
  const visible = event.type !== "pagehide" && document.visibilityState === "visible";
  if (visible === foreground) return;
  foreground = visible;
  if (visible) prepareOneLocationNotificationSound();
}

export function retainNotificationAudio(owner: "location" | "mail"): () => void {
  if (owner === "location") locationOwners++;
  if (++owners === 1) {
    foreground = document.visibilityState === "visible";
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pageshow", onVisibility);
    window.addEventListener("pagehide", onVisibility);
    prepareOneLocationNotificationSound();
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (owner === "location" && --locationOwners === 0) stopOneLocationNotificationSound();
    if (--owners > 0) return;
    syncUnlockListeners();
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pageshow", onVisibility);
    window.removeEventListener("pagehide", onVisibility);
    const previous = context;
    context = null;
    if (previous) previous.onstatechange = null;
    if (previous && previous.state !== "closed") void previous.close().catch(() => undefined);
  };
}

export function installOneLocationNotificationSound(): () => void {
  return retainNotificationAudio("location");
}

/** Never queue a tone in a suspended context: it could ring after Stop/unlock. */
function playTone(shareKind?: string | null, grantId?: string): boolean {
  const emergency = String(shareKind || "").trim().toLowerCase() === "sos";
  // Vibration remains available even when Web Audio is absent or suspended.
  if (emergency && typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
    try {
      vibrating = navigator.vibrate([240, 120, 240, 120, 520]);
      vibrationGrant = grantId;
    } catch { /* Device policy. */ }
  }
  prepareOneLocationNotificationSound();
  const audio = context;
  if (!audio || audio.state !== "running") return false;
  try {
    const tone = audio.createOscillator();
    const gain = audio.createGain();
    const start = audio.currentTime;
    tone.type = emergency ? "square" : "sine";
    if (emergency) {
      for (const offset of [0, 0.34, 0.68]) {
        const pulse = start + offset;
        tone.frequency.setValueAtTime(980, pulse);
        tone.frequency.exponentialRampToValueAtTime(620, pulse + 0.2);
        gain.gain.setValueAtTime(0.0001, pulse);
        gain.gain.exponentialRampToValueAtTime(0.1, pulse + 0.025);
        gain.gain.setValueAtTime(0.1, pulse + 0.15);
        gain.gain.exponentialRampToValueAtTime(0.0001, pulse + 0.24);
      }
    } else {
      tone.frequency.setValueAtTime(880, start);
      tone.frequency.exponentialRampToValueAtTime(660, start + 0.12);
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.08, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.22);
    }
    tone.connect(gain);
    gain.connect(audio.destination);
    let finished = false;
    const cleanup = () => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      activeTones.delete(cleanup);
      tone.disconnect();
      gain.disconnect();
      tone.onended = null;
      try { tone.stop(); } catch { /* Already stopped. */ }
    };
    // The wall-clock deadline also disconnects audio interrupted mid-tone.
    const deadline = setTimeout(cleanup, emergency ? 1000 : 300);
    activeTones.set(cleanup, grantId);
    tone.onended = cleanup;
    tone.start(start);
    tone.stop(start + (emergency ? 0.94 : 0.24));
    return true;
  } catch {
    return false;
  }
}

/** Admission checks freshness once. Only acknowledgement/disposal ends the loop. */
export function playOneLocationNotificationSound(
  shareKind?: string | null,
  grantId?: string,
  expiresAt?: number,
): boolean {
  const emergency = String(shareKind || "").trim().toLowerCase() === "sos";
  if (!emergency) return playTone(shareKind, grantId);
  if (typeof document === "undefined" ||
      (expiresAt !== undefined && (!Number.isFinite(expiresAt) || expiresAt <= Date.now()))) return false;
  emergencyGrants.add(grantId);
  if (emergencyLoop !== undefined) return emergencySounded && context?.state === "running";
  // Multiple pending grants share one siren; acknowledging one cannot silence
  // the remaining grants or multiply the volume with overlapping oscillators.
  emergencySounded = playTone(shareKind);
  emergencyLoop = setInterval(() => {
    // A temporarily suspended AudioContext must not discard an unacknowledged
    // alert. A later user gesture/foreground transition can unlock it again.
    emergencySounded = playTone(shareKind);
  }, 1500);
  return emergencySounded;
}

// --- an unacknowledged reminder rings until it is answered ---------------------------------------------------
//
// The same context and the same tone as above, repeated on a gentle interval for as long as a reminder is
// waiting on screen, and no longer than MAIL_ALARM_MAX_RINGS. A tone that could not sound because the browser
// still holds audio suspended is simply tried again on the next beat, so it rings as soon as the owner's next
// tap unlocks audio. Ringing is best effort: the persistent prompt on screen is the reminder, the sound is
// added to it.
const MAIL_ALARM_PERIOD_MS = 2500;
const MAIL_ALARM_MAX_RINGS = 12;
const mailAlarms = new Map<string, ReturnType<typeof setInterval>>();

/** Starts one alarm for a reminder. A second start for the same key does nothing: one sound per reminder. */
export function startMailReminderAlarm(key: string): void {
  if (typeof window === "undefined" || mailAlarms.has(key)) return;
  let rings = 0;
  const ring = () => {
    rings += 1;
    playTone(null);
    if (rings >= MAIL_ALARM_MAX_RINGS) stopMailReminderAlarm(key);
  };
  mailAlarms.set(key, setInterval(ring, MAIL_ALARM_PERIOD_MS));
  ring();
}

/** Stops one reminder's alarm, or every alarm when no key is given. */
export function stopMailReminderAlarm(key?: string): void {
  for (const [held, timer] of mailAlarms) {
    if (key === undefined || held === key) {
      clearInterval(timer);
      mailAlarms.delete(held);
    }
  }
}

/** The reminders that are ringing now. */
export function ringingMailReminders(): string[] {
  return [...mailAlarms.keys()];
}
