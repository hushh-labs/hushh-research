import type { ComputerUseFrame } from "./contracts";

/** CSS pixels, bounded to the qualified screenshot and worker envelope. */
export function fitComputerUseViewport(width: number, height: number): { width: number; height: number } {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error("BROWSER_VIEWPORT_UNAVAILABLE");
  }
  return { width: Math.max(320, Math.min(1920, Math.floor(width))),
    height: Math.max(240, Math.min(1080, Math.floor(height))) };
}

/** One decoded frame at a time; no URLs, React frame state, persistence or telemetry. */
export function createComputerUseCanvas(
  canvas: HTMLCanvasElement,
  accepts: (frame: ComputerUseFrame) => boolean,
  onPaint?: (frame: ComputerUseFrame) => void,
): { paint: (frame: ComputerUseFrame) => Promise<void>; clear: () => void; stop: () => void; close: () => void } {
  let generation = 0;
  let decoding = false;
  let latest: ComputerUseFrame | null = null;
  let sequence = -1;
  let screencastSeq = 0;
  let epoch = -1;
  let closed = false;

  const clear = () => {
    generation += 1;
    latest = null;
    sequence = -1;
    screencastSeq = 0;
    epoch = -1;
    canvas.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
  };

  const isStaleFrame = (f: ComputerUseFrame): boolean => {
    if (f.controlEpoch !== epoch) return false;
    if (f.sequence < sequence) return true;
    if (f.sequence > sequence) return false;
    const fSc = f.screencastSeq ?? 0;
    if (fSc > 0) return fSc <= screencastSeq;
    // Authoritative PNG frame for this sequence supersedes prior sub-frames once,
    // while ignoring duplicate HTTP polls for the exact same sequence.
    return screencastSeq === 0 && sequence === f.sequence;
  };

  const paint = async (frame: ComputerUseFrame): Promise<void> => {
    if (closed || !accepts(frame)) return;
    if (isStaleFrame(frame)) return;
    latest = frame;
    if (decoding) return;
    decoding = true;
    try {
      while (latest && !closed) {
        const pending = latest;
        latest = null;
        if (isStaleFrame(pending)) continue;
        const observed = generation;
        // A fresh bounded copy lets the transport release its buffer while the
        // decoder is active. Never create a browser-visible object URL.
        const mimeType = pending.mimeType === "image/jpeg" ? "image/jpeg" : "image/png";
        const image = await createImageBitmap(new Blob([new Uint8Array(pending.png)], { type: mimeType }));
        try {
          if (closed || generation !== observed || !accepts(pending)) continue;
          const isPasswordSafePlaceholder = image.width === 1 && image.height === 1;
          const isJpegScreencast = mimeType === "image/jpeg";
          if (
            !isPasswordSafePlaceholder &&
            !isJpegScreencast &&
            (image.width !== pending.width || image.height !== pending.height)
          ) {
            continue;
          }
          // Only reallocate GPU canvas backing store when dimensions actually change.
          if (canvas.width !== pending.width) canvas.width = pending.width;
          if (canvas.height !== pending.height) canvas.height = pending.height;
          const context = canvas.getContext("2d");
          if (!context) throw new Error("BROWSER_CANVAS_UNAVAILABLE");
          if (isPasswordSafePlaceholder) {
            // Preserve interactivity without flashing blank when a password input
            // triggers SAFE_PAUSED_PNG after a viewport resize.
            context.fillStyle = "rgba(15, 23, 42, 0.08)";
            context.fillRect(0, 0, canvas.width, canvas.height);
          } else if (image.width !== canvas.width || image.height !== canvas.height) {
            context.drawImage(image, 0, 0, canvas.width, canvas.height);
          } else {
            context.drawImage(image, 0, 0);
          }
          if (pending.controlEpoch !== epoch || pending.sequence > sequence) {
            screencastSeq = pending.screencastSeq ?? 0;
          } else if ((pending.screencastSeq ?? 0) > screencastSeq) {
            screencastSeq = pending.screencastSeq ?? 0;
          }
          sequence = pending.sequence;
          epoch = pending.controlEpoch;
          onPaint?.(pending);
        } finally {
          image.close();
        }
      }
    } finally {
      decoding = false;
    }
  };

  return {
    paint,
    clear,
    stop: () => {
      closed = true;
      generation += 1;
      latest = null;
    },
    close: () => {
      closed = true;
      clear();
    },
  };
}

export function computerUsePoint(
  canvas: HTMLCanvasElement, clientX: number, clientY: number,
): { x: number; y: number } | null {
  const bounds = canvas.getBoundingClientRect();
  if (
    !bounds.width ||
    !bounds.height ||
    canvas.width <= 0 ||
    canvas.height <= 0 ||
    clientX < bounds.left ||
    clientY < bounds.top ||
    clientX >= bounds.right ||
    clientY >= bounds.bottom
  ) {
    return null;
  }
  return {
    x: Math.min(canvas.width - 1, Math.floor((clientX - bounds.left) * canvas.width / bounds.width)),
    y: Math.min(canvas.height - 1, Math.floor((clientY - bounds.top) * canvas.height / bounds.height)),
  };
}
