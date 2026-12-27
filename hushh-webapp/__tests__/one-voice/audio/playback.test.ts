import { afterEach, describe, expect, it, vi } from "vitest";

import { floatToPcm16 } from "@/lib/one-voice/audio/pcm";
import {
  LivePlaybackScheduler,
  type PlaybackAudioContext,
} from "@/lib/one-voice/audio/playback";

type GainCall = { method: string; args: number[] };

class FakeGainParam {
  value = 1;
  calls: GainCall[] = [];
  setValueAtTime(value: number, at: number) {
    this.calls.push({ method: "setValueAtTime", args: [value, at] });
  }
  linearRampToValueAtTime(value: number, at: number) {
    this.calls.push({ method: "linearRampToValueAtTime", args: [value, at] });
  }
  cancelScheduledValues(at: number) {
    this.calls.push({ method: "cancelScheduledValues", args: [at] });
  }
}

class FakeGain {
  gain = new FakeGainParam();
  connected: unknown[] = [];
  connect(target: unknown) {
    this.connected.push(target);
  }
}

class FakeSource {
  buffer: { duration: number; length: number } | null = null;
  startedAt: number | null = null;
  stoppedAt: number | null | "now" = null;
  onended: (() => void) | null = null;
  gain: FakeGain | null = null;
  connect(target: unknown) {
    this.gain = target as FakeGain;
  }
  start(at: number) {
    this.startedAt = at;
  }
  stop(at?: number) {
    this.stoppedAt = at === undefined ? "now" : at;
  }
  end() {
    this.onended?.();
  }
}

class FakeAudioContext {
  currentTime = 0;
  sampleRate: number;
  state: AudioContextState = "running";
  destination = { kind: "destination" };
  sources: FakeSource[] = [];
  resumed = 0;
  suspended = 0;
  closed = 0;
  constructor(options?: { sampleRate?: number }) {
    this.sampleRate = options?.sampleRate ?? 24000;
  }
  createBuffer(_channels: number, length: number, sampleRate: number) {
    const data = new Float32Array(length);
    return {
      duration: length / sampleRate,
      length,
      sampleRate,
      getChannelData: () => data,
    };
  }
  createBufferSource() {
    const source = new FakeSource();
    this.sources.push(source);
    return source;
  }
  createGain() {
    return new FakeGain();
  }
  async resume() {
    this.resumed += 1;
    this.state = "running";
  }
  async suspend() {
    this.suspended += 1;
    this.state = "suspended";
  }
  async close() {
    this.closed += 1;
    this.state = "closed";
  }
}

function chunk(frames: number, amplitude = 0.5): Uint8Array {
  return floatToPcm16(new Float32Array(frames).fill(amplitude));
}

