"use client";

import { useLayoutEffect, useRef, type RefObject } from "react";
import {
  afterMotion,
  isMotionActive,
  runCompositorSpring,
  SPRING_PRESETS,
  type CompositorSpringTrack,
  type SpringDriverHandle,
} from "@hushh/morphy/physics/closed-form-spring";

// Native field-sizing tracks wrapping, placeholder text and font changes. Older
// WebKit needs a measurement when the retained dock opens or its width changes.
// CSS owns both limits, so a long draft can scroll without growing the page.
function measure(field: HTMLTextAreaElement) {
  if (!field.value && field.rows === 1) {
    if (field.style.height) field.style.height = "";
    return;
  }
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
  const checkWrap = useRef<(() => void) | null>(null);
  const measured = visible && !expanded && !nativeOwned && !held && text.length > 0;

  useLayoutEffect(() => {
    const field = ref.current;
    if (!measured || !field) return;
    let limit: number | null | undefined;
    let cancel: (() => void) | undefined;
    const check = () => {
      if (isMotionActive()) {
        cancel ??= afterMotion(() => {
          cancel = undefined;
          check();
        });
        return;
      }
      if (!field.value) return;
      if (limit === undefined) limit = oneLineLimit(field);
      if (limit !== null && (field.value.includes("\n") || field.scrollHeight >= limit)) setExpanded(true);
    };
    checkWrap.current = check;
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
      limit = undefined;
      check();
    });
    observer?.observe(field);
    return () => {
      cancel?.();
      observer?.disconnect();
      checkWrap.current = null;
    };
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
    checkWrap.current?.();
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
    let cancel: (() => void) | undefined;
    const resize = () => {
      if ((field.value || field.rows !== 1) && isMotionActive()) {
        cancel = afterMotion(resize);
        return;
      }
      measure(field);
    };
    resize();
    return () => cancel?.();
  }, [ref, host, visible, text, placeholder]);

  useLayoutEffect(() => {
    const field = ref.current;
    if (!visible || !field || window.CSS?.supports?.("field-sizing", "content") ||
        typeof ResizeObserver === "undefined") return;
    let width: number | undefined;
    let cancel: (() => void) | undefined;
    const resize = () => {
      if (!field.value && field.rows === 1) return;
      if (isMotionActive()) cancel = afterMotion(resize);
      else measure(field);
    };
    const observer = new ResizeObserver(([entry]) => {
      if (!entry || width === entry.contentRect.width) return;
      width = entry.contentRect.width;
      cancel?.();
      resize();
    });
    observer.observe(field);
    return () => { cancel?.(); observer.disconnect(); };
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
 * layout, growing and shrinking alike. The bar scales from its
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
    // A wrap can resize the editor before its next observer callback. Anchor
    // at the actual bottom edge even while an earlier spring is still playing.
    const previousOrigin = frame.style.transformOrigin;
    frame.style.transformOrigin = "center bottom";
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

    // Keep one measured destination for each compact layout. Send returns to
    // one of them while the previous spring can still be moving.
    const compact = new Map<number, { width: number; height: number; textHeight: number; pieces: Map<HTMLElement, Piece> }>();
    let frameBox: ResizeObserverSize | undefined;
    let textBox: ResizeObserverSize | undefined;
    let expandedText: ResizeObserverSize | undefined;
    let cancel: (() => void) | undefined;
    const update = () => {
      const elements = Array.from(surface.querySelectorAll<HTMLElement>(".one-editor-text, .agent-chat-composer-actions > *"));
      const slot = surface.dataset.oneEditor !== "expanded" && textBox && frameBox ? textBox.inlineSize : null;
      const previous = slot !== null ? compact.get(slot) : undefined;
      const cached = previous && frameBox && previous.width === frameBox.inlineSize && previous.height === frameBox.blockSize &&
        previous.textHeight === textBox?.blockSize && elements.length === previous.pieces.size &&
        elements.every(element => previous.pieces.has(element)) ? previous : null;
      // Wrapping in the top row moves its top edge by the reported height
      // change. The action row keeps its position above the bottom edge.
      const rewrap = spring && bar && frameBox && textBox && expandedText &&
        surface.dataset.oneEditor === "expanded" && frameBox.inlineSize === width &&
        textBox.inlineSize === expandedText.inlineSize &&
        frameBox.blockSize - bar.at === textBox.blockSize - expandedText.blockSize &&
        elements.length === pieces.size && elements.every(element => pieces.has(element));
      if (!cached && !rewrap && isMotionActive()) {
        cancel = afterMotion(update);
        return;
      }
      const height = frameBox?.blockSize ?? frame.offsetHeight;
      const frameWidth = frameBox?.inlineSize ?? frame.offsetWidth;
      const shown = height > 0 && (textBox?.inlineSize ?? surface.offsetWidth) > 0;
      const now = spring?.getState();
      const [value, v] = now?.running ? [now.value, now.velocity] : [0, 0];
      const glide = (from: Glide | undefined, at: number): Glide => from
        ? { at, offset: from.at + drawn(from, value, v) - at, velocity: speed(from, value, v) }
        : { at, offset: 0, velocity: 0 };
      const still = !shown || !bar || width !== frameWidth || !frame.animate ||
        resizedFrame === (document.timeline?.currentTime ?? 0) ||
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;

      // Places are measured from the bar's bottom edge, which never moves.
      const next = new Map<HTMLElement, Piece>();
      if (shown) for (const element of elements) {
        const target = rewrap ? pieces.get(element) : cached?.pieces.get(element);
        const growth = rewrap && bar && element === text ? height - bar.at : 0;
        let x = target?.x.at ?? 0;
        let y = target ? target.y.at - growth : -height;
        for (let node: HTMLElement | null = target ? null : element; node && node !== frame; node = node.offsetParent as HTMLElement | null) {
          const parent = node.offsetParent;
          x += node.offsetLeft + (parent?.clientLeft ?? 0);
          y += node.offsetTop + (parent?.clientTop ?? 0);
        }
        const from = still ? undefined : pieces.get(element);
        next.set(element, { x: glide(from?.x, x), y: glide(from?.y, y), half: target ? target.half + growth / 2 : element.offsetHeight / 2 });
      }
      const same = !still && bar?.at === height && next.size === pieces.size &&
        [...next].every(([element, { x, y }]) => {
          const old = pieces.get(element);
          return old?.x.at === x.at && old.y.at === y.at;
        });
      if (same) return;

      const size = glide(still ? undefined : bar ?? undefined, height);
      width = frameWidth;
      bar = shown ? size : null;
      pieces = next;
      expandedText = shown && surface.dataset.oneEditor === "expanded" ? textBox : undefined;
      if (shown && !cached && slot !== null && textBox) {
        compact.set(slot, { width, height, textHeight: textBox.blockSize, pieces });
        if (compact.size > 2) compact.delete(compact.keys().next().value!);
      }
      stop();
      const scale = (unit: number, unitV: number) => 1 + drawn(size, unit, unitV) / height;
      const grows = moving(size);
      if (grows) tracks.push(
        { element: frame, property: "transform", format: (unit, unitV) => `scaleY(${scale(unit, unitV)})` },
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
    };
    const observer = new ResizeObserver(entries => {
      for (const entry of entries) {
        if (entry.target === frame) frameBox = entry.borderBoxSize?.[0];
        if (entry.target === text) textBox = entry.borderBoxSize?.[0];
      }
      cancel?.();
      update();
    });
    const onResize = () => { compact.clear(); resizedFrame = document.timeline?.currentTime ?? 0; };
    window.addEventListener("resize", onResize);
    observer.observe(frame);
    observer.observe(text);
    return () => {
      window.removeEventListener("resize", onResize);
      observer.disconnect();
      cancel?.();
      stop();
      frame.style.transformOrigin = previousOrigin;
    };
  }, [ref, host, visible, scope, nativeOwned]);
}
