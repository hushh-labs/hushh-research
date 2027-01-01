"use client";

import { useState } from "react";
import { useAuth } from "@/hooks/use-auth";
import dynamic from "next/dynamic";
import { HelperText } from "@/components/app-ui/typography";
import { Button } from "@hushh/morphy/ui/button";

const VaultUnlockDialog = dynamic(() => import("@/components/vault/vault-unlock-dialog").then(module => module.VaultUnlockDialog), { ssr: false });

export function GoalUnlockAction({
  message = "Your goals are saved in your vault. Unlock to see and edit them.",
  description = "Unlock to see and edit your goals.",
}: {
  message?: string;
  description?: string;
} = {}) {
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  return (
    <div data-one-type-scale="16-14-12" className="space-y-4">
      <div className="space-y-1.5">
        <p data-one-type-role="heading" className="text-one-heading font-semibold text-foreground">
          Unlock your vault to open Goals
        </p>
        <HelperText as="p" data-profile-role="description">{message}</HelperText>
      </div>
      <ul className="list-disc space-y-1.5 pl-5 text-one-body text-[color:var(--app-secondary-label)]">
        <li>Review active goals, progress, and your next step.</li>
        <li>Create a new goal with a target date, outcome, and steps.</li>
        <li>Keep every goal step synced with your Tasks list.</li>
      </ul>
      <div>
        <Button className="min-h-11 rounded-full px-5" disabled={!user} onClick={() => setOpen(true)}>
          Unlock vault
        </Button>
      </div>
      {user && open ? <VaultUnlockDialog user={user} open onOpenChange={setOpen}
        title="Unlock vault" description={description}
        onSuccess={() => setOpen(false)} /> : null}
    </div>
  );
}
