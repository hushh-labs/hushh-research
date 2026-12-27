/**
 * Microphone capture for One Live Voice.
 *
 * getUserMedia (mono, AEC/NS/AGC on) -> AudioContext -> AudioWorklet
 * (`/audio/one-live-capture.worklet.js`, 20 ms Float32 frames + RMS)
 * -> downsample to 16 kHz -> PCM16 -> `onFrame`. The AudioContext should be
 * created from the user's gesture (pass it in) so Safari does not leave it
 * suspended; when none is passed, one is created here and closed on stop.
 *
 * Mute keeps the track live (the OS indicator stays honest, the AEC stays
 * warm) and simply drops frames.
 */

import {
  createDownsamplerTo16k,
  floatToPcm16,
  levelFromRms,
  rms as frameRms,
} from "@/lib/one-voice/audio/pcm";

export const CAPTURE_WORKLET_URL = "/audio/one-live-capture.worklet.js";
export const CAPTURE_WORKLET_NAME = "one-live-capture";

export type MicErrorCode =
  | "not_allowed"
  | "not_found"
  | "not_readable"
  | "not_supported"
  | "worklet_unavailable"
  | "unknown";

export type MicError = { code: MicErrorCode; message: string };

export class MicCaptureError extends Error {
  readonly code: MicErrorCode;
  constructor(detail: MicError, cause?: unknown) {
    super(detail.message, cause !== undefined ? { cause } : undefined);
    this.name = "MicCaptureError";
    this.code = detail.code;
  }
}

/**
 * Turn a getUserMedia / AudioWorklet failure into a specific, actionable
 * message. The DOMException name is the reliable signal across browsers.
 */
export function describeMicError(error: unknown): MicError {
  if (error instanceof MicCaptureError)
    return { code: error.code, message: error.message };
  const name =
    error instanceof DOMException
      ? error.name
      : error &&
          typeof error === "object" &&
          typeof (error as { name?: unknown }).name === "string"
        ? String((error as { name: string }).name)
        : "";
  switch (name) {
    case "NotAllowedError":
    case "SecurityError":
    case "PermissionDeniedError":
      return {
        code: "not_allowed",
        message:
          "Microphone access is blocked. Allow the mic for this site in your browser settings, then try again.",
      };
    case "NotFoundError":
    case "OverconstrainedError":
    case "DevicesNotFoundError":
      return {
        code: "not_found",
        message: "No microphone was found. Connect a mic and try again.",
      };
    case "NotReadableError":
    case "TrackStartError":
    case "AbortError":
      return {
        code: "not_readable",
        message:
          "Your microphone is in use by another app. Close it and try again.",
      };
    case "NotSupportedError":
      return {
        code: "not_supported",
        message:
          "This browser does not support voice. Try Chrome or Safari over HTTPS.",
      };
    default:
      return {
        code: "unknown",
        message:
          error instanceof Error && error.message
            ? `Voice could not start: ${error.message}`
            : "Voice could not start.",
      };
  }
}

const MIC_CONSTRAINTS: MediaStreamConstraints = {
  audio: {
    channelCount: 1,
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
  },
};

type AudioContextCtor = new (options?: AudioContextOptions) => AudioContext;

function resolveAudioContextCtor(): AudioContextCtor | null {
  if (typeof window === "undefined") return null;
  const candidate =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: AudioContextCtor })
      .webkitAudioContext;
  return candidate ?? null;
}

function defaultGetUserMedia(
  constraints: MediaStreamConstraints,
): Promise<MediaStream> {
  if (
    typeof navigator === "undefined" ||
    !navigator.mediaDevices?.getUserMedia
  ) {
    return Promise.reject(
      new DOMException(
        "This browser does not support microphone capture.",
        "NotSupportedError",
      ),
    );
  }
  return navigator.mediaDevices.getUserMedia(constraints);
}

/** `true`/`false` when the track reports it; `null` when the browser does not say. */
function readEchoCancellation(stream: MediaStream): boolean | null {
  const track = stream.getAudioTracks()[0];
  if (!track || typeof track.getSettings !== "function") return null;
  const value = track.getSettings().echoCancellation;
  return typeof value === "boolean" ? value : null;
}

export type CaptureStartOptions = {
  onFrame: (pcm16: Uint8Array) => void;
  onLevel?: (level: number) => void;
  /** Called if the OS or browser ends the active microphone track. */
  onEnded?: () => void;
  /** An AudioContext created from the user's gesture. Owned by the caller. */
  audioContext?: AudioContext;
};

export type CaptureStartResult = {
  sampleRate: number;
  echoCancellation: boolean | null;
};

export type LiveAudioCaptureOptions = {
  workletUrl?: string;
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  AudioContextImpl?: AudioContextCtor;
};

type WorkletMessage = { frame?: unknown; rms?: unknown };

