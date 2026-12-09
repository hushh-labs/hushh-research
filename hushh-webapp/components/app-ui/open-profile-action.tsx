"use client";

import { useRef } from "react";
import { UserRound } from "@/components/icons";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { appHaptic } from "@/lib/capacitor/app-haptics";
import { requestProfilePaneOpen, requestProfilePanePrewarm } from "@/lib/navigation/profile-pane";
import { ShellActionSurface } from "./shell-action-surface";
import {
  isCrossControlSidePaneGhostClick,
  isDuplicateSidePaneClick,
  isPrimarySidePanePointerDown,
  recordSidePanePointerToggle,
} from "./side-pane-surface";

/** The signed-in Profile trigger shared by the top shell and route-owned headers. */
export function OpenProfileAction({ avatarUrl, displayName }: {
  avatarUrl?: string | null;
  displayName?: string | null;
}) {
  const lastPointerActivationRef = useRef(0);
  const initials = displayName?.split(" ").map((part) => part[0]).join("").slice(0, 2).toUpperCase();
  return <ShellActionSurface
    variant="avatar"
    aria-label="Open Profile"
    onPointerEnter={requestProfilePanePrewarm}
    onFocus={requestProfilePanePrewarm}
    onPointerDown={(event) => {
      if (!isPrimarySidePanePointerDown(event)) return;
      event.preventDefault();
      event.stopPropagation();
      lastPointerActivationRef.current = recordSidePanePointerToggle("right");
      appHaptic("light");
      requestProfilePaneOpen("tap", event.currentTarget);
    }}
    onClick={(event) => {
      if (
        isDuplicateSidePaneClick(event, lastPointerActivationRef.current) ||
        isCrossControlSidePaneGhostClick(event, "right")
      ) {
        event.preventDefault();
        return;
      }
      appHaptic("light");
      requestProfilePaneOpen("tap", event.currentTarget);
    }}
  >
    <Avatar className="size-9 ring-1 ring-black/[0.08] dark:ring-white/[0.14]">
      {avatarUrl ? <AvatarImage src={avatarUrl} alt="" /> : null}
      <AvatarFallback className="bg-[color:var(--app-neutral-fill)] text-[14px] font-semibold leading-5 text-foreground">
        {initials || <UserRound className="h-4 w-4" />}
      </AvatarFallback>
    </Avatar>
  </ShellActionSurface>;
}
