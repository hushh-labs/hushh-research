/**
 * Gapless playback of the relay's 24 kHz PCM16 output.
 *
 * Ported from the retired Gemini client:
 * - chunks are scheduled on the AudioContext clock, each butting against the
 *   previous one, so contiguous speech has no ramps (ramping every chunk puts
 *   a tremolo on ordinary speech);
 * - when the queue ran dry (the playhead fell behind the clock) the next
 *   chunk starts a small lead ahead of `currentTime` and fades in over a few
 *   milliseconds. Starting exactly at `currentTime` lands inside the render
 *   quantum already being computed and clicks;
 * - `fenceTurn(turnId)` is the barge-in fence: everything from that turn and
 *   earlier is stopped and late chunks for those turns are dropped. Turn ids
 *   are not orderable strings, so order is the order in which the scheduler
 *   first saw each id.
 */

import {
  OUTPUT_SAMPLE_RATE,
  pcm16ToFloat,
  rms,
} from "@/lib/one-voice/audio/pcm";

export type PlaybackAudioContext = Pick<
  AudioContext,
  | "currentTime"
  | "sampleRate"
  | "state"
  | "destination"
  | "createBuffer"
  | "createBufferSource"
  | "createGain"
  | "resume"
  | "suspend"
  | "close"
>;

type PlaybackAudioContextCtor = new (
  options?: AudioContextOptions,
) => PlaybackAudioContext;

export type LivePlaybackSchedulerOptions = {
  sampleRate?: number;
  leadMs?: number;
  fadeMs?: number;
  /** Interval for output level reports while speaking. */
  levelIntervalMs?: number;
  AudioContextImpl?: PlaybackAudioContextCtor;
  /** A context created by the caller's gesture; owned by the caller. */
  context?: PlaybackAudioContext;
};

type ActiveChunk = {
  node: AudioBufferSourceNode;
  gain: GainNode;
  turnId: string;
  itemId?: string;
  turnOrder: number;
  startAt: number;
  /** First nonzero PCM sample on the AudioContext clock; null for silence. */
  audibleStartAt: number | null;
  endAt: number;
  level: number;
};

/** Just long enough to land the waveform on zero without a click. */
const STOP_FADE_SECONDS = 0.004;

function resolveAudioContextCtor(): PlaybackAudioContextCtor | null {
  if (typeof window === "undefined") return null;
  const candidate =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: PlaybackAudioContextCtor })
      .webkitAudioContext;
  return (candidate as PlaybackAudioContextCtor | undefined) ?? null;
}

export class LivePlaybackScheduler {
  private readonly sampleRate: number;
  private readonly leadSeconds: number;
  private readonly fadeSeconds: number;
  private readonly levelIntervalMs: number;
  private readonly AudioContextImpl: PlaybackAudioContextCtor | null;

  private context: PlaybackAudioContext | null;
  private ownsContext: boolean;
  private playheadTime = 0;
  private active = new Set<ActiveChunk>();
  private turnOrder = new Map<string, number>();
  private nextTurnOrder = 1;
  private fencedOrder = 0;
  private underruns = 0;
  private speakingValue = false;
  private closed = false;
  private suspendedSinceMs: number | null = null;
  private levelTimer: ReturnType<typeof setInterval> | null = null;
  private lastLevel = 0;
  private speakingListeners = new Set<(speaking: boolean) => void>();
  private levelListeners = new Set<(level: number) => void>();
  private playbackStartedListeners = new Set<(turnId: string) => void>();
  private playbackStartedTurns = new Set<string>();
  private playbackProgressListeners = new Set<(turnId: string, itemId: string, playedMs: number) => void>();
  private playbackItems = new Map<string, { turnId: string; completed: number; reported: number }>();

  constructor(options: LivePlaybackSchedulerOptions = {}) {
    this.sampleRate = options.sampleRate ?? OUTPUT_SAMPLE_RATE;
    this.leadSeconds = (options.leadMs ?? 80) / 1000;
    this.fadeSeconds = (options.fadeMs ?? 6) / 1000;
    this.levelIntervalMs = options.levelIntervalMs ?? 50;
    this.AudioContextImpl =
      options.AudioContextImpl ?? resolveAudioContextCtor();
    this.context = options.context ?? null;
    this.ownsContext = !options.context;
    if (this.context) this.playheadTime = this.context.currentTime;
  }