function scheduler(options: { leadMs?: number; fadeMs?: number } = {}) {
  const context = new FakeAudioContext();
  const scheduler = new LivePlaybackScheduler({
    context: context as unknown as PlaybackAudioContext,
    sampleRate: 24000,
    leadMs: options.leadMs ?? 80,
    fadeMs: options.fadeMs ?? 6,
  });
  return { context, scheduler };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("LivePlaybackScheduler", () => {
  it("reports onset only after the running audio clock reaches nonzero output", () => {
    vi.useFakeTimers();
    const { context, scheduler: s } = scheduler();
    const started: string[] = [];
    s.onPlaybackStarted((turnId) => started.push(turnId));
    s.enqueue(chunk(2400, 0.4), "turn-a");
    expect(started).toEqual([]); // enqueue and speaking=true are too early.
    context.currentTime = 0.05;
    vi.advanceTimersByTime(50);
    expect(started).toEqual([]);
    context.state = "suspended";
    context.currentTime = 0.1;
    vi.advanceTimersByTime(50);
    expect(started).toEqual([]);
    context.state = "running";
    vi.advanceTimersByTime(50);
    expect(started).toEqual(["turn-a"]);
    vi.advanceTimersByTime(50);
    expect(started).toEqual(["turn-a"]);
    s.close();
  });

  it("waits past silent PCM before reporting playback onset", () => {
    vi.useFakeTimers();
    const { context, scheduler: s } = scheduler();
    const started: string[] = [];
    s.onPlaybackStarted((turnId) => started.push(turnId));
    s.enqueue(chunk(2400, 0), "turn-a");
    context.currentTime = 0.1;
    vi.advanceTimersByTime(50);
    expect(started).toEqual([]);
    s.enqueue(chunk(2400, 0.4), "turn-a");
    context.currentTime = 0.2;
    vi.advanceTimersByTime(50);
    expect(started).toEqual(["turn-a"]);
    s.close();
  });

  it("does not mistake whole-chunk RMS for onset during leading silence", () => {
    vi.useFakeTimers();
    const { context, scheduler: s } = scheduler();
    const started: string[] = [];
    const levels: number[] = [];
    s.onPlaybackStarted((turnId) => started.push(turnId));
    s.onOutputLevel((level) => levels.push(level));
    const samples = new Float32Array(2400);
    samples.fill(0.4, 1200); // First signal is 50 ms into the chunk.
    s.enqueue(floatToPcm16(samples), "turn-a"); // Starts at 80 ms; signal at 130 ms.
    context.currentTime = 0.1;
    vi.advanceTimersByTime(50);
    expect(started).toEqual([]);
    expect(levels).toEqual([]);
    context.currentTime = 0.15;
    vi.advanceTimersByTime(50);
    expect(started).toEqual(["turn-a"]);
    expect(levels.at(-1)).toBeGreaterThan(0);
    s.close();
  });

  it("starts the first chunk 80 ms ahead of the clock with a 6 ms fade-in", () => {
    const { context, scheduler: s } = scheduler();
    context.currentTime = 1;
    expect(s.enqueue(chunk(2400), "t1")).toBe(true);
    const source = context.sources[0]!;
    expect(source.startedAt).toBeCloseTo(1.08, 6);
    expect(source.gain!.gain.calls).toEqual([
      { method: "setValueAtTime", args: [0, 1.08] },
      { method: "linearRampToValueAtTime", args: [1, 1.086] },
    ]);
    expect(s.underrunCount).toBe(1);
  });

  it("butts contiguous chunks against each other with no ramp", () => {
    const { context, scheduler: s } = scheduler();
    context.currentTime = 0.5;
    s.enqueue(chunk(2400), "t1"); // 100 ms
    context.currentTime = 0.55; // still ahead of the playhead (0.58 + 0.1 = 0.68)
    s.enqueue(chunk(1200), "t1"); // 50 ms
    s.enqueue(chunk(1200), "t1");
    const [a, b, c] = context.sources;
    expect(a!.startedAt).toBeCloseTo(0.58, 6);
    expect(b!.startedAt).toBeCloseTo(0.68, 6);
    expect(c!.startedAt).toBeCloseTo(0.73, 6);
    expect(b!.gain!.gain.calls).toEqual([]);
    expect(c!.gain!.gain.calls).toEqual([]);
    expect(s.underrunCount).toBe(1);
  });

  it("re-leads and fades again after the queue runs dry", () => {
    const { context, scheduler: s } = scheduler({ leadMs: 100, fadeMs: 10 });
    s.enqueue(chunk(2400), "t1"); // playhead -> 0.1 + 0.1 = 0.2
    context.currentTime = 0.5; // the playhead fell behind: silence already played
    s.enqueue(chunk(2400), "t1");
    const late = context.sources[1]!;
    expect(late.startedAt).toBeCloseTo(0.6, 6);
    expect(late.gain!.gain.calls).toEqual([
      { method: "setValueAtTime", args: [0, 0.6] },
      { method: "linearRampToValueAtTime", args: [1, 0.61] },
    ]);
    expect(s.underrunCount).toBe(2);
  });

  it("reports speaking on the first chunk and clears it when every source ends", () => {
    const { context, scheduler: s } = scheduler();
    const speaking: boolean[] = [];
    s.onSpeakingChanged((value) => speaking.push(value));
    s.enqueue(chunk(240), "t1");
    s.enqueue(chunk(240), "t1");
    expect(s.speaking).toBe(true);
    expect(speaking).toEqual([true]);
    context.sources[0]!.end();
    expect(s.speaking).toBe(true);
    context.sources[1]!.end();
    expect(s.speaking).toBe(false);
    expect(speaking).toEqual([true, false]);
    expect(s.activeChunks).toBe(0);
  });

  it("fences a turn: stops its sources, drops its late chunks, keeps newer turns", () => {
    const { context, scheduler: s } = scheduler();
    context.currentTime = 2;
    s.enqueue(chunk(2400), "turn-a");
    s.enqueue(chunk(2400), "turn-b");
    const a = context.sources[0]!;
    const b = context.sources[1]!;
    context.currentTime = a.startedAt! + 0.01;
    s.fenceTurn("turn-a");
    expect(a.stoppedAt).toBeCloseTo(context.currentTime + 0.004, 9);
    expect(b.stoppedAt).toBeNull();
    expect(s.activeChunks).toBe(1);
    // Late audio for the fenced turn (or one seen earlier) is dropped.
    expect(s.enqueue(chunk(240), "turn-a")).toBe(false);
    expect(context.sources).toHaveLength(2);
    // The newer turn still plays.
    expect(s.enqueue(chunk(240), "turn-b")).toBe(true);
    expect(context.sources).toHaveLength(3);
    // Fencing the newer turn silences everything; a brand-new turn is fine.
    s.fenceTurn("turn-b");
    expect(s.activeChunks).toBe(0);
    expect(s.speaking).toBe(false);
    expect(s.enqueue(chunk(240), "turn-c")).toBe(true);
  });

  it("fades only the chunk being heard and never starts the queued ones", () => {
    const { context, scheduler: s } = scheduler();
    context.currentTime = 2;
    for (let i = 0; i < 3; i += 1) s.enqueue(chunk(2400), "turn-a");
    const [heard, ...queued] = context.sources;
    const now = heard!.startedAt! + 0.02;
    context.currentTime = now;
    heard!.gain!.gain.value = 0.6;
    s.flush();

    // Holding the current level first is what keeps the fade from clicking.
    expect(heard!.gain!.gain.calls.slice(-3)).toEqual([
      { method: "cancelScheduledValues", args: [now] },
      { method: "setValueAtTime", args: [0.6, now] },
      { method: "linearRampToValueAtTime", args: [0, now + 0.004] },
    ]);
    expect(heard!.stoppedAt).toBe(now + 0.004);
    expect(queued).toHaveLength(2);
    for (const source of queued) {
      expect(source.stoppedAt).toBe(now);
      expect(source.gain!.gain.calls.slice(-2)).toEqual([
        { method: "cancelScheduledValues", args: [now] },
        { method: "setValueAtTime", args: [0, now] },
      ]);
    }
    expect(s.activeChunks).toBe(0);
  });

  it("holds the level with cancelAndHoldAtTime where the browser has it", () => {
    const { context, scheduler: s } = scheduler();
    s.enqueue(chunk(2400), "turn-a");
    const source = context.sources[0]!;
    const param = source.gain!.gain as FakeGainParam & {
      cancelAndHoldAtTime?: (at: number) => void;
    };
    param.cancelAndHoldAtTime = (at) =>
      param.calls.push({ method: "cancelAndHoldAtTime", args: [at] });
    context.currentTime = source.startedAt! + 0.02;
    s.flush();
    expect(param.calls.slice(-3).map((call) => call.method)).toEqual([
      "cancelAndHoldAtTime",
      "setValueAtTime",
      "linearRampToValueAtTime",
    ]);
  });

  it("orders turns by first sight, not by id text", () => {
    const { scheduler: s } = scheduler();
    s.enqueue(chunk(240), "zzz");
    s.enqueue(chunk(240), "aaa");
    s.fenceTurn("zzz");
    expect(s.enqueue(chunk(240), "zzz")).toBe(false);
    expect(s.enqueue(chunk(240), "aaa")).toBe(true);
    expect(s.orderOf("zzz")).toBe(1);
    expect(s.orderOf("aaa")).toBe(2);
  });

  it("flush stops everything and resets the playhead but keeps the fence", () => {
    const { context, scheduler: s } = scheduler();
    context.currentTime = 1;
    s.enqueue(chunk(2400), "t1");
    s.enqueue(chunk(2400), "t1");
    s.flush();
    expect(context.sources.every((source) => source.stoppedAt !== null)).toBe(
      true,
    );
    expect(s.activeChunks).toBe(0);
    expect(s.speaking).toBe(false);
    // Next chunk re-leads from the clock.
    context.currentTime = 3;
    s.enqueue(chunk(240), "t1");
    expect(context.sources[2]!.startedAt).toBeCloseTo(3.08, 6);
  });

  it("emits output levels while a chunk is under the playhead and zero afterwards", () => {
    vi.useFakeTimers();
    const { context, scheduler: s } = scheduler();
    const levels: number[] = [];
    s.onOutputLevel((level) => levels.push(level));
    context.currentTime = 0;
    s.enqueue(chunk(2400, 0.4), "t1"); // plays 0.08 -> 0.18
    context.currentTime = 0.1;
    vi.advanceTimersByTime(50);
    expect(levels.at(-1)).toBeGreaterThan(0.5);
    context.currentTime = 0.3;
    vi.advanceTimersByTime(50);
    expect(levels.at(-1)).toBe(0);
    context.sources[0]!.end();
    expect(levels.at(-1)).toBe(0);
    vi.advanceTimersByTime(500);
    expect(levels.filter((level) => level > 0)).toHaveLength(1);
  });

  it("suspends and resumes the context and drops chunks after close", async () => {
    const { context, scheduler: s } = scheduler();
    await s.suspend();
    expect(context.suspended).toBe(1);
    await s.suspend();
    expect(context.suspended).toBe(1);
    await s.resume();
    expect(context.resumed).toBe(1);
    s.close();
    // A caller-owned context is never closed by the scheduler.
    expect(context.closed).toBe(0);
    expect(s.enqueue(chunk(240), "t1")).toBe(false);
  });

  it("creates and closes its own 24 kHz context when none is passed", () => {
    const created: FakeAudioContext[] = [];
    const Impl = class extends FakeAudioContext {
      constructor(options?: { sampleRate?: number }) {
        super(options);
        created.push(this);
      }
    };
    const s = new LivePlaybackScheduler({
      AudioContextImpl: Impl as unknown as new (
        options?: AudioContextOptions,
      ) => PlaybackAudioContext,
    });
    expect(created).toHaveLength(0);
    s.enqueue(chunk(240), "t1");
    expect(created).toHaveLength(1);
    expect(created[0]!.sampleRate).toBe(24000);
    s.close();
    expect(created[0]!.closed).toBe(1);
  });

  it("ignores empty chunks", () => {
    const { context, scheduler: s } = scheduler();
    expect(s.enqueue(new Uint8Array(), "t1")).toBe(false);
    expect(s.enqueue(new Uint8Array([1]), "t1")).toBe(false);
    expect(context.sources).toHaveLength(0);
    expect(s.speaking).toBe(false);
  });

  it("resumes a suspended AudioContext and never holds speaking locked while suspended", () => {
    vi.useFakeTimers();
    const { context, scheduler: s } = scheduler();
    // Simulate iOS WKWebView refusing automatic resume until user activation.
    context.state = "suspended";
    context.resume = vi.fn(async () => {
      context.resumed += 1;
    });
    const speakingHistory: boolean[] = [];
    s.onSpeakingChanged((speaking) => speakingHistory.push(speaking));

    expect(s.enqueue(chunk(2400, 0.5), "turn-ios")).toBe(true);
    expect(context.resumed).toBeGreaterThanOrEqual(1);
    expect(s.speaking).toBe(false);
    expect(speakingHistory).toEqual([]);

    // Once WebKit unlocks the context, speaking flips active on the next tick.
    context.state = "running";
    vi.advanceTimersByTime(50);
    expect(s.speaking).toBe(true);
    expect(speakingHistory).toEqual([true]);

    // If a context stays permanently suspended past the 1.8s guard, stuck chunks flush.
    context.state = "suspended";
    vi.advanceTimersByTime(1900);
    expect(s.speaking).toBe(false);
    expect(s.activeChunks).toBe(0);
    s.close();
  });

  it("primes a suspended AudioContext with a silent 1-sample unlock buffer", () => {
    const { context, scheduler: s } = scheduler();
    context.state = "suspended";
    s.prime();
    expect(context.resumed).toBe(1);
    expect(context.sources).toHaveLength(1);
    expect(context.sources[0]!.buffer?.length).toBe(1);
    s.close();
  });
});

describe("provider playback acknowledgement", () => {
  it("reports player-clock progress excluding queued and fenced audio", () => {
    vi.useFakeTimers();
    const { context, scheduler: s } = scheduler();
    const progress: Array<[string, string, number]> = [];
    s.onPlaybackProgress((turnId, itemId, playedMs) => progress.push([turnId, itemId, playedMs]));
    s.enqueue(chunk(24000), "012345abcdef", "item1");
    s.enqueue(chunk(24000), "012345abcdef", "item1");
    context.currentTime = 0.03;
    vi.advanceTimersByTime(50);
    expect(progress).toEqual([]);
    context.currentTime = 0.205; // 125 ms rendered after the 80 ms lead.
    vi.advanceTimersByTime(50);
    expect(progress.at(-1)).toEqual(["012345abcdef", "item1", 124]);
    s.fenceTurn("012345abcdef");
    context.currentTime = 5;
    vi.advanceTimersByTime(500);
    expect(progress.at(-1)?.[2]).toBeLessThanOrEqual(125);
    expect(s.enqueue(chunk(24000), "012345abcdef", "item1")).toBe(false);
    s.close();
  });
});
