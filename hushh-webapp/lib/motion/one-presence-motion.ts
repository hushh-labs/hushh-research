/**
 * Centralized motion and state configuration for the One presence mascot.
 *
 * One pre-rendered MP4 loop per broad state. `connected` is the resting pose
 * (`idle.mp4`). The label shown beside the mascot names the specific job; the
 * video only follows the broad state, so a label change never restarts it.
 */

export const ONE_PRESENCE_STATES = [
  "connected",
  "connecting",
  "thinking",
  "working",
  "answering",
  "waiting",
] as const;

export type OnePresenceState = (typeof ONE_PRESENCE_STATES)[number];

export const ONE_PRESENCE_VIDEO_BASE = "/one-presence/video";

/**
 * `loop: false` plays once and then hands over to `connected`. `startSec` skips
 * lead-in that is blank white in the source clip, so the first frame the person
 * sees is the character, not an empty box.
 *
 * `restSec` holds the first frame, which faces the person, before the first
 * pass and again after every pass, and then plays the clip again. The idle clip
 * turns right and left and ends facing front, so the mascot looks at the person
 * for a moment between turns instead of turning without a pause. Such a clip
 * repeats on its own timer, so it is not a native loop.
 */
export const ONE_PRESENCE_VIDEO: Readonly<
  Record<OnePresenceState, { file: string; loop: boolean; startSec: number; restSec?: number }>
> = {
  connected: { file: "idle.mp4", loop: false, startSec: 0, restSec: 1 },
  connecting: { file: "connecting.mp4", loop: false, startSec: 0 },
  thinking: { file: "thinking.mp4", loop: true, startSec: 0 },
  working: { file: "working.mp4", loop: true, startSec: 0 },
  answering: { file: "answering.mp4", loop: true, startSec: 0 },
  waiting: { file: "waiting.mp4", loop: true, startSec: 0 },
};

export function onePresenceVideoSrc(state: OnePresenceState): string {
  return `${ONE_PRESENCE_VIDEO_BASE}/${ONE_PRESENCE_VIDEO[state].file}`;
}

export const ONE_PRESENCE_MOTION = {
  fadeMs: 180,
  /** `connecting` fades in over the idle pose, so a blank lead-in never shows. */
  connectingFadeInMs: 400,
  posterWaitMs: 150,
  minDwellMs: 320,
  easing: "var(--motion-ease-decelerate, ease-out)",
} as const;