  // -- observation -----------------------------------------------------------

  get speaking(): boolean {
    return this.speakingValue;
  }

  get activeChunks(): number {
    return this.active.size;
  }

  get underrunCount(): number {
    return this.underruns;
  }

  onSpeakingChanged(callback: (speaking: boolean) => void): () => void {
    this.speakingListeners.add(callback);
    return () => {
      this.speakingListeners.delete(callback);
    };
  }

  onOutputLevel(callback: (level: number) => void): () => void {
    this.levelListeners.add(callback);
    return () => {
      this.levelListeners.delete(callback);
    };
  }

  /**
   * First nonzero output tick after the running AudioContext reaches a turn's
   * scheduled start. This estimates audible onset; device output latency is
   * not exposed by WebAudio and is not included in the measurement.
   */
  onPlaybackStarted(callback: (turnId: string) => void): () => void {
    this.playbackStartedListeners.add(callback);
    return () => this.playbackStartedListeners.delete(callback);
  }

  onPlaybackProgress(callback: (turnId: string, itemId: string, playedMs: number) => void): () => void {
    this.playbackProgressListeners.add(callback);
    return () => this.playbackProgressListeners.delete(callback);
  }

  /** The order index of a turn (assigned on first sight). */
  orderOf(turnId: string): number {
    const known = this.turnOrder.get(turnId);
    if (known !== undefined) return known;
    const order = this.nextTurnOrder;
    this.nextTurnOrder += 1;
    this.turnOrder.set(turnId, order);
    return order;
  }

  // -- scheduling ------------------------------------------------------------

