"use client";
import { useRef, useState } from "react";
import {
  ChevronRight,
  LogOut,
  KeyRound,
  Plus,
  ShieldCheck,
  Trash2,
} from "@/components/icons";
import { SmsTextIcon } from "@/components/one-location/redesign/sms-text-icon";
import { cn } from "@/lib/utils";
import { Button } from "@hushh/morphy/ui/button";
import styles from "../connect-workspace.module.css";

export type ConnectCircleIconKind = "sms" | "trusted" | "circle";

const CIRCLE_INITIAL_TONES = [
  "bg-[#EAF2FF] text-[#0B57D0] dark:bg-[#1E2E4A] dark:text-[#8AB4F8]",
  "bg-[#EBF7EE] text-[#137333] dark:bg-[#1C3324] dark:text-[#81C995]",
  "bg-[#FEF3E6] text-[#B06000] dark:bg-[#3B2A18] dark:text-[#FDD663]",
  "bg-[#F3ECFF] text-[#681DA8] dark:bg-[#2F2142] dark:text-[#C58AF9]",
  "bg-[#FCEBF2] text-[#A50E56] dark:bg-[#3D1F2D] dark:text-[#F48FB1]",
  "bg-[#E6F7F7] text-[#00796B] dark:bg-[#193534] dark:text-[#80CBC4]",
] as const;

function circleInitialTone(title: string): string {
  let hash = 0;
  for (let i = 0; i < title.length; i++) {
    hash = (hash * 31 + title.charCodeAt(i)) >>> 0;
  }
  return CIRCLE_INITIAL_TONES[hash % CIRCLE_INITIAL_TONES.length] ?? CIRCLE_INITIAL_TONES[0];
}

