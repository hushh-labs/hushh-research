"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { calendarAccountKind } from "@/lib/calendar/calendar-account-kind";

/** What the account pill may say, longest first. Each one is whole: an address is never broken or cut. */
export function accountLabels(label: string): string[] {
  if (!label.includes("@")) return label === "All calendars" ? [label, "All"] : [label];
  return [...new Set([label, label.split("@")[0]!, calendarAccountKind(label), "Google"])];
}

/** The longest of these that fits on one line where the pill is now. The pill's own name always says the whole address. */
export function CalendarAccountLabel({ label, className }: { label: string; className?: string }) {
  const labels = accountLabels(label);
  const node = useRef<HTMLSpanElement>(null);
  const [fit, setFit] = useState({ step: 0 });
  // Settled before anything is painted, so the pill never shows one name and then another.
  useLayoutEffect(() => {
    const line = node.current;
    if (line && fit.step < labels.length - 1 && line.scrollWidth > line.clientWidth) setFit({ step: fit.step + 1 });
  }, [fit, labels.length]);
  useEffect(() => {
    const measureAgain = () => setFit({ step: 0 });
    window.addEventListener("resize", measureAgain);
    // The app's font can arrive after the first measure and be wider.
    void document.fonts?.ready.then(measureAgain);
    return () => window.removeEventListener("resize", measureAgain);
  }, []);
  return <span ref={node} className={className} title={label}>{labels[Math.min(fit.step, labels.length - 1)]}</span>;
}
