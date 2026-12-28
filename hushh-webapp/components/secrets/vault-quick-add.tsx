"use client";

import { useEffect, useState } from "react";
import { TaskDialogContent } from "@hushh/morphy/ui/task-surfaces";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { Dialog, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { defaultVaultGovernance } from "@/lib/pkm/vault-governance";
import { useWebsiteLogins } from "./use-website-logins";
import { VaultManualSecretDialog, type ManualSecretDraft } from "./vault-manual-secret-dialog";
import { WebsiteLoginEditor } from "./website-login-editor";

const blankPasskey: ManualSecretDraft = {
  kind: "passkey", label: "", notes: "", value: "", governance: defaultVaultGovernance("passkey"),
};

/** Mount only from a user tap. Never transfer message content to an editor. */
export default function VaultQuickAdd({ intent, onClose }: {
  intent: "login" | "passkey";
  onClose: () => void;
}) {
  const model = useWebsiteLogins({ loadList: false });
  const [opened] = useState(model.owner);
  const { current, message, busy } = model;
  const retired = model.locked || model.owner !== opened;
  useEffect(() => {
    if (retired || !current()) {
      onClose();
      return;
    }
    if (message && !busy) morphyToast.info(message);
  }, [retired, current, message, busy, onClose]);

  if (retired) return null;
  const change = (open: boolean) => { if (!open && !model.busy) onClose(); };
  if (intent === "passkey") {
    return <VaultManualSecretDialog open initial={blankPasskey} busy={model.busy}
      onOpenChange={change} onSave={async draft => {
        const saved = await model.addManual(draft);
        if (saved) morphyToast.info("Saved to Vault.");
        return saved;
      }} />;
  }
  return (
    <Dialog open onOpenChange={change}>
      <TaskDialogContent size="form">
        <DialogTitle className="sr-only">Add website login to Vault</DialogTitle>
        <DialogDescription>Login details stay in your encrypted Vault and out of chat.</DialogDescription>
        <WebsiteLoginEditor initial={null} busy={model.busy} disabled={model.uncertain}
          onCancel={() => change(false)}
          onSave={async input => {
            if (await model.save(input)) {
              morphyToast.info("Website login saved.");
              onClose();
            }
          }} />
      </TaskDialogContent>
    </Dialog>
  );
}
