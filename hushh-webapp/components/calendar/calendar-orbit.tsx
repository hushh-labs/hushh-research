"use client";

import { useLayoutEffect, useRef, type CSSProperties, type PointerEvent } from "react";
import {
  createPointerVelocityTracker, runCompositorSpring, SPRING_PRESETS,
  type CompositorSpringTrack, type SpringDriverHandle,
} from "@hushh/morphy/physics/closed-form-spring";
import { clockLabel, rangeLabel, type ScheduleInterval } from "@/lib/calendar/calendar-schedule-model";
import { DayArt } from "./calendar-day-art";
import styles from "./calendar-orbit.module.css";

type Drag = {
  id: number; x: number; y: number; radius: number; origin: number; angle: number;
  tick?: number; moved: boolean; selected: number; tracker: ReturnType<typeof createPointerVelocityTracker>;
};

function pointerAngle(event: PointerEvent, drag: Drag) {
  return Math.atan2(event.clientX - drag.x, drag.y - event.clientY) * 180 / Math.PI;
}

const clamp = (value: number, bound: number) => Math.max(-bound, Math.min(bound, value));
const track = (element: HTMLElement, format: (v: number) => string): CompositorSpringTrack =>
  ({ element, property: "transform", format });

/** Each position denotes one confirmed free interval, never a minute on a continuous clock. */
export function CalendarOrbit({ slots, index, onSelect, zone, disabled }: {
  slots: ScheduleInterval[]; index: number; onSelect: (index: number) => void; zone: string; disabled: boolean;
}) {
  const motion = useRef<SpringDriverHandle | null>(null);
  const drag = useRef<Drag | null>(null);
  const position = useRef<number | null>(null);
  const thumb = useRef<HTMLDivElement>(null);
  const readout = useRef<HTMLSpanElement>(null);
  const last = slots.length - 1;
  const bound = Math.min(114, last * 24.5);
  const step = last ? 2 * bound / last : 0;
  const angle = index * step - bound;
  const slot = slots[index]!;
  const [time, period] = clockLabel(slot.start, zone).toUpperCase().split(" ");
  const [hour, minute] = time!.split(":").map(Number);
  const minutes = (hour! % 12 + (period === "PM" ? 12 : 0)) * 60 + minute!;
  const phase = minutes < 360 ? "Night" : minutes < 720 ? "Morning" : minutes < 1020 ? "Afternoon" : "Evening";
  // Space labels along the available starts, keeping both endpoints. The thumb
  // travels to every opening, including the unlabeled positions between them.
  const count = Math.min(slots.length, 7);
  const marks = last > 0 ? Array.from({ length: count }, (_, i) => {
    const n = Math.round((i * last) / (count - 1));
    const a = (step * n - bound) * Math.PI / 180;
    const [t, suffix] = clockLabel(slots[n]!.start, zone).split(" ");
    return { n, label: t, suffix, left: 50 + 33.6 * Math.sin(a), top: 50 - 33.6 * Math.cos(a) };
  }) : [];
  const bothPeriods = marks.some(mark => mark.suffix !== marks[0]?.suffix);

  // Retarget from the spring's current position when a new choice interrupts it.
  function travel(target: number, direct = false, velocity?: number) {
    if (!thumb.current) return;
    const state = motion.current?.getState();
    motion.current?.cancel();
    const from = state?.value ?? position.current ?? target;
    const transform = (degrees: number) => `rotate(${degrees}deg)`;
    position.current = target;
    if (direct || from === target) {
      thumb.current.style.transform = transform(target);
      motion.current = null;
      return;
    }
    motion.current = runCompositorSpring({
      tracks: [track(thumb.current, transform)],
      from,
      to: target,
      options: { ...SPRING_PRESETS.default, initialVelocity: velocity ?? state?.velocity },
    });
  }

  useLayoutEffect(() => () => motion.current?.cancel(), []);
  useLayoutEffect(() => {
    if (!drag.current?.moved) travel(angle);
  }, [angle, last]);

  const previous = useRef(slot.start);
  useLayoutEffect(() => {
    const direction = Math.sign(slot.start - previous.current);
    previous.current = slot.start;
    if (!direction || drag.current?.moved || !readout.current) return;
    const text = readout.current;
    const handle = runCompositorSpring({ from: 0, to: 1, options: SPRING_PRESETS.routePush, tracks: [
      track(text, p => "translateY(" + direction * (1 - p) * 16 + "%)"),
      { element: text, property: "opacity", format: p => String(0.72 + 0.28 * p) },
    ] });
    return () => handle.cancel();
  }, [slot.start]);

  function begin(event: PointerEvent<HTMLDivElement>) {
    if (disabled || !event.isPrimary || event.button !== 0 || !last) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const next: Drag = { id: event.pointerId, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2,
      radius: rect.width / 2, origin: index, angle: 0, moved: false, selected: index, tracker: createPointerVelocityTracker() };
    const tick = (event.target as HTMLElement).closest("[data-tick]")?.getAttribute("data-tick");
    if (tick != null) next.tick = Number(tick);
    next.angle = pointerAngle(event, next);
    if (next.tick == null && Math.abs(next.angle) > bound + 15) return;
    next.tracker.reset(next.angle, event.timeStamp);
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.classList.add(styles.held!);
    drag.current = next;
  }
  function move(event: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (disabled || !d || d.id !== event.pointerId || Math.hypot(event.clientX - d.x, event.clientY - d.y) < d.radius * 0.46) return;
    const a = pointerAngle(event, d);
    if ((!d.moved && Math.abs(a - d.angle) < 2) || Math.abs(a - d.angle) > 180) return;
    d.moved = true;
    d.angle = clamp(a, bound);
    d.tracker.push(d.angle, event.timeStamp);
    travel(d.angle, true);
    const selected = Math.round((d.angle + bound) / step);
    if (selected === d.selected) return;
    d.selected = selected;
    onSelect(selected);
  }
  function finish(event: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || d.id !== event.pointerId) return;
    drag.current = null;
    event.currentTarget.classList.remove(styles.held!);
    if (disabled) { travel(index * step - bound); return; }
    const cancelled = event.type !== "pointerup";
    const i = cancelled ? Math.min(last, d.origin) : !d.moved && d.tick != null ? Math.min(last, d.tick) : step ? Math.round((clamp(d.angle, bound) + bound) / step) : 0;
    onSelect(i);
    if (d.moved) travel(i * step - bound, false, cancelled ? 0 : clamp(d.tracker.velocityPxPerSec(event.timeStamp), 100));
  }

  return <div className={styles.dial} role="slider" tabIndex={disabled ? -1 : 0} aria-disabled={disabled}
    style={{ "--orbit-bound": `${bound}deg` } as CSSProperties}
    aria-label="Free opening" aria-valuemin={1} aria-valuemax={slots.length} aria-valuenow={index + 1}
    aria-valuetext={rangeLabel(slot.start, slot.end, zone)} data-no-route-swipe data-swipe-views-horizontal-scroll
    onKeyDown={event => {
      if (disabled) return;
      const keys: Record<string, number> = { ArrowRight: index + 1, ArrowUp: index + 1, ArrowLeft: index - 1, ArrowDown: index - 1, Home: 0, End: last };
      const next = keys[event.key];
      if (next === undefined) return;
      event.preventDefault();
      event.stopPropagation();
      onSelect(next);
    }}>
    <div className={styles.focusTime} aria-hidden>
      <span className={styles.period}>{phase}</span>
      <span className={styles.digital} ref={readout}>
        <span className={styles.dialTime}>{time} <small>{period}</small></span>
        <span className={styles.dialEnd}>to {clockLabel(slot.end, zone).toUpperCase()}</span>
      </span>
    </div>
    <div className={styles.picture} key={phase} aria-hidden><DayArt phase={phase} /></div>
    {last > 0 && <>
      <svg className={styles.openings} viewBox="0 0 100 100" aria-hidden="true">
        {slots.map((item, i) => {
          const theta=(step*i-bound)*Math.PI/180;
          return <circle key={item.start} cx={50+44.25*Math.sin(theta)} cy={50-44.25*Math.cos(theta)}
            r={slots.length>60 ? .39 : marks.some(m=>m.n===i) ? .67 : .49} />
        })}
      </svg>
      <div className={styles.thumb} ref={thumb} aria-hidden />
      <div className={styles.annulus} aria-hidden onPointerDown={begin} onPointerMove={move}
        onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}>
        {marks.map(mark => <span className={styles.mark} key={mark.n} data-tick={mark.n}
          data-current={mark.n === index || undefined}
          style={{ left: mark.left + "%", top: mark.top + "%" }}>
          {mark.label}{bothPeriods && <em>{mark.suffix?.toUpperCase()}</em>}
        </span>)}
      </div>
      <div className={styles.centerPan} aria-hidden />
    </>}
  </div>;
}
