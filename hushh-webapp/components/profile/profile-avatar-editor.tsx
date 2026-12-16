"use client";

import { useEffect, useRef, useState } from "react";
import Image from "next/image";
import {
  CameraIcon as CameraIcon,
  ImageSquareIcon as ImagePlus,
  SpinnerGapIcon as Loader2,
  TrashIcon as Trash2,
  UserIcon as UserIcon,
} from "@/components/icons";

import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { IdentityVerifiedBadge } from "@/components/profile/identity-verified-badge";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { useAuth } from "@/hooks/use-auth";
import { useEffectiveAvatarUrl } from "@/hooks/use-effective-avatar-url";
import { useIdentityVerificationStatus } from "@/hooks/use-identity-verification-status";
import { useSandboxIdentityVerification } from "@/hooks/use-sandbox-identity-verification";
import { identityVerificationDisplay } from "@/lib/profile/identity-verification-display";
import { pickAvatar } from "@/lib/profile/avatar-capture";
import { AccountIdentityService } from "@/lib/services/account-identity-service";
import { isNative } from "@/lib/capacitor/platform";
import { morphyToast as toast } from "@/lib/morphy-ux/morphy";
import { recordLiveActivity, snapshotLiveActivityOwner } from "@/lib/pkm/live-activity/live-activity-journal";
import { cn } from "@/lib/utils";