export class LiveAudioCapture {
  private readonly workletUrl: string;
  private readonly getUserMedia: (
    constraints: MediaStreamConstraints,
  ) => Promise<MediaStream>;
  private readonly AudioContextImpl: AudioContextCtor | null;

  private stream: MediaStream | null = null;
  private context: AudioContext | null = null;
  private ownsContext = false;
  private source: MediaStreamAudioSourceNode | null = null;
  private node: AudioWorkletNode | null = null;
  private mutedValue = false;
  private active = false;
  private starting = false;
  /** Invalidates an asynchronous start when the owner stops during a prompt. */
  private startGeneration = 0;
  private endedTrack: MediaStreamTrack | null = null;
  private endedListener: (() => void) | null = null;

  constructor(options: LiveAudioCaptureOptions = {}) {
    this.workletUrl = options.workletUrl ?? CAPTURE_WORKLET_URL;
    this.getUserMedia = options.getUserMedia ?? defaultGetUserMedia;
    this.AudioContextImpl =
      options.AudioContextImpl ?? resolveAudioContextCtor();
  }

  get muted(): boolean {
    return this.mutedValue;
  }

  get running(): boolean {
    return this.active;
  }

  isTrackLive(): boolean {
    return (
      this.active &&
      Boolean(
        this.stream
          ?.getAudioTracks()
          .some((track) => track.readyState === "live"),
      )
    );
  }

  get sampleRate(): number | null {
    return this.context?.sampleRate ?? null;
  }

  /**
   * Open the mic and start posting 16 kHz PCM16 frames. Throws
   * `MicCaptureError` with a typed code; the stream and context are released
   * on failure.
   */
  async start(options: CaptureStartOptions): Promise<CaptureStartResult> {
    if (this.active || this.starting) {
      throw new MicCaptureError({
        code: "unknown",
        message: "Voice capture is already running.",
      });
    }
    const generation = ++this.startGeneration;
    const assertCurrent = () => {
      if (generation !== this.startGeneration) {
        throw new MicCaptureError({
          code: "not_readable",
          message: "Microphone capture was stopped.",
        });
      }
    };
    this.starting = true;
    try {
      const MIC_PERMISSION_TIMEOUT_MS = 10_000;
      let micTimer: ReturnType<typeof setTimeout> | null = null;
      let micTimedOut = false;
      const mediaPromise = this.getUserMedia(MIC_CONSTRAINTS);
      // If getUserMedia resolves after timeout or stop, immediately stop every
      // track so the browser microphone never stays live without an owner.
      mediaPromise.then(
        (lateStream) => {
          if (micTimedOut) {
            try {
              lateStream.getTracks().forEach((track) => track.stop());
            } catch {
              // Ignore errors while tearing down an already-stopped track.
            }
          }
        },
        () => {
          // Suppress unhandled late rejection if getUserMedia rejects after timeout.
        },
      );
      const stream = await Promise.race([
        mediaPromise,
        new Promise<MediaStream>((_, reject) => {
          micTimer = setTimeout(() => {
            micTimedOut = true;
            reject(
              new MicCaptureError({
                code: "not_readable",
                message:
                  "Microphone permission timed out. Check your browser microphone prompt or tap Type to One instead.",
              }),
            );
          }, MIC_PERMISSION_TIMEOUT_MS);
        }),
      ]).finally(() => {
        if (micTimer !== null) {
          clearTimeout(micTimer);
          micTimer = null;
        }
      });
      this.stream = stream;
      // A permission prompt may settle after Stop or app background. Release
      // that late stream before creating an AudioContext or worklet.
      assertCurrent();
      const track = stream.getAudioTracks()[0];
      let trackEnded = false;
      if (track) {
        const onEnded = () => {
          trackEnded = true;
          if (!this.active) return;
          this.stop();
          options.onEnded?.();
        };
        track.addEventListener("ended", onEnded);
        this.endedTrack = track;
        this.endedListener = onEnded;
      }

      let context = options.audioContext ?? null;
      if (!context) {
        if (!this.AudioContextImpl) {
          throw new DOMException(
            "AudioContext is not available.",
            "NotSupportedError",
          );
        }
        context = new this.AudioContextImpl();
        this.ownsContext = true;
      }
      this.context = context;
      if (context.state === "suspended") {
        await context.resume().catch(() => undefined);
        assertCurrent();
      }

      if (
        !context.audioWorklet ||
        typeof context.audioWorklet.addModule !== "function"
      ) {
        throw new MicCaptureError({
          code: "worklet_unavailable",
          message: "This browser cannot run the voice capture worklet.",
        });
      }
      try {
        await context.audioWorklet.addModule(this.workletUrl);
        assertCurrent();
      } catch (error) {
        throw new MicCaptureError(
          {
            code: "worklet_unavailable",
            message: "The voice capture worklet failed to load.",
          },
          error,
        );
      }

      if (trackEnded || track?.readyState === "ended") {
        throw new MicCaptureError({
          code: "not_readable",
          message: "Microphone stopped before voice capture was ready.",
        });
      }

      const source = context.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(context, CAPTURE_WORKLET_NAME, {
        numberOfInputs: 1,
        numberOfOutputs: 0,
        channelCount: 1,
      });
      source.connect(node);
      this.source = source;
      this.node = node;

      const sampleRate = context.sampleRate;
      let downsample = createDownsamplerTo16k(sampleRate);
      node.port.onmessage = (event: MessageEvent<WorkletMessage>) => {
        if (!this.active) return;
        const data = event.data;
        const frame =
          data && data.frame instanceof Float32Array ? data.frame : null;
        if (!frame) return;
        if (this.mutedValue) {
          options.onLevel?.(0);
          // Unmuting starts a new stretch of audio, not a continuation.
          downsample = createDownsamplerTo16k(sampleRate);
          return;
        }
        const level = levelFromRms(
          typeof data.rms === "number" ? data.rms : frameRms(frame),
        );
        options.onLevel?.(level);
        options.onFrame(floatToPcm16(downsample(frame)));
      };

      assertCurrent();
      this.active = true;
      return { sampleRate, echoCancellation: readEchoCancellation(stream) };
    } catch (error) {
      this.release();
      throw error instanceof MicCaptureError
        ? error
        : new MicCaptureError(describeMicError(error), error);
    } finally {
      this.starting = false;
    }
  }

