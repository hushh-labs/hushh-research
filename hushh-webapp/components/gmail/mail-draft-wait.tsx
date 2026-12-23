"use client";

import type { DraftProgress } from "@/lib/services/mail-followups-service";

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
