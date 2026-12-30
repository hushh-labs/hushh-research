"use client";

import { useEffect } from "react";
import { afterMotion, isMotionActive } from "@hushh/morphy/physics/motion-activity";
import { useAgentVoiceState } from "@/lib/agent/agent-voice-state";
import { snapKaiBottomChromeVisible } from "@/lib/navigation/finance-bottom-chrome-visibility";

const messages = {
  expired: "The Siri request expired. Try again.",
  voice_disabled: "Voice is turned off.",
  muted: "Your microphone is muted.",
  busy: "One is busy. Try again in a moment.",
  failed: "One couldn’t start listening. Try again.",
};

export function SiriVoiceNotice() {
  const reason = useAgentVoiceState((state) => state.siriNotice);
  useEffect(() => {
    if (!reason) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel: (() => void) | undefined;
    const reveal = () => {
      cancel?.();
      clearTimeout(timer);
      if (document.visibilityState !== "visible") return;
      cancel = afterMotion(() => {
        if (!isMotionActive()) snapKaiBottomChromeVisible();
      });
      timer = setTimeout(() => useAgentVoiceState.setState({ siriNotice: null }), 8000);
    };
    reveal();
    document.addEventListener("visibilitychange", reveal);
    return () => {
      document.removeEventListener("visibilitychange", reveal);
      cancel?.();
      clearTimeout(timer);
    };
  }, [reason]);

  if (!reason || reason === "shown") return null;
  return (
    <p role="status" className="mb-1 px-3 text-xs text-muted-foreground">
      {messages[reason]}
    </p>
  );
}
