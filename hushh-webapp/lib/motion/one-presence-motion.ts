/**
 * Centralized motion and state configuration for the four-state One presence mascot
 * (`connected`, `thinking`, `working`, `answering`).
 */

export const ONE_PRESENCE_STATES = [
  "connected",
  "thinking",
  "working",
  "answering",
] as const;

export type OnePresenceState = (typeof ONE_PRESENCE_STATES)[number];

export const ONE_PRESENCE_MOTION = {
  fadeMs: 180,
  posterWaitMs: 150,
  minDwellMs: 320,
  loadDeadlineMs: 4500,
  retryDelayMs: 200,
  scrollResumeMs: 150,
  easing: "var(--motion-ease-decelerate, ease-out)",
} as const;
