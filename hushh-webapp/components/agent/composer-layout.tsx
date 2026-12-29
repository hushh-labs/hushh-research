"use client";

import { useLayoutEffect, useRef, type RefObject } from "react";
import {
  runCompositorSpring,
  SPRING_PRESETS,
  type CompositorSpringTrack,
  type SpringDriverHandle,
} from "@hushh/morphy/physics/closed-form-spring";

// Native field-sizing tracks wrapping, placeholder text and font changes. Older
// WebKit needs a measurement when the retained dock opens or its width changes.
// CSS owns both limits, so a long draft can scroll without growing the page.
function measure(field: HTMLTextAreaElement) {
  if (!field.clientWidth) return;
  field.style.height = "0px";
  field.style.height = `${field.scrollHeight}px`;
}

/** The tallest one-line text, or null while the actions sit on their own row. */
function oneLineLimit(field: HTMLTextAreaElement): number | null {
  const surface = field.closest<HTMLElement>("[data-one-editor]");
  if (!surface || !field.clientWidth || getComputedStyle(surface).flexWrap !== "nowrap") return null;
  const style = getComputedStyle(field);
  const line = parseFloat(style.lineHeight);
  return line > 0 ? line * 1.5 + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom) : null;
}

/**
 * The one-line composer opens into two rows when its text wraps or holds a line
 * break, or when `held` says the draft carries something besides text: a file, a
 * pasted document, a reply or a Drive selection. It stays open while any text
 * remains, so deleting words never moves the field under the caret. Only an empty
 * draft closes it. A native composer sizes itself, and opening this one would
 * restart its editor, so it is not measured.
 *
 * Styles are read when the field changes size, not on each key. A key costs one
 * height read and no style write.
 */
export function useComposerExpansion(
  ref: RefObject<HTMLTextAreaElement | null>,
  host: HTMLElement | null,
  visible: boolean,
  text: string,
  expanded: boolean,
  setExpanded: (expanded: boolean) => void,
  nativeOwned = false,
  held = false,
) {
  const limit = useRef<number | null>(null);
  const measured = visible && !expanded && !nativeOwned;

  useLayoutEffect(() => {
    const field = ref.current;
    if (!measured || !field) return;
    limit.current = oneLineLimit(field);
    if (typeof ResizeObserver === "undefined") return;
    // Rotation and new actions narrow the line without changing the text.
    const observer = new ResizeObserver(() => {
      limit.current = oneLineLimit(field);
      if (field.value.length > 0 && limit.current !== null && field.scrollHeight >= limit.current) setExpanded(true);
    });
    observer.observe(field);
    return () => observer.disconnect();
  }, [ref, host, measured, setExpanded]);

  useLayoutEffect(() => {
    if (!visible) return;
    if (held && !nativeOwned) {
      if (!expanded) setExpanded(true);
      return;
    }
    if (text.length === 0) {
      if (expanded) setExpanded(false);
      return;
    }
    const field = ref.current;
    if (!measured || !field || limit.current === null) return;
    if (text.includes("\n") || field.scrollHeight >= limit.current) setExpanded(true);
  }, [ref, host, visible, measured, text, expanded, setExpanded, nativeOwned, held]);
}

export function useComposerFieldSize(
  ref: RefObject<HTMLTextAreaElement | null>,
  host: HTMLElement | null,
  visible: boolean,
  text: string,
  placeholder: string,
) {
  useLayoutEffect(() => {
    const field = ref.current;
    if (!visible || !field || window.CSS?.supports?.("field-sizing", "content")) return;
    measure(field);
  }, [ref, host, visible, text, placeholder]);

  useLayoutEffect(() => {
    const field = ref.current;
    if (!visible || !field || window.CSS?.supports?.("field-sizing", "content") ||
        typeof ResizeObserver === "undefined") return;
    let width = field.clientWidth;
    const observer = new ResizeObserver(() => {
      if (width === field.clientWidth) return;
      width = field.clientWidth;
      measure(field);
    });
    observer.observe(field);
    return () => observer.disconnect();
  }, [ref, host, visible]);
}

// One unit spring runs from 1 to 0 and every moving value is read from it.
const GLIDE = { ...SPRING_PRESETS.default, restDelta: 0.002, restSpeed: 0.05 };
const OMEGA = (2 * Math.PI) / (1.2 * GLIDE.visualDuration);

/** A laid-out value, and how far from it (and how fast) the drawn one started. */
type Glide = { at: number; offset: number; velocity: number };
type Piece = { x: Glide; y: Glide; half: number };

// A critically damped spring is linear, so its unit sample also carries any
// starting velocity: the velocity response is -v / OMEGA^2.
const drawn = (g: Glide, value: number, v: number) => g.offset * value - (g.velocity * v) / OMEGA ** 2;
const speed = (g: Glide, value: number, v: number) => g.offset * v + g.velocity * (value + (2 * v) / OMEGA);
const moving = (g: Glide) => Math.abs(g.offset) > 0.1 || Math.abs(g.velocity) > 1;

