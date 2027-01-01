// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type { LocalChatMessage } from "@/lib/desktop/agent";
import { ReadAloud, sentencesOf } from "@/lib/desktop/read-aloud";
import { SpeechTurns } from "@/lib/desktop/speech-turns";
import type { LocalVoiceBridge } from "@/lib/desktop/voice";
import { LiveAudioCapture, MicCaptureError } from "@/lib/one-voice/audio/capture";
import type { MicErrorCode } from "@/lib/one-voice/audio/capture";

export type LocalVoicePhase = "idle" | "connecting" | "listening" | "understanding" | "answering";

const MICROPHONE_PROBLEMS: Partial<Record<MicErrorCode, string>> = {
  not_allowed: "One can't use the microphone. Allow it in your computer's privacy settings, then try again.",
  not_found: "No microphone was found. Connect one and try again.",
  not_readable: "The microphone didn't answer. Check that no other app is using it, then try again.",
};

/**
 * A spoken conversation: listen until a pause, turn it into text, send it, read the answer aloud and
 * listen again. The microphone is ignored while One thinks and speaks, so it never hears itself.
 */
export function useLocalVoice({
  voice,
  messages,
  onSend,
}: {
  voice: LocalVoiceBridge | undefined;
  messages: LocalChatMessage[];
  onSend: (text: string) => Promise<boolean>;
}) {
  const [phase, setPhase] = useState<LocalVoicePhase>("idle");
  const [level, setLevel] = useState(0);
  const [muted, setMuted] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [problem, setProblem] = useState("");
  const now = useRef<LocalVoicePhase>("idle");
  const send = useRef(onSend);
  const capture = useRef<LiveAudioCapture | null>(null);
  const turns = useRef(new SpeechTurns());
  /** Goes up with every start and stop, so late work of an earlier one does nothing. */
  const session = useRef(0);
  const reading = useRef({ after: "", said: 0, finished: false });
  const lastReply = messages.findLast(({ role }) => role === "assistant");
  const lastId = useRef("");
  const aloud = useRef<ReadAloud | null>(null);

  const go = useCallback((next: LocalVoicePhase) => {
    now.current = next;
    setPhase(next);
  }, []);

  const listen = useCallback(() => {
    turns.current.clear();
    setSpeaking(false);
    go("listening");
  }, [go]);

  const stop = useCallback(() => {
    session.current += 1;
    capture.current?.stop();
    capture.current = null;
    aloud.current?.stop();
    turns.current.clear();
    setMuted(false);
    setSpeaking(false);
    setLevel(0);
    go("idle");
  }, [go]);

  useEffect(() => {
    send.current = onSend;
    lastId.current = lastReply?.id ?? "";
  });
  useEffect(() => stop, [stop]);

  const start = useCallback(async () => {
    if (!voice || now.current !== "idle") return;
    const mine = (session.current += 1);
    const current = () => session.current === mine;
    const fail = (text: string) => {
      if (!current()) return;
      stop();
      setProblem(text);
    };
    setProblem("");
    go("connecting");
    aloud.current = new ReadAloud(() => {
      if (!current() || now.current !== "answering") return;
      if (reading.current.finished) listen();
      else setSpeaking(false);
    });

    async function understand(sound: Uint8Array) {
      go("understanding");
      try {
        const text = await voice!.transcribe(sound);
        if (!current()) return;
        if (!text) return listen();
        reading.current = { after: lastId.current, said: 0, finished: false };
        go("answering");
        if (!(await send.current(text)) && current()) stop();
      } catch {
        fail("One couldn't understand that. Try again.");
      }
    }

    const microphone = new LiveAudioCapture();
    capture.current = microphone;
    try {
      // The model loads while the person starts to speak.
      const ready = voice.prepare();
      ready.catch(() => fail("Voice didn't start. Try again."));
      await microphone.start({
        onLevel: (next) => setLevel(now.current === "listening" ? next : 0),
        onFrame: (frame) => {
          if (!current() || now.current !== "listening") return;
          const sound = turns.current.add(frame);
          if (sound) void understand(sound);
        },
        onEnded: () => fail("The microphone was disconnected."),
      });
      if (current()) listen();
      else microphone.stop();
    } catch (error) {
      const code = error instanceof MicCaptureError ? error.code : "unknown";
      fail(MICROPHONE_PROBLEMS[code] ?? "Voice didn't start. Try again.");
    }
  }, [go, listen, stop, voice]);

  /** Reads each sentence as soon as it is written. */
  useEffect(() => {
    if (phase !== "answering") return;
    const state = reading.current;
    if (!lastReply || lastReply.id === state.after || state.finished) return;
    const finished = lastReply.status !== "running";
    const sentences = sentencesOf(lastReply.text, finished);
    for (const sentence of sentences.slice(state.said))
      if (aloud.current?.say(sentence)) setSpeaking(true);
    state.said = sentences.length;
    state.finished = finished;
    if (finished && !aloud.current?.speaking) listen();
  }, [lastReply, listen, phase]);

  const mute = useCallback((next: boolean) => {
    capture.current?.setMuted(next);
    turns.current.clear();
    setMuted(next);
  }, []);

  return { phase, level, muted, speaking, problem, start, stop, mute };
}
