"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";
import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import { bytesOf, type MailFile } from "@/lib/mail/mail-forward";
import { MailFollowupsService } from "@/lib/services/mail-followups-service";
import { downloadFileBlob } from "@/lib/utils/native-download";

/** Reads and saves the files of an email, one at a time, for as long as the view is open. */
export function useMailFile(box: FollowupMailbox, mail: Pick<typeof MailFollowupsService, "document"> = MailFollowupsService) {
  const [busy, setBusy] = useState(false);
  const life = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    life.current = controller;
    return () => controller.abort();
  }, []);

  const read = useCallback(async (file: MailFile, source: string): Promise<Uint8Array<ArrayBuffer> | null> => {
    const signal = life.current?.signal;
    if (!signal || signal.aborted || busy) return null;
    setBusy(true);
    try {
      return bytesOf((await mail.document(box, source, file.name, signal, file.index)).content);
    } catch {
      if (!signal.aborted) toast.error("Couldn’t open this file. Try again.");
      return null;
    } finally {
      setBusy(false);
    }
  }, [box, busy, mail]);

  const download = useCallback(async (file: MailFile, source: string) => {
    const signal = life.current?.signal;
    const found = await read(file, source);
    if (found) await downloadFileBlob(new Blob([found], { type: "application/octet-stream" }), file.name, () => !signal?.aborted);
  }, [read]);

  return { busy, read, download };
}
