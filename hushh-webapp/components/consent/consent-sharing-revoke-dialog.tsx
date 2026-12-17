"use client";

import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";

import { TaskAlertDialogContent } from "@/lib/morphy-ux/ui/task-surfaces";

/** Consent revocation confirmation; shows refund and processing-cost details only for paid access. */
export function ConsentSharingRevokeDialog({
  open,
  onOpenChange,
  counterpartLabel,
  isPaid = false,
  isPaidCalendar = false,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  counterpartLabel: string;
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
                  They lose this access right away. The change stays visible in
                  History.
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
