/**
 * Centralized motion and state configuration for the One presence mascot.
 *
 * Each broad state has pre-rendered native-alpha clips under
 * `/one-presence/video/alpha/`: HEVC-with-Alpha (`.mov`) for Apple WebKit /
 * iOS / Safari, VP9-with-Alpha (`.webm`, `yuva420p`, `alpha_mode=1`) for
 * desktop Chromium / Edge / Firefox, and animated WebP (`.webp`) for Android,
 * where a phone's hardware VP9 decoder can ignore the alpha plane and paint a
 * dark square behind the mascot. `connected` is the resting pose (`idle`). The label shown beside the mascot names the specific job; the
 * video only follows the broad state, so a label change never restarts it.
 */

import { ONE_PRESENCE_RESTING_STILL } from "./one-presence-resting-still";

export const ONE_PRESENCE_STATES = [
  "connected",
  "connecting",
  "thinking",
  "working",
  "answering",
  "waiting",
  "milestone",
] as const;

export type OnePresenceState = (typeof ONE_PRESENCE_STATES)[number];

export type OnePresenceAlphaVideoFormat = "hevc" | "vp9";
/** What the avatar plays: an alpha video, an animated image, or only the still. */
export type OnePresenceAlphaMode = OnePresenceAlphaVideoFormat | "webp" | "still";

export const ONE_PRESENCE_ALPHA_VIDEO_BASE = "/one-presence/video/alpha";
export const ONE_PRESENCE_POSTER_BASE = "/one-presence/poster";

/**
 * `loop: false` plays once and then hands over to `connected`. `startSec` skips
 * any lead-in frame so the first frame the person sees is the character, not an
 * empty surface.
 *
 * `restSec` holds the first frame, which faces the person, before the first
 * pass and again after every pass, and then plays the clip again. The idle clip
 * turns right and left and ends facing front, so the mascot looks at the person
 * for a moment between turns instead of turning without a pause. Such a clip
 * repeats on its own timer, so it is not a native loop. `rate` slows a clip
 * down without re-rendering it; the turn of the idle clip is calmer at 0.75.
 * An animated image cannot be timed from here, so the `.webp` files carry the
 * same loop, rest and rate inside them: change both together.
 *
 * `milestone` is a rare one-shot celebration (a star and a nod). It is never
 * trimmed, looped or re-timed.
 */
export const ONE_PRESENCE_VIDEO: Readonly<
  Record<OnePresenceState, { stem: string; loop: boolean; startSec: number; restSec?: number; rate?: number }>
> = {
  connected: { stem: "idle", loop: false, startSec: 0, restSec: 1.5, rate: 0.75 },
  connecting: { stem: "connecting", loop: false, startSec: 0 },
  thinking: { stem: "thinking", loop: true, startSec: 0 },
  working: { stem: "working", loop: true, startSec: 0 },
  answering: { stem: "answering", loop: true, startSec: 0 },
  waiting: { stem: "waiting", loop: true, startSec: 0 },
  milestone: { stem: "milestone", loop: false, startSec: 0 },
};

/** What a pose shows if its clip cannot be loaded: no error, no blank box. */
export const ONE_PRESENCE_FALLBACK: Readonly<Partial<Record<OnePresenceState, OnePresenceState>>> = {
  milestone: "answering",
};

/** The clips that play once and then hand over to the resting pose. */
export const ONE_PRESENCE_ONE_SHOT: readonly OnePresenceState[] = ["connecting", "milestone"];

/**
 * Length of one pass of the `.webp` clips that play once. An image reports no
 * end, so the avatar hands over after this long.
 */
export const ONE_PRESENCE_WEBP_PASS_MS: Readonly<Partial<Record<OnePresenceState, number>>> = {
  connecting: 3000,
  milestone: 2000,
};

/**
 * First frame of each clip, rendered once from the clip itself as a transparent
 * RGBA still. It is what the avatar shows until the video has presented a real
 * decoded frame (and the only artwork under reduced motion or engines without
 * alpha-video support), so it is the same artwork as the video and never an
 * older picture of the mascot. The header gets a small one and the profile
 * sheet a large one, so neither downloads more than it shows. The small resting
 * one is what chat opens on, so the bundle carries it.
 */
export function onePresencePosterSrc(state: OnePresenceState, presentation: "compact" | "profile" = "compact"): string {
  if (state === "connected" && presentation === "compact") return ONE_PRESENCE_RESTING_STILL;
  return `${ONE_PRESENCE_POSTER_BASE}/${presentation === "compact" ? "compact/" : ""}${state}.png`;
}

export function onePresenceHevcAlphaVideoSrc(state: OnePresenceState): string {
  return `${ONE_PRESENCE_ALPHA_VIDEO_BASE}/${ONE_PRESENCE_VIDEO[state].stem}.mov`;
}

export function onePresenceVp9AlphaVideoSrc(state: OnePresenceState): string {
  return `${ONE_PRESENCE_ALPHA_VIDEO_BASE}/${ONE_PRESENCE_VIDEO[state].stem}.webm`;
}

export function onePresenceAlphaVideoSrc(
  state: OnePresenceState,
  format: OnePresenceAlphaVideoFormat = "hevc",
): string {
  return format === "hevc"
    ? onePresenceHevcAlphaVideoSrc(state)
    : onePresenceVp9AlphaVideoSrc(state);
}

export function onePresenceWebpAlphaSrc(state: OnePresenceState): string {
  return `${ONE_PRESENCE_ALPHA_VIDEO_BASE}/${ONE_PRESENCE_VIDEO[state].stem}.webp`;
}

const webpClips = new Map<OnePresenceState, Promise<Blob>>();

/**
 * The bytes of an animated WebP, requested once and shared by every avatar. The
 * avatar needs the bytes, not the address: an image goes back to its first
 * frame only under a new address, and a new address made from these bytes costs
 * no second download.
 */
export function loadOnePresenceWebp(state: OnePresenceState): Promise<Blob> {
  const known = webpClips.get(state);
  if (known) return known;
  // eslint-disable-next-line no-restricted-syntax -- Bundled public artwork uses the same origin in web and native WebViews.
  const clip = fetch(onePresenceWebpAlphaSrc(state)).then(response => {
    if (!response.ok) throw new Error(`One presence clip ${state} answered ${response.status}`);
    return response.blob();
  });
  webpClips.set(state, clip);
  // A failed request is not kept, so the next avatar can try again.
  clip.catch(() => webpClips.delete(state));
  return clip;
}

export const ONE_PRESENCE_MOTION = {
  fadeMs: 180,
  /** `connecting` fades in over the idle pose, so a blank lead-in never shows. */
  connectingFadeInMs: 400,
  posterWaitMs: 150,
  minDwellMs: 320,
  easing: "var(--motion-ease-decelerate, ease-out)",
} as const;
