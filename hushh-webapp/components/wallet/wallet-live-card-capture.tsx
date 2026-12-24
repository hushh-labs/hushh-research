"use client";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import presentationStyles from "./wallet-connect-presentation.module.css";
import { TYPOGRAPHY_CLASSNAMES } from "@/components/app-ui/typography";
import { cardCameraCaptureBox } from "@/lib/wallet/card-scan-image";

export const CAMERA_FIRST_FRAME_TIMEOUT_MS = 5_000;

/** Rear-camera capture in the current page, with no new browser tab or upload. */
export function WalletLiveCardCapture({ onPhoto, onCancel, onChoosePhoto }: { onPhoto: (photo: Blob) => void; onCancel: () => void; onChoosePhoto?: () => void }) {
  const video = useRef<HTMLVideoElement>(null), stream = useRef<MediaStream | null>(null), active = useRef(true);
  const firstFrameTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancel = useRef(onCancel);
  useLayoutEffect(() => { cancel.current = onCancel; }, [onCancel]);
  const [ready, setReady] = useState(false), [failed, setFailed] = useState(false), [busy, setBusy] = useState(false);
  const clearFirstFrameTimer = useCallback(() => {
    if (firstFrameTimer.current !== null) clearTimeout(firstFrameTimer.current);
    firstFrameTimer.current = null;
  }, []);
  const stopCapture = useCallback(() => {
    active.current = false;
    clearFirstFrameTimer();
    stream.current?.getTracks().forEach(track => track.stop());
    stream.current = null;
    if (video.current) video.current.srcObject = null;
  }, [clearFirstFrameTimer]);
  const markFrameReady = () => {
    const element = video.current;
    if (!active.current || !element?.videoWidth || !element.videoHeight || element.readyState < 2) return;
    clearFirstFrameTimer();
    setReady(true);
  };
  useEffect(() => {
    active.current = true;
    let disposed = false;
    const stop = () => { disposed = true; stopCapture(); };
    if (!navigator.mediaDevices?.getUserMedia) setFailed(true);
    else void navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false }).then(value => {
      if (disposed || !active.current) { value.getTracks().forEach(track => track.stop()); return; }
      stream.current = value;
      firstFrameTimer.current = setTimeout(() => {
        stop();
        setFailed(true);
      }, CAMERA_FIRST_FRAME_TIMEOUT_MS);
      if (video.current) video.current.srcObject = value;
    }).catch(() => { if (!disposed) setFailed(true); });
    const hidden = () => { if (document.visibilityState === "hidden") { stop(); cancel.current(); } };
    document.addEventListener("visibilitychange", hidden);
    return () => { stop(); document.removeEventListener("visibilitychange", hidden); };
  }, [stopCapture]);
  return <section aria-label="Photograph your card" className="space-y-3">
    {!failed ? <div className="relative aspect-[1.586] overflow-hidden rounded-2xl bg-black">
      <video ref={video} autoPlay playsInline muted className="h-full w-full object-cover" onLoadedData={markFrameReady} onCanPlay={markFrameReady} onError={() => { stopCapture(); setFailed(true); }} />
      <span aria-hidden="true" className="pointer-events-none absolute inset-[8%] rounded-2xl border-2 border-white/90" />
    </div> : null}
    <p role="status" className={TYPOGRAPHY_CLASSNAMES.helperText}>{failed ? "Camera unavailable. Choose a photo or enter your card details." : "Place your card inside the frame."}</p>
    <div className="flex flex-wrap justify-center gap-2"><Button type="button" variant="outline" size="compact" className={presentationStyles.quietAction} disabled={!ready || failed || busy} onClick={() => {
      const element = video.current; if (!element?.videoWidth || !element.videoHeight || element.readyState < 2 || busy) return;
      const rect = element.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const box = cardCameraCaptureBox(element.videoWidth, element.videoHeight, rect.width, rect.height);
      setBusy(true); const canvas = document.createElement("canvas"), scale = Math.min(1, 2400 / Math.max(box.width, box.height));
      try {
        canvas.width = Math.round(box.width * scale); canvas.height = Math.round(box.height * scale);
        const context = canvas.getContext("2d");
        if (!context) throw new Error("Capture unavailable");
        context.drawImage(element, box.x, box.y, box.width, box.height, 0, 0, canvas.width, canvas.height);
        canvas.toBlob(blob => { canvas.width = canvas.height = 0; if (!active.current) return; if (blob) { stopCapture(); onPhoto(blob); } else { stopCapture(); setFailed(true); setBusy(false); } }, "image/jpeg", .9);
      } catch {
        canvas.width = canvas.height = 0; stopCapture(); setFailed(true); setBusy(false);
      }
    }}>Take photo</Button>{onChoosePhoto ? <Button type="button" variant="ghost" size="compact" className={presentationStyles.quietAction} disabled={busy} onClick={() => { stopCapture(); onChoosePhoto(); }}>Choose from photos</Button> : null}<Button type="button" variant="ghost" size="compact" className={presentationStyles.quietAction} onClick={() => { stopCapture(); onCancel(); }}>Cancel</Button></div>
  </section>;
}
