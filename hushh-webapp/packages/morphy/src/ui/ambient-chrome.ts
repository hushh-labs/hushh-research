import { afterMotion, isMotionActive } from "../physics/motion-activity";

export type AmbientChromeEdge = "top" | "bottom";
export type Rgb = [number, number, number];
type Oklch = [number, number, number];

export const AMBIENT_CHROME_MASK_ATTR = "data-ambient-chrome-mask";
export const AMBIENT_CHROME_IGNORE_ATTR = "data-ambient-chrome-ignore";
/** Marks a real full-viewport painted route surface, never a neutral scaffold. */
export const AMBIENT_CHROME_FULL_BLEED_ATTR = "data-ambient-full-bleed";
/** Publishes whether the surface directly beneath the top chrome is dark or light. */
export const AMBIENT_CHROME_TOP_SURFACE_ATTR =
  "data-ambient-chrome-top-surface";
export type AmbientChromeSurfaceTone = "dark" | "light";
/** Keep the foreground, wordmark, and native system-bar contrast decision aligned. */
export const AMBIENT_CHROME_DARK_LIGHTNESS_THRESHOLD = 0.55;

const fixedSurfaces: { tone: AmbientChromeSurfaceTone }[] = [];
const surfaceListeners = new Set<() => void>();

export function fixedTopSurface() {
  return fixedSurfaces.at(-1)?.tone;
}

export function subscribeFixedTopSurface(listener: () => void) {
  surfaceListeners.add(listener);
  return () => surfaceListeners.delete(listener);
}

export function claimFixedTopSurface(tone: AmbientChromeSurfaceTone) {
  const surface = { tone };
  fixedSurfaces.push(surface);
  surfaceListeners.forEach((notify) => notify());
  return () => {
    const index = fixedSurfaces.indexOf(surface);
    if (index < 0) return;
    fixedSurfaces.splice(index, 1);
    surfaceListeners.forEach((notify) => notify());
  };
}

const TRANSIENT_OVERLAY_SELECTOR = [
  `[${AMBIENT_CHROME_IGNORE_ATTR}]`,
  '[data-testid="one-voice-edge-glow"]',
  '[data-slot="dialog-overlay"]',
  '[data-slot="alert-dialog-overlay"]',
  "[data-radix-popper-content-wrapper]",
  '[role="dialog"]',
].join(", ");

export const AMBIENT_CHROME_VARS = {
  top: {
    background: "--ambient-chrome-top-bg",
    foreground: "--ambient-chrome-top-fg",
  },
  bottom: {
    background: "--ambient-chrome-bottom-bg",
    foreground: "--ambient-chrome-bottom-fg",
  },
} as const;

export function resolveAmbientChromeSurfaceTone(
  lightness: number | null,
): AmbientChromeSurfaceTone {
  return (lightness ?? 1) < AMBIENT_CHROME_DARK_LIGHTNESS_THRESHOLD
    ? "dark"
    : "light";
}

export function ambientChromeMaskAttr(edge: AmbientChromeEdge) {
  return { [AMBIENT_CHROME_MASK_ATTR]: edge } as const;
}

/** Use this on a route-owned full-bleed surface that intentionally paints below chrome. */
export function ambientChromeFullBleedAttr() {
  return { [AMBIENT_CHROME_FULL_BLEED_ATTR]: "" } as const;
}

export function parseCssRgb(value: string): Rgb | null {
  const match = value.match(/rgba?\(([^)]+)\)/);
  if (!match?.[1]) return null;
  const values = match[1]
    .trim()
    .replace(/\s*\/\s*/, " ")
    .split(/[\s,]+/);
  const [r, g, b] = values
    .slice(0, 3)
    .map((part) => Number.parseFloat(part.trim()));
  const alpha = values[3] ? parseCssAlpha(values[3]) : 1;
  if (
    r === undefined ||
    g === undefined ||
    b === undefined ||
    ![r, g, b].every(Number.isFinite) ||
    alpha < 0.7
  ) {
    return null;
  }
  return [r, g, b];
}

