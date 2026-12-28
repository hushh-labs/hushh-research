"use client";

import {
  BookOpen,
  Briefcase,
  Coins,
  Heart,
  ShoppingBag,
  Target,
} from "@/components/icons";
import {
  GOAL_VISUAL_TYPE_META,
  type GoalVisualType,
} from "@/lib/goals/goal-presentation";
import { cn } from "@/lib/utils";

export function GoalTypeGlyph({
  type,
  className,
}: {
  type: GoalVisualType;
  className?: string;
}) {
  switch (type) {
    case "buy":
      return <ShoppingBag className={className} aria-hidden="true" />;
    case "save":
      return <Coins className={className} aria-hidden="true" />;
    case "health":
      return <Heart className={className} aria-hidden="true" />;
    case "work":
      return <Briefcase className={className} aria-hidden="true" />;
    case "learn":
      return <BookOpen className={className} aria-hidden="true" />;
    case "custom":
    default:
      return <Target className={className} aria-hidden="true" />;
  }
}

export function GoalTypeIconBadge({
  type,
  size = "md",
  className,
}: {
  type: GoalVisualType;
  size?: "sm" | "md";
  className?: string;
}) {
  const meta = GOAL_VISUAL_TYPE_META[type];
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-full",
        size === "sm" ? "size-8" : "size-10",
        meta.badgeClass,
        className,
      )}
    >
      <GoalTypeGlyph type={type} className={size === "sm" ? "size-4" : "size-5"} />
    </span>
  );
}
