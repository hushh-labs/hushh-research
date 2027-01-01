// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/** A reply as somebody would say it, one sentence at a time. While it is written, the last one waits. */
export function sentencesOf(markdown: string, finished: boolean): string[] {
  const words = markdown
    .replace(/```[\s\S]*?(```|$)/g, "\n")
    .replace(/!?\[([^\]]*)\]\([^)\s]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/^\s*(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/^[ \t|:-]+$/gm, "")
    .replace(/^[ \t]*\||\|[ \t]*$/gm, "")
    .replace(/[ \t]*\|[ \t]*/g, ", ")
    .replace(/[*_`~]+/g, "");
  const parts = words.split(/(?<=[.!?…])\s+|(?<=[。！？])|\n+/);
  const complete = finished || /[\n。！？]$/.test(words) ? parts : parts.slice(0, -1);
  return complete.map((part) => part.trim()).filter((part) => /[\p{L}\p{N}]/u.test(part));
}

/** Reads aloud with a voice that is on this computer. Voices that need the internet are never used. */
export class ReadAloud {
  /** Kept here, because Chromium drops an utterance nobody holds and then never says it ended. */
  private waiting = new Set<SpeechSynthesisUtterance>();

  constructor(private readonly onQuiet: () => void) {}

  get speaking() {
    return this.waiting.size > 0;
  }

  /** False when this computer has no voice of its own. */
  say(text: string) {
    const voice = localVoice();
    if (!voice) return false;
    const words = new SpeechSynthesisUtterance(text);
    words.voice = voice;
    words.lang = voice.lang;
    const ended = () => {
      if (this.waiting.delete(words) && !this.waiting.size) this.onQuiet();
    };
    words.onend = ended;
    words.onerror = ended;
    this.waiting.add(words);
    speechSynthesis.speak(words);
    return true;
  }

  stop() {
    this.waiting.clear();
    if (typeof speechSynthesis !== "undefined") speechSynthesis.cancel();
  }
}

function localVoice() {
  if (typeof speechSynthesis === "undefined") return null;
  const voices = speechSynthesis.getVoices().filter(({ localService }) => localService);
  const language = navigator.language.slice(0, 2).toLowerCase();
  const spoken = voices.filter(({ lang }) => lang.toLowerCase().startsWith(language));
  return spoken.find((voice) => voice.default) ?? spoken[0] ?? null;
}