function parseCssAlpha(value: string | undefined): number {
  const raw = String(value ?? "").trim();
  const parsed = Number.parseFloat(raw);
  return raw.endsWith("%") ? parsed / 100 : parsed;
}

function parseCssOklch(value: string): Rgb | null {
  const match = value.match(/oklch\(([^)]+)\)/i);
  if (!match?.[1]) return null;
  const values = match[1]
    .trim()
    .replace(/\s*\/\s*/, " ")
    .split(/\s+/)
    .map((part) => Number.parseFloat(part.replace("%", "")));
  const [rawLightness, chroma, hue] = values;
  const alpha = match[1].includes("/")
    ? parseCssAlpha(match[1].split("/")[1])
    : 1;
  if (
    rawLightness === undefined ||
    chroma === undefined ||
    hue === undefined ||
    ![rawLightness, chroma, hue, alpha].every(Number.isFinite) ||
    alpha < 0.7
  ) {
    return null;
  }
  const lightness = rawLightness > 1 ? rawLightness / 100 : rawLightness;
  if (lightness < 0 || lightness > 1) return null;
  return oklchToRgb([lightness, chroma, hue]);
}

function parseCssOklab(value: string): Rgb | null {
  const match = value.match(/oklab\(([^)]+)\)/i);
  if (!match?.[1]) return null;
  const [channels = "", alphaValue] = match[1].trim().split(/\s*\/\s*/, 2);
  const values = channels
    .split(/\s+/)
    .map((part) => Number.parseFloat(part.replace("%", "")));
  const alpha = alphaValue ? parseCssAlpha(alphaValue) : 1;
  const [lightness, a, b] = values;
  if (
    lightness === undefined ||
    a === undefined ||
    b === undefined ||
    ![lightness, a, b, alpha].every(Number.isFinite) ||
    alpha < 0.7
  ) {
    return null;
  }
  const chroma = Math.hypot(a, b);
  const hue = (Math.atan2(b, a) * 180) / Math.PI;
  return oklchToRgb([
    lightness > 1 ? lightness / 100 : lightness,
    chroma,
    hue < 0 ? hue + 360 : hue,
  ]);
}

function parseCssLab(value: string): Rgb | null {
  const match = value.match(/(?<!ok)lab\(([^)]+)\)/i);
  if (!match?.[1]) return null;
  const [channels = "", alphaValue] = match[1].trim().split(/\s*\/\s*/, 2);
  const values = channels
    .split(/\s+/)
    .map((part) => Number.parseFloat(part.replace("%", "")));
  const alpha = alphaValue ? parseCssAlpha(alphaValue) : 1;
  const [lightness, a, b] = values;
  if (
    lightness === undefined ||
    a === undefined ||
    b === undefined ||
    ![lightness, a, b, alpha].every(Number.isFinite) ||
    alpha < 0.7
  ) {
    return null;
  }
  const fy = (lightness + 16) / 116;
  const fx = fy + a / 500;
  const fz = fy - b / 200;
  const epsilon = 216 / 24_389;
  const kappa = 24_389 / 27;
  const linear = (channel: number) => {
    const cubed = channel ** 3;
    return cubed > epsilon ? cubed : (116 * channel - 16) / kappa;
  };
  // CSS `lab()` is D50. Adapt to D65 before converting to sRGB.
  const x50 = linear(fx) * 0.96422;
  const y50 = linear(fy);
  const z50 = linear(fz) * 0.82521;
  const x = 0.9555766 * x50 - 0.0230393 * y50 + 0.0631636 * z50;
  const y = -0.0282895 * x50 + 1.0099416 * y50 + 0.0210077 * z50;
  const z = 0.0122982 * x50 - 0.020483 * y50 + 1.3299098 * z50;
  return [
    toSrgb(3.2404542 * x - 1.5371385 * y - 0.4985314 * z),
    toSrgb(-0.969266 * x + 1.8760108 * y + 0.041556 * z),
    toSrgb(0.0556434 * x - 0.2040259 * y + 1.0572252 * z),
  ];
}

