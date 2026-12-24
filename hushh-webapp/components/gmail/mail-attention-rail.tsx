"use client";

import { useEffect, useRef, type PointerEvent, type ReactNode } from "react";
import styles from "./mail-brief.module.css";

const MOBILE_RAIL = "(width < 768px)";
const SWIPE_DISTANCE = 48;

function cardStops(rail: HTMLUListElement) {
  const left = rail.firstElementChild?.getBoundingClientRect().left ?? 0;
  return Array.from(rail.children, (card) => card.getBoundingClientRect().left - left);
}

function nearestStop(stops: number[], position: number) {
  return stops.reduce((nearest, stop, index) =>
    Math.abs(stop - position) < Math.abs(stops[nearest]! - position) ? index : nearest, 0);
}

function settle(rail: HTMLUListElement, stops: number[], start: number, direction: number) {
  const step = Math.sign(direction * (stops[1] || 1));
  const target = Math.min(stops.length - 1, Math.max(0, start + step));
  rail.scrollTo({
    left: stops[target],
    behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
  });
}

type Drag = { id: number; x: number; y: number; scroll: number; stops: number[]; active: boolean };

export function MailAttentionRail({ children }: { children: ReactNode }) {
  const railRef = useRef<HTMLUListElement>(null);
  const dragRef = useRef<Drag | null>(null);
  const suppressClick = useRef(false);

  useEffect(() => {
    const rail = railRef.current;
    if (!rail) return;
    const mobile = window.matchMedia(MOBILE_RAIL);
    let lastWheel = -Infinity;
    let distance = 0;
    let advanced = false;
    const onWheel = (event: WheelEvent) => {
      if (!mobile.matches || rail.children.length < 2 || event.ctrlKey ||
          Math.abs(event.deltaX) <= Math.abs(event.deltaY) || !event.cancelable) return;
      event.preventDefault();
      if (event.timeStamp - lastWheel > 160) {
        distance = 0;
        advanced = false;
      }
      lastWheel = event.timeStamp;
      distance += event.deltaX * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rail.clientWidth : 1);
      if (advanced || Math.abs(distance) < 24) return;
      advanced = true;
      const stops = cardStops(rail);
      settle(rail, stops, nearestStop(stops, rail.scrollLeft), distance);
    };
    rail.addEventListener("wheel", onWheel, { passive: false });
    return () => rail.removeEventListener("wheel", onWheel);
  }, []);

  function finish(event: PointerEvent<HTMLUListElement>) {
    const drag = dragRef.current;
    if (!drag || drag.id !== event.pointerId) return;
    dragRef.current = null;
    if (!drag.active) return;
    const rail = event.currentTarget;
    delete rail.dataset.dragging;
    const travel = drag.x - event.clientX;
    const direction = event.type === "pointerup" && Math.abs(travel) >= SWIPE_DISTANCE ? travel : 0;
    settle(rail, drag.stops, nearestStop(drag.stops, drag.scroll), direction);
  }

  return (
    <ul
      ref={railRef}
      className={`${styles.cards} ${styles.attentionGrid}`}
      data-testid="attention-list"
      data-swipe-views-horizontal-scroll=""
      onPointerDown={event => {
        if (!event.isPrimary) return;
        suppressClick.current = false;
        const rail = event.currentTarget;
        if (event.pointerType !== "touch" || !window.matchMedia(MOBILE_RAIL).matches || rail.children.length < 2) return;
        dragRef.current = { id: event.pointerId, x: event.clientX, y: event.clientY, scroll: rail.scrollLeft, stops: cardStops(rail), active: false };
      }}
      onPointerMove={event => {
        const drag = dragRef.current;
        if (!drag || drag.id !== event.pointerId) return;
        const rail = event.currentTarget;
        const travel = drag.x - event.clientX;
        if (!drag.active) {
          if (Math.abs(travel) < 8 || Math.abs(travel) <= Math.abs(event.clientY - drag.y)) return;
          drag.active = true;
          suppressClick.current = true;
          rail.dataset.dragging = "true";
          rail.setPointerCapture(event.pointerId);
        }
        rail.scrollLeft = drag.scroll + travel;
      }}
      onPointerUp={finish}
      onPointerCancel={finish}
      onLostPointerCapture={event => {
        if (event.target === event.currentTarget) finish(event);
      }}
      onClickCapture={event => {
        if (!suppressClick.current || event.detail === 0) return;
        suppressClick.current = false;
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {children}
    </ul>
  );
}
