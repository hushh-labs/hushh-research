"use client";

import { Button } from "@/components/ui/button";

type ReferralInviteActionsProps = { onShare: () => void };

export function ReferralInviteActions({ onShare }: ReferralInviteActionsProps) {
  return (
    <div className="referral-invite-actions" role="group" aria-label="Share your invite link">
      <Button size="flow" data-ui-primary="" onClick={onShare}>Invite</Button>
    </div>
  );
}
