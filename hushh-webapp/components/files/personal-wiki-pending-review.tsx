"use client";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { TaskAlertDialogContent } from "@/lib/morphy-ux/ui/task-surfaces";
import type { WikiCandidateItem } from "@/lib/files/service";

/** Plain name for a memory area id such as `food_and_drink`. */
export function memoryAreaLabel(domain: string): string {
  const words = String(domain || "").replace(/[_\-/.]+/g, " ").trim();
  if (!words) return "your memory";
  return words.charAt(0).toUpperCase() + words.slice(1).toLowerCase();
}

function sharingLine(item: WikiCandidateItem): string {
  const count = item.activeRecipientCount ?? 0;
  if (count <= 0) return "Only you can see this.";
  const people = count === 1 ? "1 person you share" : `${count} people you share`;
  return `${people} ${memoryAreaLabel(item.domain).toLowerCase()} with will see this after you confirm.`;
}

/**
 * Lets the person read a pending memory update in full before it is saved.
 * Confirm stays a tap in this review; nothing is applied from the list row.
 */
export function PendingMemoryReview({
  item,
  disabled,
  onClose,
  onConfirm,
}: {
  item: WikiCandidateItem | null;
  disabled: boolean;
  onClose: () => void;
  onConfirm: (item: WikiCandidateItem) => void;
}) {
  const conflicted = item?.state !== "private_candidate";
  return (
    <AlertDialog open={item !== null} onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <TaskAlertDialogContent data-testid="pending-memory-review">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {conflicted ? "This update differs from what One knows" : "Save this to memory?"}
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-3 text-left">
              <p className="whitespace-pre-wrap break-words text-sm text-foreground">
                {item?.statement || "One noticed an update but could not read its wording."}
              </p>
              <p className="text-xs text-muted-foreground">
                Goes to {item ? memoryAreaLabel(item.domain) : "your memory"}.{" "}
                {item ? sharingLine(item) : null}
              </p>
              {conflicted ? (
                <p className="text-xs text-muted-foreground">
                  Your verified details stay as they are. Ask One in chat to change them.
                </p>
              ) : null}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{conflicted ? "Close" : "Not now"}</AlertDialogCancel>
          {!conflicted && item ? (
            <AlertDialogAction disabled={disabled} onClick={() => onConfirm(item)}>
              Confirm
            </AlertDialogAction>
          ) : null}
        </AlertDialogFooter>
      </TaskAlertDialogContent>
    </AlertDialog>
  );
}
