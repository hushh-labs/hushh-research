"use client";

import { useState } from "react";
import { TaskAlertDialogContent } from "@hushh/morphy/ui/task-surfaces";

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button as ActionButton } from "@/components/ui/button";
import { useAuth } from "@/hooks/use-auth";
import {
  isValidatedAuthSessionOwnerCurrent,
  snapshotValidatedAuthSessionOwner,
} from "@/lib/auth/session-owner";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";
import { ConsentCenterService } from "@/lib/services/consent-center-service";

/** Hides finished History entries for the owner. No record is deleted. */
export function ConsentHistoryClearDialog({
  open,
  onOpenChange,
  onCleared,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCleared: () => void;
}) {
  const { user, userId } = useAuth();
  const [state, setState] = useState<"idle" | "busy" | "failed" | "cleared">("idle");
  const busy = state === "busy";

  const close = () => {
    setState("idle");
    onOpenChange(false);
  };
  const clear = async () => {
    const owner = snapshotValidatedAuthSessionOwner();
    setState("busy");
    try {
      const idToken = await user?.getIdToken?.();
      if (!idToken || !owner || owner.userId !== userId || !isValidatedAuthSessionOwnerCurrent(owner)) {
        setState("failed");
        return;
      }
      await ConsentCenterService.clearHistory({ idToken, userId });
      setState("cleared");
      onOpenChange(false);
      if (!isValidatedAuthSessionOwnerCurrent(owner)) return;
      toast.success("History cleared");
      onCleared();
    } catch {
      setState("failed");
    }
  };

  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!next && !busy) close(); }}>
      <TaskAlertDialogContent
        taskSize="confirm"
        className="consent-presentation-surface"
        onCloseAutoFocus={(event) => {
          // The button that opened this goes away with the cleared items.
          const tab = document.getElementById("top-shell-consent-tab-history");
          if (state !== "cleared" || !tab) return;
          event.preventDefault();
          tab.focus();
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>Clear history?</AlertDialogTitle>
          <AlertDialogDescription>
            This hides finished items from History on all your devices. Hussh keeps the records for
            safety. Active access and waiting requests stay.
          </AlertDialogDescription>
          {state === "failed" ? (
            <p role="alert" className="text-sm text-destructive">Couldn&apos;t clear history. Try again.</p>
          ) : null}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <ActionButton type="button" variant="danger" size="action" disabled={busy} onClick={() => void clear()}>
            {busy ? "Clearing…" : "Clear history"}
          </ActionButton>
        </AlertDialogFooter>
      </TaskAlertDialogContent>
    </AlertDialog>
  );
}
