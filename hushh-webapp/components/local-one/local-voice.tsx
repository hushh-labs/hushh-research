// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { AudioLines } from "@/components/icons";
import type { LocalVoicePhase, useLocalVoice } from "@/components/local-one/use-local-voice";
import { VoiceStatePill } from "@/components/one-voice/voice-state-pill";
import type { LocalVoiceBridge } from "@/lib/desktop/voice";
import type { VoicePhase } from "@/lib/one-voice/session-types";

const SHOWN: Record<LocalVoicePhase, VoicePhase> = {
  idle: "idle",
  connecting: "connecting",
  listening: "listening",
  understanding: "understanding",
  answering: "executing",
};

export function LocalVoiceButton({
  bridge,
  onStart,
  onSetUp,
}: {
  bridge: LocalVoiceBridge;
  onStart: () => Promise<void>;
  onSetUp: () => void;
}) {
  return (
    <ShellActionSurface
      type="button"
      className="size-11"
      aria-label="Talk to One"
      onClick={() =>
        void bridge.getStatus().then(({ state }) => (state === "ready" ? onStart() : onSetUp()))
      }
    >
      <AudioLines aria-hidden className="size-5" />
    </ShellActionSurface>
  );
}

/** The web app's own strip for a running voice conversation. */
export function LocalVoiceBar({ voice }: { voice: ReturnType<typeof useLocalVoice> }) {
  const { phase, speaking, muted, level, mute, stop } = voice;
  return (
    <div
      role="group"
      aria-label="Voice"
      className="mb-2 flex items-center rounded-full border border-border/60 bg-background"
    >
      <VoiceStatePill
        phase={speaking ? "complete" : SHOWN[phase]}
        speaking={speaking}
        halfDuplex
        muted={muted}
        degraded={false}
        level={level}
        onMute={mute}
        onStop={stop}
        onInterrupt={stop}
        onResume={() => {}}
      />
    </div>
  );
}
