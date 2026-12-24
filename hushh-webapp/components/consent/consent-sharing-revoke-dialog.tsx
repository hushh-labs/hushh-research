"use client";

import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";

import { TaskAlertDialogContent } from "@hushh/morphy/ui/task-surfaces";

/**
 * The one stop-sharing confirmation for every path (Active row, grant detail,
 * History, Profile). It says who loses access, what they lose, when it stops and that past use stays in History. Refund and processing-cost
 * details appear only for paid access.
 */
export function ConsentSharingRevokeDialog({
  open,
  onOpenChange,
  counterpartLabel,
  informationLabel = null,
  isPaid = false,
  isPaidCalendar = false,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  counterpartLabel: string;
  /** What they lose, in plain words ("Everything in your memory"). */
  informationLabel?: string | null;
  isPaid?: boolean;
  isPaidCalendar?: boolean;
  onConfirm: () => void;
}) {
  return (
          <AlertDialog
            open={open}
            onOpenChange={onOpenChange}
          >
            <TaskAlertDialogContent taskSize="confirm" className="consent-presentation-surface">
              <AlertDialogHeader>
                <AlertDialogTitle>
                  Stop sharing with {counterpartLabel}?
                </AlertDialogTitle>
                <AlertDialogDescription>
                  {informationLabel?.trim()
                    ? `${informationLabel.trim()} will stop being shared after 5 seconds. You can undo during that time. Past use stays in History.`
                    : "You have 5 seconds to undo before their access ends. Past use stays in History."}
                  {isPaid && isPaidCalendar ? (
                    <>
                      {" "}
                      For paid calendar bookings, unused calendar time is
                      refunded. You bear processing costs that are not
                      returned; a refund can reduce your earnings below zero.
                      Revocation remains available while settlement is being
                      reconciled.
                    </>
                  ) : isPaid ? (
                    <>
                      {" "}
                      Processing costs are not returned. Revocation remains
                      available while settlement is being reconciled.
                    </>
                  ) : null}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel size="action">Keep sharing</AlertDialogCancel>
                <AlertDialogAction
                  variant="destructive"
                  onClick={onConfirm}
                  size="flow"
                >
                  Stop sharing
                </AlertDialogAction>
              </AlertDialogFooter>
            </TaskAlertDialogContent>
          </AlertDialog>
  );
}

