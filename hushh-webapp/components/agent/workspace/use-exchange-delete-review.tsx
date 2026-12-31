"use client";

import { useState } from "react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { isVaultUnlockGenerationCurrent } from "@/lib/vault/session-epoch";

type DeleteReviewOptions = {
  ownerId: string | null | undefined;
  conversationId: string | null;
  unlockGeneration: number;
  pathname: string;
  active: boolean;
  isCurrent: () => boolean;
  onDelete: (messageId: string) => void;
};

/** One confirmation for all message menus. Keep only the target ID, never the message text. */
export function useExchangeDeleteReview({
  ownerId, conversationId, unlockGeneration, pathname, active, isCurrent, onDelete,
}: DeleteReviewOptions) {
  const [review, setReview] = useState<{ scope: string; messageId: string } | null>(null);
  const [showDetails, setShowDetails] = useState(false);
  const scope = JSON.stringify([ownerId, conversationId, unlockGeneration, pathname]);
  const available = active && Boolean(ownerId);
  const open = available && review?.scope === scope;
  // A retained chat must not reopen an old confirmation when its owner returns.
  if (review && !open) {
    setReview(null);
    if (showDetails) setShowDetails(false);
  }

  function closeReview() {
    setReview(null);
    setShowDetails(false);
  }

  function requestDeleteExchange(messageId: string) {
    if (available && messageId && isVaultUnlockGenerationCurrent(unlockGeneration) && isCurrent()) {
      setShowDetails(false);
      setReview({ scope, messageId });
    }
  }

  function confirm() {
    closeReview();
    if (open && review && isVaultUnlockGenerationCurrent(unlockGeneration) && isCurrent()) {
      onDelete(review.messageId);
    }
  }

  useBackLayer(pathname, open ? 4 : 0, () => {
    closeReview();
    return true;
  });

  const deleteExchangeDialog = (
    <AlertDialog open={open} onOpenChange={(next) => { if (!next) closeReview(); }}>
      <AlertDialogContent size="sm" className="gap-4 p-5">
        <AlertDialogHeader className="place-items-start text-left">
          <AlertDialogTitle>
            {conversationId ? "Delete this message?" : "Remove from this screen?"}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {conversationId
              ? "Removes your message and One’s reply. This can’t be undone."
              : "Hides this message from this screen only."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {showDetails ? (
          <p
            data-testid="exchange-delete-details"
            className="rounded-xl bg-foreground/[0.045] px-3 py-2 text-xs leading-relaxed text-muted-foreground"
          >
            {conversationId
              ? "Also removes related tool activity from chat history and future context."
              : "It may still appear in chat history and future context."}
            {" "}Saved memories stay in Memory. Completed actions won’t be undone.
          </p>
        ) : null}
        <div className="flex flex-col gap-2">
          <AlertDialogAction size="action" variant="destructive" className="w-full" onClick={confirm}>
            {conversationId ? "Delete" : "Remove"}
          </AlertDialogAction>
          <AlertDialogCancel size="action" className="w-full">
            Cancel
          </AlertDialogCancel>
          <Button
            type="button"
            variant="secondary"
            size="action"
            aria-expanded={showDetails}
            className="w-full border-transparent bg-foreground/[0.05] text-foreground hover:bg-foreground/[0.09]"
            onClick={() => setShowDetails((prev) => !prev)}
          >
            {showDetails ? "Hide details" : "Learn more"}
          </Button>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );

  return { requestDeleteExchange, deleteExchangeDialog };
}
