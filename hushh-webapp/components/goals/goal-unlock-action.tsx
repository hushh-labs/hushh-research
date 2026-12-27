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
  return <div className="space-y-3">
    <HelperText as="p" data-profile-role="description">{message}</HelperText>
    <Button className="min-h-11 rounded-full px-4" disabled={!user} onClick={() => setOpen(true)}>Unlock vault</Button>
    {user && open ? <VaultUnlockDialog user={user} open onOpenChange={setOpen}
      title="Unlock vault" description={description}
      onSuccess={() => setOpen(false)} /> : null}
  </div>;
}
