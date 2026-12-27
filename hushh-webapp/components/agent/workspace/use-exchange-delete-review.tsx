"use client";

import { useState } from "react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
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
  const scope = JSON.stringify([ownerId, conversationId, unlockGeneration, pathname]);
  const available = active && Boolean(ownerId);
  const open = available && review?.scope === scope;
  // A retained chat must not reopen an old confirmation when its owner returns.
  if (review && !open) setReview(null);

  function requestDeleteExchange(messageId: string) {
    if (available && messageId && isVaultUnlockGenerationCurrent(unlockGeneration) && isCurrent()) {
      setReview({ scope, messageId });
    }
  }

  function confirm() {
    setReview(null);
    if (open && review && isVaultUnlockGenerationCurrent(unlockGeneration) && isCurrent()) {
      onDelete(review.messageId);
    }
  }

  useBackLayer(pathname, open ? 4 : 0, () => {
    setReview(null);
    return true;
  });

  const deleteExchangeDialog = (
    <AlertDialog open={open} onOpenChange={(next) => { if (!next) setReview(null); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {conversationId ? "Delete this exchange?" : "Remove this exchange from view?"}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {conversationId
              ? "This removes your message, any reply and related tool activity from chat history and the context One uses for future replies."
              : "This only removes the exchange from this screen. It may still appear in chat history and the context One uses for future replies."}
            {" "}Saved memories stay in Memory until you remove them there. Completed actions won’t be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel size="action">Cancel</AlertDialogCancel>
          <AlertDialogAction size="action" variant="destructive" onClick={confirm}>
            {conversationId ? "Delete exchange" : "Remove from view"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );

  return { requestDeleteExchange, deleteExchangeDialog };
}
