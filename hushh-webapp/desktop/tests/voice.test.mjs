// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";

import { load } from "./load.mjs";

const { SpeechTurns } = await load("../../../lib/desktop/speech-turns.ts");
const { sentencesOf } = await load("../../../lib/desktop/read-aloud.ts");
const { asWav } = await load("voice/listener.ts");

const FRAME_MS = 20;
/** 20 ms of a tone at 16 kHz. */
function frame(loudness) {
  const samples = new Int16Array(320).map((_, n) => Math.sin(n / 4) * Math.SQRT2 * loudness * 32_767);
  return new Uint8Array(samples.buffer);
}
/** Plays `[milliseconds, loudness]` pairs and gives back the length of each turn it found. */
function play(turns, ...parts) {
  const found = [];
  for (const [ms, loudness] of parts)
    for (let at = 0; at < ms; at += FRAME_MS) {
      const turn = turns.add(frame(loudness));
      if (turn) found.push(turn.byteLength / 32);
    }
  return found;
}

test("a pause ends a turn, with a little from before the first word", () => {
  const [length, ...more] = play(new SpeechTurns(), [1_000, 0.001], [1_500, 0.1], [2_000, 0.001]);
  assert.equal(more.length, 0);
  assert.ok(length >= 1_500 + 900 && length <= 1_500 + 900 + 340, `${length} ms`);
});

test("a short breath between words doesn't end it", () => {
  assert.equal(play(new SpeechTurns(), [600, 0.1], [500, 0.001], [600, 0.1], [1_000, 0.001]).length, 1);
});

test("a click, silence and a steady fan are not turns", () => {
  assert.deepEqual(play(new SpeechTurns(), [60, 0.3], [3_000, 0.001]), []);
  assert.deepEqual(play(new SpeechTurns(), [30_000, 0.009]), []);
});

test("a very long turn is handed over before it is too long", () => {
  const [length] = play(new SpeechTurns(), ...Array.from({ length: 140 }, () => [[400, 0.1], [100, 0.001]]).flat());
  assert.ok(length <= 60_000 && length > 59_000);
});

test("a reply is read by the sentence, without its marks and links", () => {
  assert.deepEqual(sentencesOf("Hello there. How are", false), ["Hello there."]);
  assert.deepEqual(sentencesOf("Hello there. How are you?", true), ["Hello there.", "How are you?"]);
  assert.deepEqual(sentencesOf("## Plan\n\n- **Buy** [milk](https://a.example/x)\n- Rest\n", false), ["Plan", "Buy milk", "Rest"]);
  assert.deepEqual(sentencesOf("Run this:\n```\nrm x\n```\nDone.", true), ["Run this:", "Done."]);
  assert.deepEqual(sentencesOf("| A | B |\n|---|---|\n| 1 | 2 |", true), ["A, B", "1, 2"]);
});

test("what was read stays the same while the rest is written", () => {
  const whole = "First one. **Second** one!\n\n1. Third\n2. Fourth. Fifth, see [this](https://a.example).";
  const last = sentencesOf(whole, true);
  for (let end = 0; end <= whole.length; end += 1) {
    const now = sentencesOf(whole.slice(0, end), false);
    assert.deepEqual(now, last.slice(0, now.length), whole.slice(0, end));
  }
});

test("a recording gets a header that says what it is", () => {
  const wav = asWav(frame(0.1));
  assert.equal(wav.length, 44 + 640);
  assert.equal(wav.toString("latin1", 0, 4) + wav.toString("latin1", 8, 12), "RIFFWAVE");
  assert.equal(wav.readUInt32LE(24), 16_000);
  assert.equal(wav.readUInt32LE(40), 640);
});