function initialsOf(name?: string | null): string | null {
  const trimmed = (name || "").trim();
  if (!trimmed) return null;
  return trimmed
    .split(/\s+/)
    .map((part) => part[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
}

/**
 * The current user's profile avatar with an in-place "change photo" flow.
 * Renders the effective (custom-or-Firebase) photo, and on tap opens an action
 * sheet to upload a new one (native camera/library or web file picker) or
 * revert to the default. Write-through updates every avatar surface at once.
 */
export function ProfileAvatarEditor({ openOnMount = false, optionsOnMount = false, onPresentationClose }: {
  openOnMount?: boolean; optionsOnMount?: boolean; onPresentationClose?: () => void;
} = {}) {
  const { user } = useAuth();
  const { owner, status } = useIdentityVerificationStatus();
  const demoResult = useSandboxIdentityVerification(owner);
  const verification = identityVerificationDisplay(status);
  const { verified } = verification;
  const simulated = !verified && demoResult?.result === "verified";
  const verificationSummary = verified ? verification.summary
    : verification.unavailable ? `${verification.summary} · ${verification.nextStep}`
    : `${verification.label} · ${verification.nextStep}`;
  const photo = useEffectiveAvatarUrl(768);
  const [sheetOpen, setSheetOpen] = useState(openOnMount && (optionsOnMount || !photo));
  const [photoOpen, setPhotoOpen] = useState(openOnMount && !optionsOnMount && !!photo);
  const wasPresented = useRef(openOnMount);
  useEffect(() => {
    if (sheetOpen || photoOpen) { wasPresented.current = true; return; }
    if (wasPresented.current) { wasPresented.current = false; onPresentationClose?.(); }
  }, [sheetOpen, photoOpen, onPresentationClose]);
  const [busy, setBusy] = useState(false);
  const [previewPhoto, setPreviewPhoto] = useState<string | null>(null);

  const displayName = user?.displayName || null;
  const fallback = initialsOf(displayName);
  const shownPhoto = previewPhoto ?? photo;

  const handleChange = async () => {
    setSheetOpen(false);
    if (!user || busy) return;
    const picked = await pickAvatar().catch(
      () => ({ kind: "failed", reason: "plugin" }) as const,
    );
    if (picked.kind === "cancelled") return; // the person changed their mind
    if (picked.kind === "failed") {
      // Name only what is known: the picker did not produce a photo. Do not
      // diagnose a permission problem the platform did not report.
      toast.error(
        picked.reason === "plugin"
          ? "Couldn't open your photos. Try again."
          : "That photo couldn't be read. Try another one.",
      );
      return;
    }
    const dataUrl = picked.dataUrl;

    setPreviewPhoto(dataUrl);
    setBusy(true);
    // "Updated" only on persisted identity evidence. The service resolves
    // null when there was no session or the server returned no identity;
    // a resolved promise is not a stored photo.
    const activityOwner = snapshotLiveActivityOwner();
    const upload = AccountIdentityService.uploadAvatar(user, dataUrl).then(
      (identity) => {
        if (!identity) throw new Error("Photo wasn't saved. Try again.");
        return identity;
      },
    );
    toast.promiseText(upload, {
      loading: "Updating photo...",
      success: "Profile photo updated.",
      error: (error) =>
        error instanceof Error ? error.message : "Could not update photo.",
    });
    try {
      await upload;
      recordLiveActivity({ kind: "profile_updated" }, activityOwner);
    } catch {
      setPreviewPhoto(null);
    } finally {
      setBusy(false);
      setPreviewPhoto(null);
    }
  };

  const handleRemove = async () => {
    setSheetOpen(false);
    if (!user || busy) return;
    setBusy(true);
    // Removal clears the custom override only; the provider photo may
    // reappear, and that is the returned identity, not an error.
    const activityOwner = snapshotLiveActivityOwner();
    const removal = AccountIdentityService.removeAvatar(user).then(
      (identity) => {
        if (!identity) throw new Error("Photo wasn't removed. Try again.");
        return identity;
      },
    );
    toast.promiseText(removal, {
      loading: "Removing photo...",
      success: "Profile photo removed.",
      error: (error) =>
        error instanceof Error ? error.message : "Could not remove photo.",
    });
    try {
      await removal;
      recordLiveActivity({ kind: "profile_updated" }, activityOwner);
    } catch {
      // The morphing toast owns the user-facing error state.
    } finally {
      setBusy(false);
    }
  };

  const rowClass =
    "flex w-full items-center gap-3 rounded-2xl px-4 py-3 text-left text-[15px] font-medium text-foreground transition-colors hover:bg-muted/60 active:bg-muted disabled:opacity-50";

  return (
    <>
      <div
        data-profile-avatar-frame="true"
        aria-busy={busy}
        className="relative h-14 w-14 shrink-0 rounded-full bg-primary/18 p-1 sm:h-16 sm:w-16"
      >
        <button
          type="button"
          data-profile-avatar-display="true"
          onClick={() => shownPhoto ? setPhotoOpen(true) : setSheetOpen(true)}
          disabled={busy}
          aria-label={shownPhoto ? "View profile photo" : "Profile photo options"}
          className="group flex h-full w-full items-center justify-center rounded-full outline-none transition duration-150 ease-out focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-default"
        >
          {shownPhoto ? (
            <Avatar className="h-full w-full">
              {previewPhoto ? (
                // A just-picked data URL should appear immediately; the shared
                // AvatarImage waits for image-load state before replacing the fallback.
                <Image
                  src={previewPhoto}
                  alt={displayName || "Profile"}
                  data-slot="avatar-image"
                  fill
                  sizes="96px"
                  unoptimized
                  className="object-cover"
                />
              ) : (
                <AvatarImage src={shownPhoto} alt={displayName || "Profile"} />
              )}
              <AvatarFallback className="bg-muted p-2 text-base font-semibold text-muted-foreground sm:text-lg">
                {fallback ?? <UserIcon className="h-8 w-8 sm:h-9 sm:w-9" />}
              </AvatarFallback>
            </Avatar>
          ) : (
            <div className="flex h-full w-full items-center justify-center rounded-full bg-muted p-2 text-base font-semibold text-muted-foreground sm:text-lg">
              {fallback ?? <UserIcon className="h-8 w-8 sm:h-9 sm:w-9" />}
            </div>
          )}
        </button>
        {verified || simulated ? <IdentityVerifiedBadge className="absolute bottom-0 left-0" simulated={simulated} /> : null}
        <button
          type="button"
          data-profile-avatar-camera="true"
          onClick={handleChange}
          disabled={busy}
          aria-label="Change profile photo"
          className={cn(
            "absolute right-0 bottom-0 z-10 inline-flex h-6 w-6 items-center justify-center rounded-full bg-primary text-primary-foreground ring-2 ring-background transition duration-150 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-default",
          )}
        >
          {busy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <CameraIcon className="h-3.5 w-3.5" aria-hidden="true" />
          )}
        </button>
      </div>

      {owner && status && !openOnMount ? (
        <p className="order-last max-w-[38%] text-xs text-muted-foreground [overflow-wrap:anywhere]">
          {verificationSummary}
        </p>
      ) : null}

      <Dialog modal open={photoOpen && Boolean(shownPhoto)} onOpenChange={setPhotoOpen}>
        <DialogContent className="w-[min(90vw,32rem)] gap-3 p-4 pt-12" srDescription="Full profile photo">
          <DialogTitle className="sr-only">Profile photo</DialogTitle>
          {shownPhoto ? (
            <Image src={shownPhoto} alt={displayName || "Profile"} width={800} height={800}
              sizes="(max-width: 640px) 90vw, 480px" unoptimized
              className="max-h-[60dvh] w-full rounded-xl object-contain" />
          ) : null}
          <Button variant="ghost" onClick={() => { setPhotoOpen(false); setSheetOpen(true); }}>
            Photo options
          </Button>
        </DialogContent>
      </Dialog>

      <Sheet open={sheetOpen} onOpenChange={setSheetOpen} modal>
        <SheetContent side="bottom" showCloseButton={false}>
          <SheetHeader>
            <SheetTitle>Profile photo</SheetTitle>
          </SheetHeader>
          <div className="flex flex-col gap-1 px-2 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
            {shownPhoto ? <button type="button" className={rowClass}
              onClick={() => { setSheetOpen(false); setPhotoOpen(true); }}>
              <UserIcon className="h-5 w-5 text-primary" />View photo
            </button> : null}
            <button type="button" onClick={handleChange} className={rowClass}>
              <ImagePlus className="h-5 w-5 text-primary" />
              {isNative() ? "Take photo or choose from library" : "Upload a photo"}
            </button>
            {shownPhoto ? (
              <button
                type="button"
                onClick={handleRemove}
                className={cn(rowClass, "text-destructive")}
              >
                <Trash2 className="h-5 w-5" />
                Remove photo
              </button>
            ) : null}
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}