  /** Queue one PCM16 chunk. Returns false when it was dropped (fenced/closed). */
  enqueue(pcm16: Uint8Array, turnId: string, itemId?: string): boolean {
    if (this.closed) return false;
    const order = this.orderOf(turnId);
    if (order <= this.fencedOrder) return false;
    const samples = pcm16ToFloat(pcm16);
    if (samples.length === 0) return false;
    const context = this.ensureContext();
    if (!context) return false;
    if (context.state === "suspended") {
      if (this.suspendedSinceMs === null) this.suspendedSinceMs = Date.now();
      void context.resume().catch(() => undefined);
    } else if (context.state === "running") {
      this.suspendedSinceMs = null;
    }
    if (itemId) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(itemId)) return false;
      const known = this.playbackItems.get(itemId);
      if (known && known.turnId !== turnId) return false;
      if (!known) {
        if (this.playbackItems.size >= 128) {
          const activeIds = new Set([...this.active].map((item) => item.itemId));
          const expired = [...this.playbackItems.keys()].find((id) => !activeIds.has(id));
          if (!expired) return false;
          this.playbackItems.delete(expired);
        }
        this.playbackItems.set(itemId, { turnId, completed: 0, reported: -1 });
      }
    }

    const buffer = context.createBuffer(1, samples.length, this.sampleRate);
    buffer.getChannelData(0).set(samples);

    const node = context.createBufferSource();
    node.buffer = buffer;
    const gain = context.createGain();
    node.connect(gain);
    gain.connect(context.destination);

    // Equal counts as dry: nothing is scheduled ahead of the clock, so starting
    // "now" would land inside the render quantum already being computed.
    const underran = this.playheadTime <= context.currentTime;
    if (underran) {
      this.playheadTime = context.currentTime + this.leadSeconds;
      this.underruns += 1;
    }
    const startAt = this.playheadTime;
    if (underran) {
      gain.gain.setValueAtTime(0, startAt);
      gain.gain.linearRampToValueAtTime(1, startAt + this.fadeSeconds);
    }
    const duration = samples.length / this.sampleRate;
    const firstSignalSample = samples.findIndex((sample) => sample !== 0);
    node.start(startAt);
    this.playheadTime = startAt + duration;

    const chunk: ActiveChunk = {
      node,
      gain,
      turnId,
      itemId,
      turnOrder: order,
      startAt,
      audibleStartAt: firstSignalSample < 0
        ? null
        : startAt + firstSignalSample / this.sampleRate,
      endAt: startAt + duration,
      level: Math.min(1, rms(samples) * 2.5),
    };
    this.active.add(chunk);
    node.onended = () => {
      this.retireChunk(chunk);
      this.reportPlayback(true);
      this.refreshSpeaking();
    };
    this.refreshSpeaking();
    return true;
  }

  /**
   * Barge-in fence: stop every chunk from `turnId` and earlier and drop late
   * chunks for those turns. A newer turn keeps playing.
   */
  fenceTurn(turnId: string): void {
    const order = this.orderOf(turnId);
    if (order > this.fencedOrder) this.fencedOrder = order;
    this.stopChunks((chunk) => chunk.turnOrder <= this.fencedOrder);
  }

  /** Stop everything now (leaves the fence untouched). */
  flush(): void {
    this.stopChunks(() => true);
    if (this.context) this.playheadTime = this.context.currentTime;
  }

  async suspend(): Promise<void> {
    if (!this.context || this.context.state !== "running") return;
    await this.context.suspend().catch(() => undefined);
  }

  async resume(): Promise<void> {
    const context = this.context;
    if (!context || context.state === "running") return;
    await context.resume().catch(() => undefined);
    if ((this.context as PlaybackAudioContext | null)?.state === "running") {
      this.suspendedSinceMs = null;
      this.refreshSpeaking();
    }
  }

  /**
   * Synchronously wake and prime the audio context inside an iOS WebKit
   * user activation gesture (`touchend`/`click`) so playback never stays
   * suspended when the first speech chunk arrives.
   */
  prime(): void {
    if (this.closed) return;
    const context = this.ensureContext();
    if (!context) return;
    if (context.state === "suspended") {
      void context.resume().catch(() => undefined);
    }
    try {
      const silent = context.createBuffer(1, 1, this.sampleRate);
      const source = context.createBufferSource();
      source.buffer = silent;
      source.connect(context.destination);
      source.start(0);
    } catch {
      // Best-effort iOS WebKit unlock.
    }
  }

  /** Release the context (if owned) and every listener. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.flush();
    this.stopLevelTimer();
    if (this.context && this.ownsContext) {
      void this.context.close().catch(() => undefined);
    }
    this.context = null;
    this.speakingListeners.clear();
    this.levelListeners.clear();
    this.playbackStartedListeners.clear();
    this.playbackStartedTurns.clear();
    this.playbackProgressListeners.clear();
    this.playbackItems.clear();
  }

  // -- internals -------------------------------------------------------------

  private ensureContext(): PlaybackAudioContext | null {
    if (this.context) return this.context;
    if (!this.AudioContextImpl) return null;
    this.context = new this.AudioContextImpl({ sampleRate: this.sampleRate });
    this.ownsContext = true;
    this.playheadTime = this.context.currentTime;
    return this.context;
  }

  private stopChunks(predicate: (chunk: ActiveChunk) => boolean): void {
    const context = this.context;
    for (const chunk of Array.from(this.active)) {
      if (!predicate(chunk)) continue;
      this.retireChunk(chunk);
      try {
        if (context) {
          const now = context.currentTime;
          const gain = chunk.gain.gain;
          if (chunk.startAt > now) {
            // Not heard yet, so there is nothing to fade: it must never start.
            gain.cancelScheduledValues(now);
            gain.setValueAtTime(0, now);
            chunk.node.stop(now);
          } else {
            const held = gain.value;
            // WebKit has shipped without cancelAndHoldAtTime.
            if (typeof gain.cancelAndHoldAtTime === "function")
              gain.cancelAndHoldAtTime(now);
            else gain.cancelScheduledValues(now);
            gain.setValueAtTime(held, now);
            gain.linearRampToValueAtTime(0, now + STOP_FADE_SECONDS);
            chunk.node.stop(now + STOP_FADE_SECONDS);
          }
        } else {
          chunk.node.stop();
        }
      } catch {
        // already stopped
      }
      chunk.node.onended = null;
    }
    this.reportPlayback(true);
    if (context && this.active.size === 0)
      this.playheadTime = context.currentTime;
    this.refreshSpeaking();
  }

  private refreshSpeaking(): void {
    const context = this.context;
    const hasQueued = this.active.size > 0;
    const running = !context || context.state === "running";
    if (hasQueued) this.startLevelTimer();
    else this.stopLevelTimer();
    // Never hold the speaking flag (and iOS HalfDuplexGate) locked forever
    // while the AudioContext is suspended and cannot advance playback time.
    const speaking = hasQueued && running;
    if (speaking === this.speakingValue) return;
    this.speakingValue = speaking;
    for (const listener of this.speakingListeners) listener(speaking);
    if (!speaking) this.emitLevel(0);
  }

  private startLevelTimer(): void {
    if (this.levelTimer !== null) return;
    this.levelTimer = setInterval(() => this.tickLevel(), this.levelIntervalMs);
  }

  private stopLevelTimer(): void {
    if (this.levelTimer !== null) {
      clearInterval(this.levelTimer);
      this.levelTimer = null;
    }
  }

  private tickLevel(): void {
    const context = this.context;
    if (!context || this.active.size === 0) {
      this.suspendedSinceMs = null;
      this.emitLevel(0);
      return;
    }
    if (context.state !== "running") {
      if (this.suspendedSinceMs === null) this.suspendedSinceMs = Date.now();
      void context.resume().catch(() => undefined);
      // If WebAudio stays suspended past 1.8s, retire stuck unplayed chunks so
      // playback state and HalfDuplexGate stay honest rather than deadlocking.
      if (Date.now() - this.suspendedSinceMs > 1800) {
        this.suspendedSinceMs = null;
        this.flush();
      } else {
        this.refreshSpeaking();
        this.emitLevel(0);
      }
      return;
    }
    this.suspendedSinceMs = null;
    if (!this.speakingValue) this.refreshSpeaking();
    const now = context.currentTime;
    this.reportPlayback(false);
    let level = 0;
    for (const chunk of this.active) {
      if (now >= chunk.startAt && now < chunk.endAt) {
        // Whole-chunk RMS can be nonzero even while leading silence is still
        // rendering. Use the first signal sample for onset and meter timing.
        level = chunk.audibleStartAt !== null && now >= chunk.audibleStartAt
          ? chunk.level
          : 0;
        if (level > 0 && !this.playbackStartedTurns.has(chunk.turnId)) {
          this.playbackStartedTurns.add(chunk.turnId);
          if (this.playbackStartedTurns.size > 128) {
            const oldest = this.playbackStartedTurns.values().next().value;
            if (oldest) this.playbackStartedTurns.delete(oldest);
          }
          for (const listener of this.playbackStartedListeners)
            listener(chunk.turnId);
        }
        break;
      }
    }
    this.emitLevel(level);
  }

  private playedSeconds(chunk: ActiveChunk): number {
    if (!this.context) return 0;
    return Math.max(0, Math.min(this.context.currentTime, chunk.endAt) - chunk.startAt);
  }

  private retireChunk(chunk: ActiveChunk): void {
    if (!this.active.delete(chunk) || !chunk.itemId) return;
    const item = this.playbackItems.get(chunk.itemId);
    if (item) item.completed += this.playedSeconds(chunk);
  }

  private reportPlayback(force: boolean): void {
    for (const [itemId, item] of this.playbackItems) {
      let seconds = item.completed;
      for (const chunk of this.active) {
        if (chunk.itemId === itemId) seconds += this.playedSeconds(chunk);
      }
      const playedMs = Math.min(120_000, Math.floor(seconds * 1000));
      if (playedMs <= item.reported || (!force && playedMs - item.reported < 50)) continue;
      item.reported = playedMs;
      for (const listener of this.playbackProgressListeners) listener(item.turnId, itemId, playedMs);
    }
  }

  private emitLevel(level: number): void {
    if (level === this.lastLevel && level === 0) return;
    this.lastLevel = level;
    for (const listener of this.levelListeners) listener(level);
  }
}
