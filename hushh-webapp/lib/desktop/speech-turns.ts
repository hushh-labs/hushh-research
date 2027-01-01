// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { rmsPcm16 } from "@/lib/one-voice/audio/pcm";

import { VOICE_SAMPLE_RATE, VOICE_SECONDS_MAX } from "./voice";

const BYTES_PER_MS = (VOICE_SAMPLE_RATE * 2) / 1_000;
/** Kept from before the first word, which often starts quietly. */
const LEAD_MS = 300;
const SPEECH_MIN_MS = 200;
const PAUSE_MS = 900;
const QUIETEST_SPEECH = 0.01;
const LOUDER_THAN_ROOM = 3;

const msOf = (frame: Uint8Array) => frame.byteLength / BYTES_PER_MS;

/** Finds where somebody starts and stops speaking. A pause ends the turn, as in a conversation. */
export class SpeechTurns {
  private frames: Uint8Array[] = [];
  private heldMs = 0;
  private spokenMs = 0;
  private quietMs = 0;
  private room = QUIETEST_SPEECH / LOUDER_THAN_ROOM;

  /** Gives the whole turn back once it is over. */
  add(frame: Uint8Array): Uint8Array | null {
    const loudness = rmsPcm16(frame);
    const loud = loudness > Math.max(QUIETEST_SPEECH, this.room * LOUDER_THAN_ROOM);
    // Follows a noisy room slowly, and a room that turns quiet at once.
    this.room = loudness < this.room ? loudness : this.room + (loudness - this.room) * 0.002;
    this.frames.push(frame);
    this.heldMs += msOf(frame);
    if (loud) {
      this.spokenMs += msOf(frame);
      this.quietMs = 0;
    } else {
      this.quietMs += msOf(frame);
    }
    if (this.spokenMs < SPEECH_MIN_MS) {
      // A click or a cough is not a turn.
      if (this.quietMs > LEAD_MS) this.spokenMs = 0;
      while (!this.spokenMs && this.heldMs > LEAD_MS) this.heldMs -= msOf(this.frames.shift()!);
      return null;
    }
    const full = this.heldMs + msOf(frame) > VOICE_SECONDS_MAX * 1_000;
    return this.quietMs >= PAUSE_MS || full ? this.take() : null;
  }

  clear() {
    this.frames = [];
    this.heldMs = this.spokenMs = this.quietMs = 0;
  }

  private take() {
    const turn = new Uint8Array(this.frames.reduce((sum, { byteLength }) => sum + byteLength, 0));
    let at = 0;
    for (const frame of this.frames) {
      turn.set(frame, at);
      at += frame.byteLength;
    }
    this.clear();
    return turn;
  }
}
