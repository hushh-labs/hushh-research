"use client";

import { MapPin } from "@/components/icons";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent as UnscopedDialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { withLocationTypography } from "@/components/one-location/redesign/location-typography";

const DialogContent = withLocationTypography(UnscopedDialogContent);

export interface BackgroundLocationDisclosureDialogProps {
  open: boolean;
  pending?: boolean;
  onOpenChange: (open: boolean) => void;
  onContinue: () => void | Promise<void>;
  onCancel?: () => void;
}

/**
 * Prominent in-app disclosure shown before requesting Android/iOS background
 * location authorization ("Allow all the time" / "Always"). Explains the exact
 * user-facing feature and continuous background access prior to opening system
 * permission prompts or device Settings.
 */
export function BackgroundLocationDisclosureDialog({
  open,
  pending = false,
  onOpenChange,
  onContinue,
  onCancel,
}: BackgroundLocationDisclosureDialogProps) {
  const handleCancel = () => {
    if (pending) return;
    onCancel?.();
    onOpenChange(false);
  };

  return (
    <Dialog modal open={open} onOpenChange={(next) => { if (!pending) onOpenChange(next); }}>
      <DialogContent
        data-testid="background-location-disclosure-dialog"
        className="gap-5 sm:max-w-md"
        showCloseButton={!pending}
        onOpenAutoFocus={(event) => event.preventDefault()}
        srDescription="Review how Hussh One uses background location before opening system Settings."
      >
        <DialogHeader className="pr-8 text-left">
          <span className="flex h-11 w-11 items-center justify-center rounded-[var(--app-radius-lg)] bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent)]">
            <MapPin className="h-5 w-5" aria-hidden="true" />
          </span>
          <DialogTitle>Allow background location</DialogTitle>
          <p data-location-type-role="body" className="text-sm leading-5 text-foreground">
            Hussh One collects location data to enable user-initiated live Circle
            location sharing and emergency safety alerts with people you approve,
            even when the app is closed or not in use.
          </p>
        </DialogHeader>

        <div className="space-y-2 rounded-[var(--app-radius-lg)] bg-[color:var(--app-neutral-fill)] px-4 py-3 text-xs leading-5 text-muted-foreground">
          <p data-location-type-role="helper">
            <span className="font-medium text-foreground">Off by default:</span>{" "}
            Background updates run only while you turn on an active live Circle
            share or safety alert.
          </p>
          <p data-location-type-role="helper">
            <span className="font-medium text-foreground">
              Visible and stoppable:
            </span>{" "}
            An ongoing notification stays visible with a one-tap{" "}
            <span className="font-medium text-foreground">Stop sharing</span>{" "}
            control whenever background sharing is active.
          </p>
        </div>

        <DialogFooter className="flex-col-reverse sm:flex-col-reverse">
          <Button
            type="button"
            variant="outline"
            disabled={pending}
            data-testid="background-location-disclosure-cancel"
            onClick={handleCancel}
          >
            Not now
          </Button>
          <Button
            type="button"
            disabled={pending}
            isLoading={pending}
            data-testid="background-location-disclosure-continue"
            onClick={() => void onContinue()}
          >
            Continue to Settings
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
