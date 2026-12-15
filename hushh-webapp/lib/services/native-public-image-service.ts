import { validateCardImage } from "@/lib/wallet/card-scan-image";
import { normalizeToAvatarDataUrl } from "@/lib/profile/avatar-capture";
import { admittedPortraitSource, googlePeoplePhotoSource } from "@/lib/profile/provider-avatar";
import { isNative } from "@/lib/capacitor/platform";

const MAX_BYTES = 512 * 1024;

/** Bounded, cancellable media preparation. Remote sources are admitted by the
 * authored provider gate; this is not an arbitrary URL or authenticated API. */
export function prepareProfilePortrait(source: string, signal: AbortSignal, family: "account" | "people" = "account"): Promise<string> {
  if (!admittedPortraitSource(source) && !(family === "people" && googlePeoplePhotoSource(source))) return Promise.reject(new Error("PORTRAIT_UNAVAILABLE"));
  return preparePublicImage(source, signal, family);
}

function isFirstPartyHubHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "api.hussh.si" ||
    host === "api.uat.hussh.si" ||
    host === "api.dev.hussh.si" ||
    host === "stage.api.hussh.ai" ||
    host === "one.hussh.si" ||
    host === "uat.hussh.si" ||
    host === "dev.hussh.si" ||
    /^consent-protocol-[a-z0-9-]+\.a\.run\.app$/.test(host)
  );
}

export function prepareNativeSymbolArtwork(source: string, signal: AbortSignal): Promise<string> {
  if (source.startsWith("/api/market/logo/")) {
    const relMatch = source.match(/^\/api\/market\/logo\/([^/?#]+)\.png$/i);
    let relSym = "";
    try { relSym = relMatch?.[1] ? decodeURIComponent(relMatch[1]) : ""; } catch { return Promise.reject(new Error("ARTWORK_UNAVAILABLE")); }
    if (!relSym || relSym.length > 64 || /[\/\\\x00-\x1f]/.test(relSym)) {
      return Promise.reject(new Error("ARTWORK_UNAVAILABLE"));
    }
    return preparePublicImage(source, signal, "symbol");
  }
  let url: URL;
  try { url = new URL(source); } catch { return Promise.reject(new Error("ARTWORK_UNAVAILABLE")); }
  const fmpSegment = url.pathname.match(/^\/image-stock\/([^/]+)\.png$/)?.[1];
  const hubSegment = url.pathname.match(/^\/api\/market\/logo\/([^/]+)\.png$/i)?.[1];
  const isFmp = url.hostname === "financialmodelingprep.com" && Boolean(fmpSegment);
  const isHub = isFirstPartyHubHost(url.hostname) && Boolean(hubSegment);
  const segment = isHub ? hubSegment : fmpSegment;
  let symbol = "";
  try { symbol = segment ? decodeURIComponent(segment) : ""; } catch { return Promise.reject(new Error("ARTWORK_UNAVAILABLE")); }
  if (source.length > 512 || url.protocol !== "https:" || (!isFmp && !isHub) || url.port || url.username || url.password || url.search || url.hash ||
      !symbol || symbol.length > 64 || /[\/\\\x00-\x1f]/.test(symbol)) return Promise.reject(new Error("ARTWORK_UNAVAILABLE"));
  return preparePublicImage(source, signal, "symbol");
}

async function symbolRaster(data: string, signal: AbortSignal): Promise<string> {
  const image = await new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    const finish = () => { image.onload = image.onerror = null; signal.removeEventListener("abort", cancel); };
    const cancel = () => { finish(); image.src = ""; reject(new Error("ARTWORK_UNAVAILABLE")); };
    image.onload = () => { finish(); resolve(image); };
    image.onerror = () => { finish(); reject(new Error("ARTWORK_UNAVAILABLE")); };
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) { cancel(); return; }
    image.src = data;
  });
  if (signal.aborted) throw new Error("ARTWORK_UNAVAILABLE");
  const canvas = document.createElement("canvas"); canvas.width = canvas.height = 72;
  const context = canvas.getContext("2d");
  if (!context || image.naturalWidth <= 0 || image.naturalHeight <= 0) throw new Error("ARTWORK_UNAVAILABLE");
  const scale = Math.min(72 / image.naturalWidth, 72 / image.naturalHeight);
  context.drawImage(image, (72 - image.naturalWidth * scale) / 2, (72 - image.naturalHeight * scale) / 2, image.naturalWidth * scale, image.naturalHeight * scale);
  const png = canvas.toDataURL("image/png");
  if (signal.aborted || !png.startsWith("data:image/png;base64,") || png.length > 40_000) throw new Error("ARTWORK_UNAVAILABLE");
  return png;
}

async function preparePublicImage(source: string, signal: AbortSignal, family: "account" | "people" | "symbol"): Promise<string> {
  // CapacitorHttp's GET proxy buffers an entire URLSession response before JS
  // sees its stream. Use the SDK-preserved WebKit fetch for this public media
  // read, so byte limits, AbortSignal and redirect policy apply during transfer.
  const webFetch = typeof window !== "undefined"
    ? (window as Window & { CapacitorWebFetch?: typeof fetch }).CapacitorWebFetch : undefined;
  if (isNative() && typeof webFetch !== "function") throw new Error("PORTRAIT_UNAVAILABLE");
  const download = webFetch ?? fetch;
  const timeout = new AbortController();
  const abort = () => timeout.abort();
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) timeout.abort();
  const timer = setTimeout(abort, 8_000);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await download.call(globalThis, source, { signal: timeout.signal, credentials: "omit", referrerPolicy: "no-referrer", cache: family === "symbol" ? "default" : "no-store", redirect: "error" });
    if (!response.ok || Number(response.headers.get("content-length")) > MAX_BYTES) throw new Error("PORTRAIT_UNAVAILABLE");
    reader = response.body?.getReader();
    if (!reader) throw new Error("PORTRAIT_UNAVAILABLE");
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let count = 0;
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      count += next.value.byteLength;
      if (count > MAX_BYTES) throw new Error("PORTRAIT_UNAVAILABLE");
      chunks.push(new Uint8Array(next.value));
    }
    const blob = new Blob(chunks, { type: response.headers.get("content-type")?.split(";")[0] });
    // Reuse the existing raster-header validator; compressed size alone cannot
    // prevent a decoding bomb. The small portrait budget precedes Image decode.
    await validateCardImage(blob, { maxBytes: MAX_BYTES, maxDimension: 2048, maxPixels: 4_194_304 });
    if (timeout.signal.aborted) throw new Error("PORTRAIT_UNAVAILABLE");
    const data = await new Promise<string>((resolve, reject) => {
      const file = new FileReader();
      const cancel = () => file.abort();
      const finish = () => timeout.signal.removeEventListener("abort", cancel);
      file.onload = () => { finish(); typeof file.result === "string" ? resolve(file.result) : reject(new Error("PORTRAIT_UNAVAILABLE")); };
      file.onerror = file.onabort = () => { finish(); reject(new Error("PORTRAIT_UNAVAILABLE")); };
      timeout.signal.addEventListener("abort", cancel, { once: true });
      if (timeout.signal.aborted) { finish(); reject(new Error("PORTRAIT_UNAVAILABLE")); return; }
      file.readAsDataURL(blob);
    });
    return family === "symbol" ? await symbolRaster(data, timeout.signal) : await normalizeToAvatarDataUrl(data, timeout.signal, family === "people" ? 128 : 256);
  } finally {
    clearTimeout(timer); signal.removeEventListener("abort", abort);
    await reader?.cancel().catch(() => undefined);
    reader?.releaseLock();
  }
}