/** Parses computed CSS colors emitted by the Foundation theme. */
export function parseCssColor(value: string): Rgb | null {
  return (
    parseCssRgb(value) ??
    parseCssOklch(value) ??
    parseCssOklab(value) ??
    parseCssLab(value)
  );
}

export function parseGradientSurface(value: string): Rgb | null {
  if (!value.includes("gradient(") || value.includes("url(")) return null;
  const colors = value.match(/(?:rgba?|oklch|oklab|lab)\([^)]+\)/gi) ?? [];
  const parsed = colors
    .map(parseCssColor)
    .filter((color): color is Rgb => color !== null);
  if (!parsed.length) return null;
  return parsed
    .reduce<Rgb>(
      (total, color) => [
        total[0] + color[0],
        total[1] + color[1],
        total[2] + color[2],
      ],
      [0, 0, 0],
    )
    .map((channel) => Math.round(channel / parsed.length)) as Rgb;
}

function toLinear(value: number): number {
  const normalized = value / 255;
  return normalized <= 0.04045
    ? normalized / 12.92
    : Math.pow((normalized + 0.055) / 1.055, 2.4);
}

function toSrgb(value: number): number {
  const normalized =
    value <= 0.0031308
      ? value * 12.92
      : 1.055 * Math.pow(value, 1 / 2.4) - 0.055;
  return Math.round(Math.max(0, Math.min(1, normalized)) * 255);
}

function rgbToOklch([r, g, b]: Rgb): Oklch {
  const lr = toLinear(r);
  const lg = toLinear(g);
  const lb = toLinear(b);
  const l = Math.cbrt(
    0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb,
  );
  const m = Math.cbrt(
    0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb,
  );
  const s = Math.cbrt(
    0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb,
  );
  const lightness = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const chroma = Math.hypot(a, bb);
  const hue = (Math.atan2(bb, a) * 180) / Math.PI;
  return [lightness, chroma, hue < 0 ? hue + 360 : hue];
}

