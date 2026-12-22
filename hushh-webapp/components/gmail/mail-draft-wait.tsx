"use client";

import type { DraftProgress } from "@/lib/services/mail-followups-service";
import ui from "./mail-followup-dialog.module.css";

/**
 * What the owner reads while a draft is being prepared, from what the pod really reports: the stage
 * it is in and the words written so far. Nothing here is a guess or a timer; before the first report
 * (or on a pod that does not report) it says only that the draft is being prepared.
 */
export function draftStageLine(progress: DraftProgress | undefined, checking: boolean): string {
  const stage = progress?.stage;
  if (checking && (!stage || stage === "ready")) return "Checking your mailbox…";
  const also = checking ? " Checking your mailbox as well." : "";
  switch (stage) {
    case "reading": return `Reading the conversation…${also}`;
    case "writing": return `${progress?.again ? "Writing it again to fix a detail…" : "Writing your reply…"}${also}`;
    case "reviewing": return `Checking the draft…${also}`;
    case "ready": return "Ready";
    default: return "Preparing your draft…";
  }
}

export function MailDraftWait({ progress, checking = false, label = "Preparing your draft" }: { progress?: DraftProgress; checking?: boolean; label?: string }) {
  return (
    <div className={ui.skeleton} role="group" aria-label={label} aria-busy="true">
      {progress?.text ? (
        // The words as they arrive. Announced once, when the draft is ready, not word by word.
        <p className={ui.streamed} aria-live="off" data-testid="draft-words">{progress.text}</p>
      ) : (
        <><i /><i /><i /></>
      )}
      <p className={ui.progress} role="status" data-stage={progress?.stage ?? "waiting"}>{!progress && !checking ? `${label}…` : draftStageLine(progress, checking)}</p>
    </div>
  );
}