/** Gesture presentation only: swiping reveals the confirmed delete/leave action. */
export function ConnectCircleRow({
  title,
  description,
  testId,
  action,
  iconKind = "circle",
  onOpen,
  onDestructive,
}: {
  title: string;
  description: string;
  testId: string;
  action: "delete" | "leave" | null;
  iconKind?: ConnectCircleIconKind;
  onOpen: () => void;
  onDestructive: () => void;
}) {
  const [revealed, setRevealed] = useState(false);
  const [dragging, setDragging] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);
  const gesture = useRef<{
    x: number;
    y: number;
    offset: number;
    moved: boolean;
  } | null>(null);
  const ignoreClick = useRef(false);
  const label = action === "delete" ? "Delete" : "Leave";
  const settle = (next: boolean) => {
    if (rowRef.current) {
      rowRef.current.style.transition = "";
      rowRef.current.style.transform = `translateX(${next ? -92 : 0}px)`;
    }
    setRevealed(next);
  };
  const open = (event: React.MouseEvent) => {
    event.stopPropagation();
    if (revealed) settle(false);
    else onOpen();
  };
  return (
    <div
      className={styles.swipeRow}
      data-swipe-views-horizontal-scroll=""
      style={{ touchAction: "pan-y" }}
      onPointerDown={(event) => {
        if (action && event.button === 0) {
          ignoreClick.current = false;
          gesture.current = {
            x: event.clientX,
            y: event.clientY,
            offset: revealed ? -92 : 0,
            moved: false,
          };
        }
      }}
      onPointerMove={(event) => {
        const start = gesture.current;
        if (!start || !rowRef.current) return;
        const dx = event.clientX - start.x,
          dy = event.clientY - start.y;
        if (!start.moved && Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) {
          gesture.current = null;
          return;
        }
        if (Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy) * 1.4) {
          start.moved = true;
          setDragging(true);
          event.currentTarget.setPointerCapture(event.pointerId);
        }
        if (!start.moved) return;
        start.offset = Math.max(-92, Math.min(0, (revealed ? -92 : 0) + dx));
        rowRef.current.style.transition = "none";
        rowRef.current.style.transform = `translateX(${start.offset}px)`;
      }}
      onPointerUp={(event) => {
        const start = gesture.current;
        if (start?.moved) {
          ignoreClick.current = true;
          settle(start.offset < -36);
          if (event.currentTarget.hasPointerCapture(event.pointerId))
            event.currentTarget.releasePointerCapture(event.pointerId);
        }
        setDragging(false);
        gesture.current = null;
      }}
      onPointerCancel={() => {
        gesture.current = null;
        ignoreClick.current = false;
        setDragging(false);
        settle(revealed);
      }}
      onClickCapture={(event) => {
        if (ignoreClick.current) {
          event.preventDefault();
          event.stopPropagation();
          ignoreClick.current = false;
        }
      }}
    >
      {action ? (
        <button
          type="button"
          className={styles.swipeAction}
          data-action={action}
          data-visible={revealed || dragging ? "true" : "false"}
          aria-label={`${label} ${title}`}
          aria-hidden={!revealed}
          tabIndex={revealed ? 0 : -1}
          onClick={event => { event.stopPropagation(); onDestructive(); }}
        >
          {action === "delete" ? (
            <Trash2 inheritColor aria-hidden="true" className="size-4" />
          ) : (
            <LogOut aria-hidden="true" className="size-4" />
          )}
          {label}
        </button>
      ) : null}
      <div ref={rowRef} className={styles.circleRow}>
        <button
          type="button"
          className={styles.circleOpen}
          data-testid={testId}
          aria-label={`Open ${title} circle, ${description}`}
          onClick={open}
        >
          <div
            aria-hidden="true"
            className={cn(
              styles.circleIcon,
              iconKind === "sms"
                ? "!rounded-full bg-[color:var(--app-destructive)] text-[color:var(--app-destructive-fg)]"
                : iconKind === "trusted"
                  ? "bg-[#E8F2FF] text-[#0071E3] dark:bg-[color:var(--app-accent-soft)] dark:text-[color:var(--app-accent)]"
                  : circleInitialTone(title),
            )}
          >
            {iconKind === "sms" ? (
              <SmsTextIcon bare className="text-[11px] tracking-[-0.02em]" />
            ) : iconKind === "trusted" ? (
              <ShieldCheck className="size-[18px]" />
            ) : (
              <span className="text-[15px] font-medium leading-none">
                {title.trim().charAt(0).toUpperCase() || "C"}
              </span>
            )}
          </div>
          <div className={styles.circleText}>
            <strong data-connect-role="name">{title}</strong>
            <small data-connect-role="description">{description}</small>
          </div>
        </button>
        <Button
          type="button"
          variant="plain"
          size="icon-touch"
          className="min-h-11 min-w-11"
          aria-label={`Open ${title}`}
          onClick={open}
        >
          <ChevronRight aria-hidden="true" className="size-4" />
        </Button>
      </div>
    </div>
  );
}

/** Shared presentation for the existing Create/Join entry points. */
export function ConnectCircleHeading({
  title,
  count,
  action,
  onAction,
  showAction = true,
}: {
  title: string;
  count?: number;
  action: "create" | "join";
  onAction: () => void;
  showAction?: boolean;
}) {
  const create = action === "create";
  return (
    <div className={styles.circleHeading}>
      <h2>
        {title}
        {count !== undefined ? (
          <>
            {" "}
            <span className={styles.count}>
              {count} {count === 1 ? "circle" : "circles"}
            </span>
          </>
        ) : null}
      </h2>
      {showAction ? (
        <Button
          type="button"
          variant={create ? "blue" : "plain"}
          size="compact"
          className={create ? "min-h-11 rounded-full" : `min-h-11 ${styles.utilityAction}`}
          showRipple={create}
          onClick={onAction}
          data-testid={`connect-circle-${action}`}
        >
          {create ? (
            <Plus aria-hidden="true" className="mr-1.5 size-4" />
          ) : (
            <KeyRound inheritColor aria-hidden="true" className="mr-1.5 size-4 text-current" />
          )}
          <span>{create ? "Create circle" : "Join with code"}</span>
        </Button>
      ) : null}
    </div>
  );
}
