// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { ipcRenderer } from "electron";

const RATE = 16_000;
const SECONDS = 3;
/** Each note's frequency and when it starts. */
const NOTES = [
  [659, 0.05],
  [880, 0.35],
] as const;

/**
 * Two soft notes every three seconds. A sound file, because an AudioContext freezes this page,
 * buttons included, while a Mac asks about the microphone.
 */
function ringtone() {
  const size = RATE * SECONDS * 2;
  const wav = new DataView(new ArrayBuffer(44 + size));
  const word = (at: number, text: string) =>
    [...text].forEach((letter, n) => wav.setUint8(at + n, letter.charCodeAt(0)));
  word(0, "RIFF");
  wav.setUint32(4, 36 + size, true);
  word(8, "WAVEfmt ");
  wav.setUint32(16, 16, true);
  wav.setUint16(20, 1, true);
  wav.setUint16(22, 1, true);
  wav.setUint32(24, RATE, true);
  wav.setUint32(28, RATE * 2, true);
  wav.setUint16(32, 2, true);
  wav.setUint16(34, 16, true);
  word(36, "data");
  wav.setUint32(40, size, true);
  for (let n = 0; n < RATE * SECONDS; n++) {
    let value = 0;
    for (const [frequency, start] of NOTES) {
      const t = n / RATE - start;
      if (t < 0 || t > 0.9) continue;
      value += 0.2 * Math.min(1, t / 0.03) * Math.exp(-6 * t) * Math.sin(2 * Math.PI * frequency * t);
    }
    wav.setInt16(44 + n * 2, 32_767 * value, true);
  }
  return new Blob([wav], { type: "audio/wav" });
}

window.addEventListener("DOMContentLoaded", () => {
  const name = new URLSearchParams(location.search).get("name");
  document.getElementById("name")!.textContent = name || "Someone";
  for (const choice of ["answer", "decline"])
    document.getElementById(choice)!.addEventListener("click", () => ipcRenderer.send("ring:choose", choice));
  const sound = new Audio(URL.createObjectURL(ringtone()));
  sound.loop = true;
  void sound.play().catch(() => {});
});