function oklchToRgb([lightness, chroma, hue]: Oklch): Rgb {
  const radians = (hue * Math.PI) / 180;
  const a = chroma * Math.cos(radians);
  const bb = chroma * Math.sin(radians);
  const l = Math.pow(lightness + 0.3963377774 * a + 0.2158037573 * bb, 3);
  const m = Math.pow(lightness - 0.1055613458 * a - 0.0638541728 * bb, 3);
  const s = Math.pow(lightness - 0.0894841775 * a - 1.291485548 * bb, 3);
  return [
    toSrgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    toSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    toSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

function hueDelta(current: number, target: number): number {
  let delta = (target - current) % 360;
  if (delta > 180) delta -= 360;
  if (delta < -180) delta += 360;
  return delta;
}

export class AmbientColorSpring {
  private current: Oklch | null = null;
  private target: Oklch | null = null;
  private velocity: Oklch = [0, 0, 0];

  setTarget(value: Rgb, snap = false) {
    const next = rgbToOklch(value);
    // Match the Search Console material contract: only an explicit first-paint
    // or reduced-motion request snaps. OKLCH lightness is 0..1, so the 2.0
    // guard deliberately keeps even white <-> dark transitions spring-driven.
    if (snap || !this.current || Math.abs(next[0] - this.current[0]) > 2) {
      this.current = next;
      this.target = next;
      this.velocity = [0, 0, 0];
      return;
    }
    this.target = next;
  }

  step(deltaMs: number): Rgb | null {
    if (!this.current || !this.target)
      return this.current ? oklchToRgb(this.current) : null;
    const dt = Math.min(deltaMs / 1000, 0.064);
    const steps = Math.max(1, Math.ceil(dt / 0.008));
    for (let index = 0; index < steps; index += 1) {
      const step = dt / steps;
      const deltas: Oklch = [
        this.target[0] - this.current[0],
        this.target[1] - this.current[1],
        hueDelta(this.current[2], this.target[2]),
      ];
      for (let channel = 0; channel < 3; channel += 1) {
        const index = channel as 0 | 1 | 2;
        const acceleration = 210 * deltas[index] - 30 * this.velocity[index];
        this.velocity[index] += acceleration * step;
        this.current[index] += this.velocity[index] * step;
      }
      this.current[0] = Math.max(0, Math.min(1, this.current[0]));
      this.current[1] = Math.max(0, this.current[1]);
      this.current[2] = (this.current[2] + 360) % 360;
    }
    return oklchToRgb(this.current);
  }

  get settled(): boolean {
    if (!this.current || !this.target) return true;
    return (
      Math.abs(this.current[0] - this.target[0]) < 0.001 &&
      Math.abs(this.current[1] - this.target[1]) < 0.001 &&
      Math.abs(hueDelta(this.current[2], this.target[2])) * this.current[1] <
        0.2
    );
  }

  get lightness(): number | null {
    return this.current?.[0] ?? null;
  }
}

const AMBIENT_SAMPLE_COLUMNS: Record<
  AmbientChromeEdge,
  (width: number) => number[]
> = {
  // Match the Search Console contract: start at the visual centre, then cover
  // the primary content columns. A card or gap can no longer choose the tint.
  top: (width) => [
    width / 2,
    width * 0.35,
    width * 0.65,
    width * 0.2,
    width * 0.8,
  ],
  bottom: (width) => [width * 0.2, width * 0.8, width / 2, width * 0.4],
};
const AMBIENT_SAMPLE_GAP = 6;
const AMBIENT_SAMPLE_DEPTH = 34;
const AMBIENT_SAMPLE_COUNT = 5;
const AMBIENT_MIN_SURFACE_WIDTH = 0.6;
// Sampling calls elementsFromPoint, computed style, and layout reads: forced
// synchronous layouts if they land inside a scroll frame. The engine never
// samples while a scroll is live; it samples once, this long after the last
// scroll event.
const AMBIENT_SCROLL_IDLE_RESAMPLE_MS = 120;
/** After a route settle: past the enter fade, on a page that has painted. */
const AMBIENT_ROUTE_SETTLE_SAMPLE_MS = 260;
/**
 * Resolve one real surface at a probe point. The long-lived app scaffold is a
 * fallback, never the first answer: a full-height wrapper frequently paints a
 * neutral canvas behind a shorter, meaningful route surface.
 */
type SampledSurface = { color: Rgb | null; rect: DOMRect | null };

function surfaceAt(
  x: number,
  y: number,
  surfaces: Map<Element, SampledSurface>,
): { paint?: Rgb; scaffold?: Rgb; fallback?: Rgb | null } {
  if (
    typeof document === "undefined" ||
    typeof document.elementsFromPoint !== "function"
  )
    return {};
  const viewportWidth = window.innerWidth || 1;
  const viewportHeight = window.innerHeight || 1;
  let documentFallback: Rgb | null = null;
  let firstSolid: Rgb | null = null;
  let scaffold: Rgb | undefined;
  const visited = new Set<Element>();
  for (const hit of document.elementsFromPoint(x, y)) {
    let node: Element | null = hit;
    while (node) {
      // Hit stacks contain both children and their ancestors. Once this
      // ancestry was walked at this point, walking it again adds no paint.
      if (visited.has(node)) break;
      visited.add(node);
      if (node.closest(TRANSIENT_OVERLAY_SELECTOR)) break;
      const isDocumentPaint =
        node === document.body || node === document.documentElement;
      let surface = surfaces.get(node);
      if (!surface) {
        const style = getComputedStyle(node);
        const color =
          parseCssColor(style.backgroundColor) ??
          parseGradientSurface(style.backgroundImage);
        surface = { color, rect: color && !isDocumentPaint ? node.getBoundingClientRect() : null };
        surfaces.set(node, surface);
      }
      const { color, rect } = surface;
      if (color && isDocumentPaint) {
        // The body is a theme fallback, not route paint. Prefer the shared
        // Foundation canvas below so a mobile WebKit fallback cannot turn a
        // translucent route into a black/grey chrome band.
        documentFallback ??= color;
      } else if (color) {
        firstSolid ??= color;
        if (rect && rect.width >= viewportWidth * AMBIENT_MIN_SURFACE_WIDTH) {
          const isScaffold =
            rect.height >= viewportHeight - 1 &&
            !node.hasAttribute(AMBIENT_CHROME_FULL_BLEED_ATTR);
          if (!isScaffold) return { paint: color };
          scaffold ??= color;
        }
      }
      node = node.parentElement;
    }
  }
  return { scaffold, fallback: firstSolid ?? documentFallback };
}

function foundationColor(): Rgb | null {
  const foundation = document.querySelector("[data-foundation-canvas='true']");
  if (foundation) {
    const style = getComputedStyle(foundation);
    const color =
      parseCssColor(style.backgroundColor) ??
      parseGradientSurface(style.backgroundImage);
    if (color) return color;
  }
  return null;
}

/**
 * Search Console's position-aware rule: sample from the opaque part of the
 * mask toward its content edge and take the first actual surface. This avoids
 * muddy averages and prevents a card, gap, or tab fade from deciding the tint.
 */
function sampleSurfaceAcrossMask(
  columns: number[],
  contentY: number,
  solidY: number,
): Rgb | null {
  // One synchronous, read-only mask sample sees one paint state. Reuse its
  // element measurements across probe points, never across frames or routes.
  const surfaces = new Map<Element, SampledSurface>();
  // Preserve the fallback pass's order without hit-testing the same points
  // again. A wide scaffold on the first probe wins over Foundation. At a
  // gap Foundation wins before the next probe, unless real paint is found.
  let firstScaffold: Rgb | undefined;
  let fallback: Rgb | null = null;
  for (let index = 0; index < AMBIENT_SAMPLE_COUNT; index += 1) {
    const y = solidY + ((contentY - solidY) * index) / (AMBIENT_SAMPLE_COUNT - 1);
    for (const x of columns) {
      const probe = surfaceAt(x, y, surfaces);
      if (probe.paint) return probe.paint;
      if (index === 0 && x === columns[0]) firstScaffold = probe.scaffold;
      fallback ??= probe.scaffold ?? probe.fallback ?? null;
    }
  }
  return firstScaffold ?? foundationColor() ?? fallback;
}

function sampleMask(mask: Element, edge: AmbientChromeEdge): Rgb | null {
  const rect = mask.getBoundingClientRect();
  if (rect.height <= 0 || getComputedStyle(mask).display === "none")
    return null;
  const viewportHeight = window.innerHeight || 1;
  const contentEdge = edge === "top" ? rect.bottom : rect.top;
  const direction = edge === "top" ? 1 : -1;
  const clampY = (value: number) =>
    Math.max(0, Math.min(viewportHeight - 1, value));
  const contentY = clampY(contentEdge + direction * AMBIENT_SAMPLE_GAP);
  // The solid probe is anchored at the viewport edge, never the moving mask
  // edge. This is the key Search Console behaviour: the tint represents the
  // actual surface underneath opaque chrome, while the fade only reveals it.
  const solidY = clampY(
    edge === "top"
      ? AMBIENT_SAMPLE_DEPTH
      : viewportHeight - AMBIENT_SAMPLE_DEPTH,
  );
  return sampleSurfaceAcrossMask(
    AMBIENT_SAMPLE_COLUMNS[edge](window.innerWidth || 1),
    contentY,
    solidY,
  );
}

let engineRequestSample: (() => void) | null = null;
let engineFlushSampleSync: (() => void) | null = null;

/**
 * Asks the mounted engine to re-sample the surfaces under both masks.
 *
 * Called by the controller when the route settles. That used to be inferred
 * from a MutationObserver on the whole document body, which woke the sampler
 * on every DOM change anywhere (each streamed chat token, each map marker
 * glide) and ran up to forty elementsFromPoint hit-tests with forced layout
 * reads in the very next frame.
 */
export function requestAmbientChromeSample(): void {
  engineRequestSample?.();
}

/**
 * Synchronously settles both ambient masks inside an active View Transition
 * callback so top/bottom tone attributes never fire a delayed second rAF pass
 * mid-crossfade. A registered gesture takes precedence over a synchronous flush.
 */
export function flushAmbientChromeSampleSync(): void {
  engineFlushSampleSync?.();
}

export function createAmbientChromeEngine(enabled = true): () => void {
  if (!enabled || typeof window === "undefined") return () => {};
  const root = document.documentElement;
  const springs = new Map<AmbientChromeEdge, AmbientColorSpring>();
  let frame: number | null = null;
  let routeSettleTimer: number | null = null;
  let coldRecheck = false;
  const waitingForRoute = () => routeSettleTimer !== null && !coldRecheck;
  let cancelMotionWait: (() => void) | null = null;
  let deferred = false;
  let hadFullBleed = false;
  let scrollRoot: Element | null = null;
  let scrollIdleTimer: number | null = null;
  let sampledWidth = 0;
  let sampledHeight = 0;
  let snapObserver: MutationObserver | undefined;

  const setVariable = (target: HTMLElement, name: string, value: string) => {
    if (target.style.getPropertyValue(name) !== value) {
      target.style.setProperty(name, value);
    }
  };

  const write = (
    edge: AmbientChromeEdge,
    color: Rgb,
    lightness: number | null,
  ) => {
    const vars = AMBIENT_CHROME_VARS[edge];
    const tone = resolveAmbientChromeSurfaceTone(lightness);
    // The sampled colour is written on the mask itself, never on <html>. No
    // stylesheet reads it (both masks paint the theme surface); it is kept
    // as a diagnostic. A custom property write on <html> invalidates style
    // for the entire document, once per write.
    const mask = document.querySelector<HTMLElement>(
      `[${AMBIENT_CHROME_MASK_ATTR}="${edge}"]`,
    );
    if (mask) {
      setVariable(mask, vars.background, `rgb(${color.join(", ")})`);
      setVariable(mask, vars.foreground, tone === "dark" ? "#f5f5f7" : "#1d1d1f");
    }
    if (
      edge === "top" &&
      root.getAttribute(AMBIENT_CHROME_TOP_SURFACE_ATTR) !== tone
    ) {
      root.setAttribute(AMBIENT_CHROME_TOP_SURFACE_ATTR, tone);
    }
    if (root.dataset.ambientChromePrimed !== "true") {
      root.dataset.ambientChromePrimed = "true";
    }
  };

  const hasFullBleedSurface = () =>
    Boolean(document.querySelector(`[${AMBIENT_CHROME_FULL_BLEED_ATTR}]`));

  // afterMotion also wakes after 120 ms during a long gesture. Keep one
  // cancellable waiter and check again on the frame that would read layout.
  const deferForMotion = (resizeOnly = false) => {
    if (!isMotionActive()) return false;
    if (!resizeOnly) deferred = true;
    if (deferred && routeSettleTimer !== null) {
      window.clearTimeout(routeSettleTimer);
      routeSettleTimer = null;
    }
    cancelMotionWait ??= afterMotion(() => {
      cancelMotionWait = null;
      if (!deferred) return onResize();
      if (!deferForMotion() && scrollIdleTimer === null) requestSample();
    });
    return true;
  };

  const sample = () => {
    if (deferForMotion() || scrollIdleTimer !== null || waitingForRoute()) return;
    if (deferred) {
      deferred = false;
      bindScrollRoot();
      hadFullBleed = hasFullBleedSurface();
    }
    const masks = Array.from(
      document.querySelectorAll(`[${AMBIENT_CHROME_MASK_ATTR}]`),
    );
    // The dock snaps with a CSS transition outside the spring registry.
    snapObserver?.disconnect();
    snapObserver = undefined;
    const snapping = masks.find(
      (mask) => mask.getAttribute("data-bottom-chrome-settling") === "true",
    );
    if (snapping) {
      snapObserver = new MutationObserver(() => {
        if (snapping.isConnected && snapping.getAttribute("data-bottom-chrome-settling") === "true") return;
        snapObserver?.disconnect();
        requestSample();
      });
      // The shell can remove the entire dock without clearing its settling flag.
      for (let parent = snapping.parentElement; parent; parent = parent.parentElement) {
        snapObserver.observe(parent, { childList: true });
      }
      snapObserver.observe(snapping, {
        attributes: true,
        attributeFilter: ["data-bottom-chrome-settling"],
      });
      return;
    }
    sampledWidth = window.innerWidth;
    sampledHeight = window.innerHeight;
    const samples: { edge: AmbientChromeEdge; color: Rgb }[] = [];
    for (const mask of masks) {
      const edge = mask.getAttribute(
        AMBIENT_CHROME_MASK_ATTR,
      ) as AmbientChromeEdge | null;
      if (edge !== "top" && edge !== "bottom") continue;
      const sampled = sampleMask(mask, edge);
      if (sampled) samples.push({ edge, color: sampled });
    }
    // A route without top chrome must use the system-bar theme fallback,
    // rather than retain contrast sampled from the previous route.
    if (!samples.some(({ edge }) => edge === "top")) {
      root.removeAttribute(AMBIENT_CHROME_TOP_SURFACE_ATTR);
    }
    // Sample both edges before publishing. Writing the top mask first would
    // invalidate style immediately before the bottom mask's geometry reads.
    for (const { edge, color: sampled } of samples) {
      const spring = springs.get(edge) ?? new AmbientColorSpring();
      springs.set(edge, spring);
      // Snap. The animated colour was never visible (nothing consumes it),
      // so a per-frame spring only bought style invalidations; the tone
      // decision the status bar needs is taken at once.
      spring.setTarget(sampled, true);
      const color = spring.step(0);
      if (color) write(edge, color, spring.lightness);
    }
  };
  const requestSample = () => {
    if (frame !== null || waitingForRoute() || scrollIdleTimer !== null) return;
    if (deferForMotion()) return;
    frame = window.requestAnimationFrame(() => {
      frame = null;
      sample();
    });
  };
  let dark = root.classList.contains("dark");
  engineFlushSampleSync = () => {
    dark = root.classList.contains("dark");
    if (routeSettleTimer !== null) {
      window.clearTimeout(routeSettleTimer);
      routeSettleTimer = null;
    }
    if (frame !== null) {
      window.cancelAnimationFrame(frame);
      frame = null;
    }
    sample();
  };
  const wakeAfterIdle = () => {
    if (scrollIdleTimer !== null) window.clearTimeout(scrollIdleTimer);
    scrollIdleTimer = window.setTimeout(() => {
      scrollIdleTimer = null;
      requestSample();
    }, AMBIENT_SCROLL_IDLE_RESAMPLE_MS);
  };
  const bindScrollRoot = () => {
    const next = document.querySelector('[data-app-scroll-root="true"]');
    if (next === scrollRoot) return;
    scrollRoot?.removeEventListener("scroll", wakeAfterIdle);
    scrollRoot = next;
    scrollRoot?.addEventListener("scroll", wakeAfterIdle, { passive: true });
  };
  // Capture phase also observes the document scroll path on desktop and any
  // route that swaps its scroll root after the shell first mounts.
  window.addEventListener("scroll", wakeAfterIdle, {
    passive: true,
    capture: true,
  });
  const onResize = () => {
    if (deferForMotion(true)) return;
    if (window.innerWidth !== sampledWidth || window.innerHeight !== sampledHeight) wakeAfterIdle();
  };
  window.addEventListener("resize", onResize, { passive: true });
  // next-themes switches the resolved theme on <html>. That is the one DOM
  // mutation the tone genuinely depends on; route settles arrive through
  // requestAmbientChromeSample() from the controller instead of a body-wide
  // subtree observer.
  // <html> also carries keyboard and platform classes. Those say nothing about
  // the surface colour, and sampling on them forced a whole-page style pass in
  // the frame the keyboard starts to move.
  const observer = new MutationObserver(() => {
    const next = root.classList.contains("dark");
    if (next === dark) return;
    dark = next;
    requestSample();
  });
  observer.observe(root, { attributes: true, attributeFilter: ["class"] });
  // A route settle asks for a sample on the same frame the incoming page
  // takes its first style, layout and paint; the hit-tests and computed-style
  // reads would land inside that frame. Wait out the enter beat instead and
  // sample the settled page.
  const scheduleSettledSample = (cold = false) => {
    coldRecheck = cold;
    if (routeSettleTimer !== null) window.clearTimeout(routeSettleTimer);
    routeSettleTimer = window.setTimeout(() => {
      routeSettleTimer = null;
      requestSample();
    }, AMBIENT_ROUTE_SETTLE_SAMPLE_MS);
  };
  const clearTopSurfaceWithoutTopMask = () => {
    if (!document.querySelector(`[${AMBIENT_CHROME_MASK_ATTR}="top"]`)) {
      root.removeAttribute(AMBIENT_CHROME_TOP_SURFACE_ATTR);
    }
  };
  if (!deferForMotion()) {
    bindScrollRoot();
    clearTopSurfaceWithoutTopMask();

    // Cold chrome needs contrast before first paint. A retained shell can
    // use the theme fallback until the route settles.
    hadFullBleed = hasFullBleedSurface();
    const warmReveal =
      root.dataset.ambientChromePrimed === "true" &&
      document.querySelector("[data-retained-tab-pane]") &&
      !hadFullBleed;
    if (!warmReveal) sample();
    scheduleSettledSample(!warmReveal);
  }
  engineRequestSample = () => {
    if (deferForMotion() || deferred) return;
    bindScrollRoot();
    clearTopSurfaceWithoutTopMask();
    const hasFullBleed = hasFullBleedSurface();
    if (
      root.dataset.ambientChromePrimed === "true" &&
      !hasFullBleed &&
      !hadFullBleed &&
      Boolean(document.querySelector("[data-retained-tab-pane]"))
    ) {
      return;
    }
    hadFullBleed = hasFullBleed;
    scheduleSettledSample();
  };
  return () => {
    engineRequestSample = null;
    engineFlushSampleSync = null;
    if (routeSettleTimer !== null) window.clearTimeout(routeSettleTimer);
    scrollRoot?.removeEventListener("scroll", wakeAfterIdle);
    window.removeEventListener("scroll", wakeAfterIdle, { capture: true });
    window.removeEventListener("resize", onResize);
    snapObserver?.disconnect();
    observer.disconnect();
    cancelMotionWait?.();
    if (frame !== null) window.cancelAnimationFrame(frame);
    if (scrollIdleTimer !== null) window.clearTimeout(scrollIdleTimer);
    root.removeAttribute(AMBIENT_CHROME_TOP_SURFACE_ATTR);
  };
}
