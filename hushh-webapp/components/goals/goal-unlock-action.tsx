"use client";

import { useState } from "react";
import { useAuth } from "@/hooks/use-auth";
import dynamic from "next/dynamic";
import { HelperText } from "@/components/app-ui/typography";
import { Button } from "@/lib/morphy-ux/button";

const VaultUnlockDialog = dynamic(() => import("@/components/vault/vault-unlock-dialog").then(module => module.VaultUnlockDialog), { ssr: false });

export function GoalUnlockAction() {
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  return <div className="space-y-3">
    <HelperText as="p">Your goals are saved in your vault. Unlock to see and edit them.</HelperText>
    <Button disabled={!user} onClick={() => setOpen(true)}>Unlock vault</Button>
    {user && open ? <VaultUnlockDialog user={user} open onOpenChange={setOpen}
      title="Unlock vault" description="Unlock to see and edit your goals."
      onSuccess={() => setOpen(false)} /> : null}
  </div>;
}