  /** Keep the track, drop frames. */
  setMuted(muted: boolean): void {
    this.mutedValue = muted;
  }

  stop(): void {
    this.startGeneration += 1;
    this.active = false;
    this.release();
  }

  private release(): void {
    if (this.endedTrack && this.endedListener) {
      this.endedTrack.removeEventListener("ended", this.endedListener);
      this.endedTrack = null;
      this.endedListener = null;
    }
    if (this.node) {
      this.node.port.onmessage = null;
      try {
        this.node.disconnect();
      } catch {
        // ignore
      }
      this.node = null;
    }
    if (this.source) {
      try {
        this.source.disconnect();
      } catch {
        // ignore
      }
      this.source = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      this.stream = null;
    }
    if (this.context && this.ownsContext) {
      void this.context.close().catch(() => undefined);
    }
    this.context = null;
    this.ownsContext = false;
  }
}

export type MicrophoneProbe = {
  ok: boolean;
  sampleRate?: number;
  echoCancellation?: boolean | null;
  workletLoaded?: boolean;
  error?: MicError;
};

/**
 * Open and immediately release the mic, reporting what a session would get.
 * For the Profile "Test microphone" row: it prompts for permission like a
 * real session would and never sends audio anywhere.
 */
export async function probeMicrophone(
  options: LiveAudioCaptureOptions & { signal?: AbortSignal } = {},
): Promise<MicrophoneProbe> {
  const getUserMedia = options.getUserMedia ?? defaultGetUserMedia;
  const AudioContextImpl =
    options.AudioContextImpl ?? resolveAudioContextCtor();
  let stream: MediaStream | null = null;
  let context: AudioContext | null = null;
  const release = () => {
    const acquired = stream;
    stream = null;
    for (const track of acquired?.getTracks() ?? []) {
      try { track.stop(); } catch { /* best-effort release */ }
    }
    const allocated = context;
    context = null;
    if (allocated) void allocated.close().catch(() => undefined);
  };
  const requireCurrent = () => {
    if (options.signal?.aborted) throw new DOMException("Microphone check cancelled.", "AbortError");
  };
  options.signal?.addEventListener("abort", release, { once: true });
  try {
    requireCurrent();
    stream = await getUserMedia(MIC_CONSTRAINTS);
    // getUserMedia cannot be aborted. A late grant must be released without
    // allocating a context or beginning asynchronous worklet preparation.
    requireCurrent();
    const echoCancellation = readEchoCancellation(stream);
    if (!AudioContextImpl) {
      return {
        ok: false,
        echoCancellation,
        workletLoaded: false,
        error: {
          code: "not_supported",
          message: "This browser does not support voice.",
        },
      };
    }
    context = new AudioContextImpl();
    const activeContext = context;
    let workletLoaded = false;
    if (
      context.audioWorklet &&
      typeof context.audioWorklet.addModule === "function"
    ) {
      try {
        await context.audioWorklet.addModule(
          options.workletUrl ?? CAPTURE_WORKLET_URL,
        );
        workletLoaded = true;
      } catch {
        workletLoaded = false;
      }
    }
    requireCurrent();
    return {
      ok: workletLoaded,
      sampleRate: activeContext.sampleRate,
      echoCancellation,
      workletLoaded,
      ...(workletLoaded
        ? {}
        : {
            error: {
              code: "worklet_unavailable" as const,
              message: "The voice capture worklet failed to load.",
            },
          }),
    };
  } catch (error) {
    return { ok: false, error: describeMicError(error) };
  } finally {
    options.signal?.removeEventListener("abort", release);
    release();
  }
}
