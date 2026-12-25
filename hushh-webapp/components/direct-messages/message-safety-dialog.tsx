"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { Ban, Flag } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { MessageSafetyService } from "@/lib/services/message-safety-service";

type Submission = Parameters<typeof MessageSafetyService.submit>[0];
export type SafetyAction = Submission["action"];
const reasons = [
  ["spam", "Spam"], ["harassment", "Harassment"], ["inappropriate", "Inappropriate content"], ["other", "Other"],
] as const;

export function MessageSafetyMenuItems({ onSelect }: { onSelect: (action: SafetyAction) => void }) {
  return <>
    <DropdownMenuItem className="min-h-11" onSelect={() => onSelect("report")}>
      <Flag aria-hidden="true" />Report message
    </DropdownMenuItem>
    <DropdownMenuItem className="min-h-11" variant="destructive" onSelect={() => onSelect("block")}>
      <Ban aria-hidden="true" />Block user
    </DropdownMenuItem>
  </>;
}

export function MessageSafetyDialog({ kind, threadId, messageId, action, ownerId, getToken, onClose, onBlocked, onCloseAutoFocus }:
  Pick<Submission, "kind" | "threadId" | "messageId" | "action"> & {
    ownerId: string;
    getToken: () => Promise<string>;
    onClose: () => void;
    onBlocked?: () => void;
    onCloseAutoFocus?: (event: Event) => void;
  }) {
  const [owner] = useState(snapshotValidatedAuthSessionOwner);
  const [reason, setReason] = useState<NonNullable<Submission["reason"]>>("spam");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  const active = useRef(false);
  const report = action === "report";
  useLayoutEffect(() => {
    active.current = true;
    const unsubscribe = subscribeAuthSessionGeneration(() => {
      active.current = false;
      onClose();
    });
    return () => { active.current = false; unsubscribe(); };
  }, [onClose]);

  const submit = async () => {
    if (pending.current) return;
    const current = () => active.current && owner?.userId === ownerId && isValidatedAuthSessionOwnerCurrent(owner);
    if (!current()) { onClose(); return; }
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      const token = await getToken();
      if (!current()) return;
      await MessageSafetyService.submit({ kind, threadId, messageId, token, action, ...(report ? { reason } : {}) });
    } catch {
      if (current()) {
        pending.current = false;
        setBusy(false);
        setError(report ? "Report delivery is unconfirmed. Please wait before retrying." : "Couldn’t block this person. Try again.");
      }
      return;
    }
    if (!current()) return;
    morphyToast.success(report ? "Report submitted." : "User blocked.");
    if (!report) onBlocked?.();
    onClose();
  };
  return <Dialog modal open onOpenChange={open => { if (!open && !pending.current) onClose(); }}>
    <DialogContent className="sm:max-w-sm" data-one-type-scale="16-14-12" data-messages-type-scale onCloseAutoFocus={onCloseAutoFocus}>
      <DialogHeader>
        <DialogTitle>{report ? "Report message" : "Block this person?"}</DialogTitle>
        <DialogDescription>{report
          ? "Hussh support receives your reason and the IDs for you, the sender, this chat and this message. Message content stays private."
          : "You’ll stop receiving each other’s new direct messages and messages in shared Circles. Message history and location sharing stay unchanged."}</DialogDescription>
      </DialogHeader>
      {report ? <fieldset disabled={busy}>
        <legend className="sr-only">Reason for reporting</legend>
        {reasons.map(([value, label]) => <label key={value} className="flex min-h-11 items-center gap-3 text-sm">
          <input type="radio" name="message-report-reason" checked={reason === value} onChange={() => setReason(value)} />
          {label}
        </label>)}
      </fieldset> : null}
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
        <Button variant={report ? "default" : "destructive"} disabled={busy} onClick={() => void submit()}>
          {report ? "Submit report" : "Block"}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
