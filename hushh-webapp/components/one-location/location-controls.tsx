"use client";

import { openPersonProfilePreview } from "@/lib/connections/person-profile-preview";
import { SegmentedTabs } from "@/lib/morphy-ux/ui";
import { cn } from "@/lib/utils";

export type ShareMode = "share" | "request";

function initialsForLabel(label: string): string {
  const words = label
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length >= 2) {
    const first = words[0]?.[0] || "";
    const second = words[1]?.[0] || "";
    return `${first}${second}`.toUpperCase();
  }
  return (words[0]?.slice(0, 2) || "?").toUpperCase();
}

function avatarColor(_index: number): string {
  return "bg-[color:var(--app-accent-surface)]";
}

export function AvatarBubble({
  userId,
  label,
  index,
  size = "md",
  muted = false,
}: {
  userId?: string | null;
  label: string;
  index: number;
  size?: "sm" | "md" | "lg";
  muted?: boolean;
}) {
  const Root = userId ? "button" : "span";
  return (
    <Root
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-full font-semibold uppercase",
        size === "sm" && "h-9 w-9 text-[15px]",
        size === "md" && "h-[52px] w-[52px] text-[18px]",
        size === "lg" && "h-11 w-11 text-[17px]",
        muted
          ? "bg-[#e5e5ea] text-[#8e8e93] dark:bg-white/10 dark:text-white/55"
          : `${avatarColor(index)} text-[color:var(--app-accent-deep)]`,
      )}
      type={userId ? "button" : undefined}
      aria-hidden={userId ? undefined : true}
      aria-label={userId ? `View ${label}'s profile` : undefined}
      onClick={userId ? event => { event.preventDefault(); event.stopPropagation(); openPersonProfilePreview({ userId }, event.currentTarget); } : undefined}
    >
      {initialsForLabel(label)}
    </Root>
  );
}

export function SegmentedModeControl({
  value,
  onChange,
}: {
  value: ShareMode;
  onChange: (value: ShareMode) => void;
}) {
  return (
    <SegmentedTabs
      ariaLabel="Choose location sharing mode"
      value={value}
      onValueChange={(next) => onChange(next as ShareMode)}
      options={[
        { value: "share", label: "Share" },
        { value: "request", label: "Request" },
      ]}
      className="w-full"
    />
  );
}
