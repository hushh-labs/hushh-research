// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import { useCallback, useEffect, useState } from "react";
import { Check, Copy, EyeOff, Shield } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import type { RevealedEphemeralCode } from "@/lib/services/email-delivery-service";

export type A2uiProgressiveEditKind = "mail" | "calendar" | "goals" | "location";

export type A2uiProgressiveEditorRequest = {
  kind: A2uiProgressiveEditKind;
  surfaceId: string;
  target?: string;
  title: string;
  accountEmail?: string;
  accountOptions?: string[];
  to?: string;
  subject?: string;
  body?: string;
  startTime?: string;
  durationMinutes?: string;
  cadence?: string;
  milestones?: string;
  placeLabel?: string;
  notes?: string;
};

export type A2uiProgressiveEditorSubmission = {
  kind: A2uiProgressiveEditKind;
  target?: string;
  accountEmail: string;
  to: string;
  subject: string;
  body: string;
  startTime: string;
  durationMinutes: string;
  cadence: string;
  milestones: string;
  placeLabel: string;
  notes: string;
};

export function A2uiProgressiveEditorSheet({
  request,
  onClose,
  onSubmit,
}: {
  request: A2uiProgressiveEditorRequest | null;
  onClose: () => void;
  onSubmit: (submission: A2uiProgressiveEditorSubmission) => void;
}) {
  const [accountEmail, setAccountEmail] = useState("");
  const [to, setTo] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [startTime, setStartTime] = useState("");
  const [durationMinutes, setDurationMinutes] = useState("30");
  const [cadence, setCadence] = useState("");
  const [milestones, setMilestones] = useState("");
  const [placeLabel, setPlaceLabel] = useState("");
  const [notes, setNotes] = useState("");

  useEffect(() => {
    if (!request) return;
    setAccountEmail(request.accountEmail ?? request.accountOptions?.[0] ?? "");
    setTo(request.to ?? "");
    setSubject(request.subject ?? "");
    setBody(request.body ?? "");
    setStartTime(request.startTime ?? "");
    setDurationMinutes(request.durationMinutes ?? "30");
    setCadence(request.cadence ?? "");
    setMilestones(request.milestones ?? "");
    setPlaceLabel(request.placeLabel ?? "");
    setNotes(request.notes ?? "");
  }, [request]);

  const handleConfirm = () => {
    if (!request) return;
    onSubmit({
      kind: request.kind,
      target: request.target,
      accountEmail: accountEmail.trim(),
      to: to.trim(),
      subject: subject.trim(),
      body: body.trim(),
      startTime: startTime.trim(),
      durationMinutes: durationMinutes.trim(),
      cadence: cadence.trim(),
      milestones: milestones.trim(),
      placeLabel: placeLabel.trim(),
      notes: notes.trim(),
    });
    onClose();
  };

  return (
    <Sheet open={Boolean(request)} onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <SheetContent
        side="right"
        className="flex w-full sm:max-w-lg flex-col gap-4 overflow-y-auto"
        data-testid="a2ui-progressive-editor-sheet"
      >
        {request ? (
          <>
            <SheetHeader>
              <SheetTitle>{request.title}</SheetTitle>
              <SheetDescription>
                {request.kind === "mail"
                  ? "Review or refine recipient, account, subject, and body before sending."
                  : request.kind === "calendar"
                    ? "Adjust event details, account, or timing before confirming."
                    : request.kind === "goals"
                      ? "Refine cadence and milestones before activating this plan."
                      : "Review place details and notes before confirming."}
              </SheetDescription>
            </SheetHeader>

            {(request.accountOptions?.length ?? 0) > 0 || accountEmail ? (
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-muted-foreground">Account</label>
                {(request.accountOptions?.length ?? 0) > 1 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {request.accountOptions?.map((option) => (
                      <Button
                        key={option}
                        type="button"
                        size="compact"
                        variant={accountEmail === option ? "default" : "outline"}
                        onClick={() => setAccountEmail(option)}
                      >
                        {option}
                      </Button>
                    ))}
                  </div>
                ) : (
                  <Input
                    value={accountEmail}
                    onChange={(event) => setAccountEmail(event.target.value)}
                    placeholder="Primary connected account"
                  />
                )}
              </div>
            ) : null}

            {request.kind === "mail" ? (
              <div className="space-y-3">
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-muted-foreground">To</label>
                  <Input
                    value={to}
                    onChange={(event) => setTo(event.target.value)}
                    placeholder="recipient@example.com"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-muted-foreground">Subject</label>
                  <Input
                    value={subject}
                    onChange={(event) => setSubject(event.target.value)}
                    placeholder="Subject"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-muted-foreground">Message</label>
                  <Textarea
                    rows={8}
                    value={body}
                    onChange={(event) => setBody(event.target.value)}
                    placeholder="Write your message"
                  />
                </div>
              </div>
            ) : null}

            {request.kind === "calendar" ? (
              <div className="space-y-3">
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-muted-foreground">Event title</label>
                  <Input
                    value={subject}
                    onChange={(event) => setSubject(event.target.value)}
                    placeholder="Event title"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-muted-foreground">Start time</label>
                  <Input
                    value={startTime}
                    onChange={(event) => setStartTime(event.target.value)}
                    placeholder="Tomorrow at 10:00 AM"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-muted-foreground">
                    Duration (minutes)
                  </label>
                  <div className="flex flex-wrap gap-1.5">
                    {["15", "30", "45", "60"].map((mins) => (
                      <Button
                        key={mins}
                        type="button"
                        size="compact"
                        variant={durationMinutes === mins ? "default" : "outline"}
                        onClick={() => setDurationMinutes(mins)}
                      >
                        {mins}m
                      </Button>
                    ))}
                  </div>
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-muted-foreground">Notes</label>
                  <Textarea
                    rows={4}
                    value={notes}
                    onChange={(event) => setNotes(event.target.value)}
                    placeholder="Optional agenda or guests"
                  />
                </div>
              </div>
            ) : null}

            {request.kind === "goals" ? (
              <div className="space-y-3">
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-muted-foreground">Cadence</label>
                  <Input
                    value={cadence}
                    onChange={(event) => setCadence(event.target.value)}
                    placeholder="Weekly check-in"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-muted-foreground">Milestones</label>
                  <Textarea
                    rows={6}
                    value={milestones}
                    onChange={(event) => setMilestones(event.target.value)}
                    placeholder="Key milestones and target outcomes"
                  />
                </div>
              </div>
            ) : null}

            {request.kind === "location" ? (
              <div className="space-y-3">
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-muted-foreground">Place</label>
                  <Input
                    value={placeLabel}
                    onChange={(event) => setPlaceLabel(event.target.value)}
                    placeholder="Saved place or check-in label"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-muted-foreground">Notes</label>
                  <Textarea
                    rows={4}
                    value={notes}
                    onChange={(event) => setNotes(event.target.value)}
                    placeholder="Sharing or arrival notes"
                  />
                </div>
              </div>
            ) : null}

            <SheetFooter className="mt-auto flex flex-row justify-end gap-2 pt-2">
              <Button type="button" variant="outline" size="compact" onClick={onClose}>
                Cancel
              </Button>
              <Button type="button" variant="default" size="compact" onClick={handleConfirm}>
                {request.kind === "mail"
                  ? "Confirm & send"
                  : request.kind === "calendar"
                    ? "Confirm event"
                    : request.kind === "goals"
                      ? "Save & activate"
                      : "Confirm place"}
              </Button>
            </SheetFooter>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

/**
 * Memory-only 60-second ephemeral verification code banner for A2UI `mail.reveal_code:<secretRef>`.
 * Never persists raw codes to session history, localStorage, or sessionStorage.
 */
export function A2uiEphemeralCodeBanner({
  revealed,
  onClear,
}: {
  revealed: RevealedEphemeralCode | null;
  onClear: () => void;
}) {
  const [remaining, setRemaining] = useState(0);
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => {
    if (!revealed) {
      setRemaining(0);
      setCopied(null);
      return;
    }
    setRemaining(revealed.autoClearSeconds || 60);
    const timer = setInterval(() => {
      setRemaining((prev) => {
        if (prev <= 1) {
          onClear();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [revealed, onClear]);

  const copyCode = useCallback(async (code: string) => {
    try {
      await navigator.clipboard?.writeText(code);
      setCopied(code);
    } catch {
      setCopied(null);
    }
  }, []);

  if (!revealed) return null;

  return (
    <div
      data-testid="a2ui-ephemeral-code-banner"
      className="mt-2 rounded-xl border border-border/70 bg-muted/40 px-3.5 py-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
          <Shield className="size-3.5 text-muted-foreground" aria-hidden="true" />
          Verification code · auto-clears in {remaining}s
        </span>
        <Button type="button" variant="ghost" size="compact" onClick={onClear}>
          <EyeOff className="mr-1 size-3.5" aria-hidden="true" />
          Hide
        </Button>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {revealed.codes.map((code) => (
          <div
            key={code}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 py-1 font-mono text-sm font-semibold tracking-wider text-foreground"
          >
            <span>{code}</span>
            <Button
              type="button"
              variant="ghost"
              size="compact"
              aria-label="Copy verification code"
              onClick={() => void copyCode(code)}
            >
              {copied === code ? (
                <Check className="size-3.5" aria-hidden="true" />
              ) : (
                <Copy className="size-3.5" aria-hidden="true" />
              )}
            </Button>
          </div>
        ))}
      </div>
    </div>
  );
}