/**
 * Glides the bar and its controls from where they were drawn to their new
 * layout, growing and shrinking alike. Layout is already final: only transforms
 * and the corner that corrects the bar's scale move. The bar scales from its
 * bottom edge and each piece undoes that scale, so nothing looks stretched.
 *
 * The observer runs after layout and before paint, and only when a size changes,
 * so a key that keeps the size costs nothing. A new `scope` (another chat or
 * draft), a native composer, a width change and a viewport resize are not
 * growth: they take the new layout at once.
 */
export function useComposerMotion(
  ref: RefObject<HTMLTextAreaElement | null>,
  host: HTMLElement | null,
  visible: boolean,
  scope: string | undefined,
  nativeOwned = false,
) {
  useLayoutEffect(() => {
    const surface = ref.current?.closest<HTMLElement>("[data-one-editor]");
    const text = surface?.querySelector<HTMLElement>(".one-editor-text");
    if (!surface || !text || !visible || nativeOwned || typeof ResizeObserver === "undefined") return;
    const frame = surface.parentElement?.closest<HTMLElement>("[data-agent-dock-surface]") ?? surface;
    let bar: Glide | null = null;
    let pieces = new Map<HTMLElement, Piece>();
    let width = 0;
    let resizedFrame: unknown = null;
    let spring: SpringDriverHandle | null = null;
    let tracks: CompositorSpringTrack[] = [];

    const stop = () => {
      spring?.cancel();
      spring = null;
      for (const { element, property } of tracks) element.style[property] = "";
      tracks = [];
    };

    const observer = new ResizeObserver(() => {
      const height = frame.offsetHeight;
      const shown = height > 0 && surface.offsetWidth > 0;
      const now = spring?.getState();
      const [value, v] = now?.running ? [now.value, now.velocity] : [0, 0];
      const glide = (from: Glide | undefined, at: number): Glide => from
        ? { at, offset: from.at + drawn(from, value, v) - at, velocity: speed(from, value, v) }
        : { at, offset: 0, velocity: 0 };
      const still = !shown || !bar || width !== frame.offsetWidth || !frame.animate ||
        resizedFrame === (document.timeline?.currentTime ?? 0) ||
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;

      // Places are measured from the bar's bottom edge, which never moves.
      // offsetTop and offsetLeft ignore transforms, so a running glide is safe.
      const next = new Map<HTMLElement, Piece>();
      if (shown) for (const element of surface.querySelectorAll<HTMLElement>(".one-editor-text, .agent-chat-composer-actions > *")) {
        let x = 0;
        let y = -height;
        for (let node: HTMLElement | null = element; node && node !== frame; node = node.offsetParent as HTMLElement | null) {
          const parent = node.offsetParent;
          x += node.offsetLeft + (parent?.clientLeft ?? 0);
          y += node.offsetTop + (parent?.clientTop ?? 0);
        }
        const from = still ? undefined : pieces.get(element);
        next.set(element, { x: glide(from?.x, x), y: glide(from?.y, y), half: element.offsetHeight / 2 });
      }
      const same = !still && bar?.at === height && next.size === pieces.size &&
        [...next].every(([element, { x, y }]) => {
          const old = pieces.get(element);
          return old?.x.at === x.at && old.y.at === y.at;
        });
      if (same) return;

      const size = glide(still ? undefined : bar ?? undefined, height);
      width = frame.offsetWidth;
      bar = shown ? size : null;
      pieces = next;
      const radius = parseFloat(getComputedStyle(frame).borderTopLeftRadius) || 0;
      stop();
      const scale = (unit: number, unitV: number) => 1 + drawn(size, unit, unitV) / height;
      const grows = moving(size);
      if (grows) tracks.push(
        { element: frame, property: "transform", format: (unit, unitV) => {
          const s = scale(unit, unitV);
          return `translateY(${((1 - s) * height) / 2}px) scaleY(${s})`;
        } },
        { element: frame, property: "borderRadius", format: (unit, unitV) =>
          `${radius}px / ${radius / scale(unit, unitV)}px` },
      );
      for (const [element, { x, y, half }] of next) {
        if (!grows && !moving(x) && !moving(y)) continue;
        tracks.push({ element, property: "transform", format: (unit, unitV) => {
          const s = scale(unit, unitV);
          const dy = drawn(y, unit, unitV) / s - (y.at + half) * (1 - 1 / s);
          return `translate(${drawn(x, unit, unitV)}px, ${dy}px) scaleY(${1 / s})`;
        } });
      }
      // At rest no transform stays behind, so a menu opens where its button is.
      if (tracks.length) spring = runCompositorSpring({ tracks, from: 1, to: 0, options: GLIDE, onComplete: stop });
    });
    const onResize = () => { resizedFrame = document.timeline?.currentTime ?? 0; };
    window.addEventListener("resize", onResize);
    observer.observe(frame);
    observer.observe(text);
    return () => {
      window.removeEventListener("resize", onResize);
      observer.disconnect();
      stop();
    };
  }, [ref, host, visible, scope, nativeOwned]);
}
