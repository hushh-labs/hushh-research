"use client";

import { useRef } from "react";
import { UserRound } from "@/components/icons";
import { IdentityVerifiedBadge } from "@/components/profile/identity-verified-badge";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { useIdentityVerificationStatus } from "@/hooks/use-identity-verification-status";
import { identityVerificationDisplay } from "@/lib/profile/identity-verification-display";
import { useSandboxIdentityVerification } from "@/hooks/use-sandbox-identity-verification";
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
  const { owner, status } = useIdentityVerificationStatus();
  const demoResult = useSandboxIdentityVerification(owner);
  const { verified } = identityVerificationDisplay(status);
  const simulated = !verified && demoResult?.result === "verified";
  const initials = displayName?.split(" ").map((part) => part[0]).join("").slice(0, 2).toUpperCase();
  return <ShellActionSurface
    variant="avatar"
    aria-label="Open Profile"
    aria-description={verified ? "Identity verified" : simulated ? "Test identity verified" : undefined}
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
    <span className="relative block size-9">
      <Avatar className="size-9 ring-1 ring-black/[0.08] dark:ring-white/[0.14]">
        {avatarUrl ? <AvatarImage src={avatarUrl} alt="" /> : null}
        <AvatarFallback className="bg-[color:var(--app-neutral-fill)] text-[14px] font-semibold leading-5 text-foreground">
          {initials || <UserRound className="h-4 w-4" />}
        </AvatarFallback>
      </Avatar>
      {verified || simulated ? <IdentityVerifiedBadge className="absolute -bottom-px -right-px size-3.5" simulated={simulated} /> : null}
    </span>
  </ShellActionSurface>;
}
