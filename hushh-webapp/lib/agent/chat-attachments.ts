// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import { Capacitor } from "@capacitor/core";
import { isAgentKnownAwake } from "@/lib/agent/agent-known-awake";
import { sendWhileAgentWakes } from "@/lib/agent/owner-pod-wake";
import { openBytesInSystemViewer } from "@/lib/files/open-native-file-viewer";
import { ApiService } from "@/lib/services/api-service";

export const MAX_CHAT_ATTACHMENTS = 10;
export const MAX_CHAT_ATTACHMENT_BYTES = 50 * 1024 * 1024; // 50 MB per file
export const MAX_CHAT_TURN_BYTES = 100 * 1024 * 1024; // 100 MB per turn
export const CHAT_STAGING_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MB encrypted chunks
const MOBILE_PHOTO_OPTIMIZE_THRESHOLD_BYTES = 3 * 1024 * 1024;
const MOBILE_PHOTO_MAX_DIMENSION = 2048;

export type ChatAttachmentLane = "perception" | "workspace";
export type ChatAttachmentSource =
  | "camera"
  | "photos"
  | "device"
  | "one_files"
  | "google_drive"
  | "generated";

/** Wire-safe compact handle sent in native ADK chat turns and persisted in history. */
export interface AgentMediaAttachment {
  fileId: string;
  name: string;
  mimeType: string;
  byteSize: number;
  lane: ChatAttachmentLane;
  source: ChatAttachmentSource;
  expiresAt?: number | null;
  promoted?: boolean;
  /** Session-only object URL for local image thumbnail previews; never sent over the wire. */
  previewUrl?: string;
  /** Canonical in-app pointer URI (e.g. `hussh://core/memory.md` or `hussh://wiki/<pageId>`). */
  referenceUri?: string;
  /** Live in-app route for opening the referenced Core file or Personal Wiki page. */
  referenceHref?: string;
  /** Client-side Markdown snapshot used for local Puppy One turns and instant preview. */
  inlineText?: string;
}

export interface PendingChatAttachment {
  localId: string;
  fileId?: string;
  name: string;
  mimeType: string;
  byteSize: number;
  lane: ChatAttachmentLane;
  source: ChatAttachmentSource;
  status: "optimizing" | "waking" | "uploading" | "ready" | "error";
  progress: number;
  error?: string;
  previewUrl?: string;
  expiresAt?: number | null;
  promoted?: boolean;
  promoting?: boolean;
  file?: File;
  referenceUri?: string;
  referenceHref?: string;
  inlineText?: string;
}

export function isHusshReferenceAttachment(
  attachment: Pick<AgentMediaAttachment | PendingChatAttachment, "fileId" | "referenceUri">,
): boolean {
  const uri = attachment.referenceUri ?? attachment.fileId ?? "";
  return uri.startsWith("hussh://core/") || uri.startsWith("hussh://wiki/");
}

export function resolveHusshReferenceHref(
  attachment: Pick<
    AgentMediaAttachment | PendingChatAttachment,
    "fileId" | "referenceUri" | "referenceHref"
  >,
): string | null {
  if (attachment.referenceHref && attachment.referenceHref.startsWith("/")) {
    return attachment.referenceHref;
  }
  const uri = attachment.referenceUri ?? attachment.fileId ?? "";
  if (uri.startsWith("hussh://core/")) {
    const docId = uri.slice("hussh://core/".length).trim();
    return docId ? `/one/files?folder=personal-wiki&doc=${encodeURIComponent(docId)}` : null;
  }
  if (uri.startsWith("hussh://wiki/")) {
    const pageId = uri.slice("hussh://wiki/".length).trim();
    return pageId ? `/one/files?folder=personal-wiki&page=${encodeURIComponent(pageId)}` : null;
  }
  return null;
}

export function formatInlineReferenceContext(
  attachments: readonly Pick<
    AgentMediaAttachment,
    "fileId" | "name" | "referenceUri" | "inlineText"
  >[],
  maxTotalChars: number = 6000,
): string {
  const refs = attachments.filter(
    (item) => isHusshReferenceAttachment(item) || Boolean(item.inlineText?.trim()),
  );
  if (refs.length === 0) return "";
  const perRefBudget = Math.max(600, Math.floor(maxTotalChars / refs.length));
  return refs
    .map((item) => {
      const uri = item.referenceUri ?? item.fileId;
      const body = (item.inlineText ?? "").trim();
      const clipped =
        body.length > perRefBudget ? `${body.slice(0, perRefBudget)}\n...[truncated]` : body;
      return clipped
        ? `--- Referenced Personal Wiki: ${item.name} (${uri}) ---\n${clipped}`
        : `--- Referenced Personal Wiki: ${item.name} (${uri}) ---`;
    })
    .join("\n\n");
}

export function buildPuppyTurnPromptWithAttachments(
  message: string,
  attachments: readonly Pick<
    AgentMediaAttachment,
    "fileId" | "name" | "referenceUri" | "inlineText"
  >[] = [],
): string {
  const trimmed = message.trim();
  const context = formatInlineReferenceContext(attachments);
  if (!context) return trimmed;
  if (!trimmed) {
    return `Review the attached Personal Wiki reference:\n\n${context}`;
  }
  return `${trimmed}\n\n${context}`;
}

export function shouldDismissVirtualKeyboardOnSubmit(): boolean {
  if (Capacitor.isNativePlatform()) return true;
  if (typeof window === "undefined") return false;
  if (window.innerWidth > 0 && window.innerWidth < 768) return true;
  if (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches
  ) {
    return true;
  }
  return false;
}

export function dismissVirtualKeyboardOnSubmit(field?: HTMLElement | null): void {
  if (!shouldDismissVirtualKeyboardOnSubmit()) return;
  field?.blur();
  if (
    typeof document !== "undefined" &&
    document.activeElement instanceof HTMLElement &&
    document.activeElement !== field &&
    (document.activeElement.tagName === "TEXTAREA" ||
      document.activeElement.tagName === "INPUT" ||
      document.activeElement.isContentEditable)
  ) {
    document.activeElement.blur();
  }
  if (Capacitor.isNativePlatform()) {
    void import("@capacitor/keyboard")
      .then((mod) => mod.Keyboard.hide())
      .catch(() => undefined);
  }
}

const BLOCKED_EXTENSIONS = new Set([
  ".exe",
  ".dll",
  ".msi",
  ".dmg",
  ".pkg",
  ".app",
  ".bat",
  ".cmd",
  ".com",
  ".scr",
  ".pif",
  ".vbs",
  ".ps1",
  ".elf",
  ".so",
  ".dylib",
]);

const WORKSPACE_EXTENSIONS = new Set([
  ".csv",
  ".tsv",
  ".xlsx",
  ".xls",
  ".json",
  ".jsonl",
  ".md",
  ".markdown",
  ".txt",
  ".yaml",
  ".yml",
  ".xml",
  ".html",
  ".docx",
  ".pptx",
  ".zip",
  ".py",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".sql",
  ".sh",
  ".swift",
  ".kt",
  ".go",
  ".rs",
  ".java",
  ".log",
]);

function extensionOf(filename: string): string {
  const lower = filename.trim().toLowerCase();
  const dot = lower.lastIndexOf(".");
  return dot > 0 ? lower.slice(dot) : "";
}

const MIME_TO_DEFAULT_EXTENSION: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "image/svg+xml": ".svg",
  "application/pdf": ".pdf",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/mp4": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/ogg": ".ogg",
  "text/csv": ".csv",
  "text/tab-separated-values": ".tsv",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/html": ".html",
  "application/json": ".json",
  "application/xml": ".xml",
  "text/xml": ".xml",
  "application/zip": ".zip",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.ms-excel": ".xls",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
};

const NON_UNIVERSAL_RASTER_IMAGE_MIMES = new Set([
  "image/heic",
  "image/heif",
  "image/bmp",
  "image/x-ms-bmp",
  "image/tiff",
  "image/avif",
]);

export function normalizeClientMimeType(mimeType: string | undefined, filename: string): string {
  const raw = (mimeType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (raw && raw !== "application/octet-stream") return raw;
  const ext = extensionOf(filename);
  const map: Record<string, string> = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".heic": "image/heic",
    ".heif": "image/heif",
    ".bmp": "image/bmp",
    ".tif": "image/tiff",
    ".tiff": "image/tiff",
    ".avif": "image/avif",
    ".svg": "image/svg+xml",
    ".pdf": "application/pdf",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".flac": "audio/flac",
    ".ogg": "audio/ogg",
    ".csv": "text/csv",
    ".tsv": "text/tab-separated-values",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".xls": "application/vnd.ms-excel",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".json": "application/json",
    ".jsonl": "application/json",
    ".md": "text/markdown",
    ".markdown": "text/markdown",
    ".txt": "text/plain",
    ".log": "text/plain",
    ".html": "text/html",
    ".xml": "application/xml",
    ".sql": "text/x-sql",
    ".sh": "text/x-shellscript",
    ".js": "text/javascript",
    ".jsx": "text/javascript",
    ".swift": "text/x-swift",
    ".kt": "text/x-kotlin",
    ".go": "text/x-go",
    ".rs": "text/x-rust",
    ".java": "text/x-java-source",
    ".zip": "application/zip",
    ".yaml": "application/yaml",
    ".yml": "application/yaml",
    ".py": "text/x-python",
    ".ts": "application/typescript",
    ".tsx": "application/typescript",
  };
  return (map[ext] ?? raw) || "application/octet-stream";
}

export function classifyClientAttachmentLane(
  mimeType: string | undefined,
  filename: string,
): ChatAttachmentLane | null {
  const ext = extensionOf(filename);
  if (BLOCKED_EXTENSIONS.has(ext)) return null;
  const mime = normalizeClientMimeType(mimeType, filename);
  if (mime === "image/svg+xml" || ext === ".svg") {
    return "workspace";
  }
  if (mime.startsWith("image/") || mime.startsWith("audio/") || mime === "application/pdf") {
    return "perception";
  }
  if (
    mime.startsWith("text/") ||
    WORKSPACE_EXTENSIONS.has(ext) ||
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/zip" ||
    mime === "application/x-zip-compressed" ||
    mime === "application/vnd.ms-excel" ||
    mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
    mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    mime === "application/vnd.openxmlformats-officedocument.presentationml.presentation"
  ) {
    return "workspace";
  }
  return null;
}

export function formatAttachmentSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${Math.max(1, bytes)} B`;
}

export function validateIncomingChatFiles(
  incoming: readonly File[],
  existing: readonly { byteSize: number }[],
): { accepted: File[]; rejected: Array<{ name: string; reason: string }> } {
  const accepted: File[] = [];
  const rejected: Array<{ name: string; reason: string }> = [];
  let totalCount = existing.length;
  let totalBytes = existing.reduce((sum, item) => sum + item.byteSize, 0);

  for (const file of incoming) {
    if (totalCount >= MAX_CHAT_ATTACHMENTS) {
      rejected.push({
        name: file.name,
        reason: `Up to ${MAX_CHAT_ATTACHMENTS} files can be attached per message.`,
      });
      continue;
    }
    if (file.size <= 0) {
      rejected.push({ name: file.name, reason: "Empty files cannot be attached." });
      continue;
    }
    if (file.size > MAX_CHAT_ATTACHMENT_BYTES) {
      rejected.push({ name: file.name, reason: "Exceeds the 50 MB per-file limit." });
      continue;
    }
    if (!classifyClientAttachmentLane(file.type, file.name)) {
      rejected.push({ name: file.name, reason: "Unsupported file type." });
      continue;
    }
    if (totalBytes + file.size > MAX_CHAT_TURN_BYTES) {
      rejected.push({ name: file.name, reason: "Exceeds the 100 MB per-message total limit." });
      continue;
    }
    accepted.push(file);
    totalCount += 1;
    totalBytes += file.size;
  }
  return { accepted, rejected };
}

/**
 * Auto-optimize oversized phone photos on-device (max 2048px, JPEG 0.86) so
 * cellular uploads stay responsive while preserving crisp OCR and visual detail.
 */
export async function optimizeMobilePhotoIfNeeded(file: File): Promise<File> {
  const resolvedMime = normalizeClientMimeType(file.type, file.name);
  let normalizedFile = file;
  // Synthesize missing filename extension (common on Android DocumentsUI content:// URIs)
  // and hydrate empty file.type so staging and workspace format detection succeed.
  const currentExt = extensionOf(file.name);
  const inferredExt = !currentExt ? MIME_TO_DEFAULT_EXTENSION[resolvedMime] : undefined;
  if (inferredExt || (!file.type && resolvedMime !== "application/octet-stream")) {
    const nextName = inferredExt ? `${file.name || "attachment"}${inferredExt}` : file.name;
    normalizedFile = new File([file], nextName, {
      type: resolvedMime,
      lastModified: file.lastModified,
    });
  }

  const requiresFormatTranscode = NON_UNIVERSAL_RASTER_IMAGE_MIMES.has(resolvedMime);
  if (
    typeof window === "undefined" ||
    typeof document === "undefined" ||
    !resolvedMime.startsWith("image/") ||
    resolvedMime === "image/gif" ||
    resolvedMime === "image/svg+xml" ||
    (!requiresFormatTranscode && normalizedFile.size < MOBILE_PHOTO_OPTIMIZE_THRESHOLD_BYTES)
  ) {
    return normalizedFile;
  }
  try {
    const bitmap =
      typeof createImageBitmap === "function" ? await createImageBitmap(normalizedFile) : null;
    if (!bitmap) return normalizedFile;
    const { width, height } = bitmap;
    const scale = Math.min(1, MOBILE_PHOTO_MAX_DIMENSION / Math.max(width, height));
    const targetW = Math.max(1, Math.round(width * scale));
    const targetH = Math.max(1, Math.round(height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      bitmap.close?.();
      return normalizedFile;
    }
    ctx.drawImage(bitmap, 0, 0, targetW, targetH);
    bitmap.close?.();
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", 0.86),
    );
    if (!blob || (!requiresFormatTranscode && blob.size >= normalizedFile.size)) {
      return normalizedFile;
    }
    const baseName = normalizedFile.name.replace(/\.[^.]+$/, "") || "photo";
    return new File([blob], `${baseName}.jpg`, {
      type: "image/jpeg",
      lastModified: normalizedFile.lastModified,
    });
  } catch {
    return normalizedFile;
  }
}

export type WireAgentMediaAttachment = Omit<
  AgentMediaAttachment,
  "previewUrl" | "referenceHref" | "inlineText"
> & {
  inlineSnapshot?: string;
};

export function stripAttachmentPreviewUrls(
  attachments: readonly AgentMediaAttachment[],
): WireAgentMediaAttachment[] {
  return attachments.map(
    ({
      previewUrl: _preview,
      referenceHref: _referenceHref,
      inlineText,
      referenceUri,
      ...wire
    }) => {
      const isRef = isHusshReferenceAttachment({
        fileId: wire.fileId,
        referenceUri,
      });
      if (!isRef) {
        return wire;
      }
      const resolvedUri = referenceUri ?? wire.fileId;
      const cleanSnapshot =
        typeof inlineText === "string" && inlineText.length > 0
          ? inlineText.replace(/\0/g, "").slice(0, 64_000)
          : undefined;
      return {
        ...wire,
        fileId: resolvedUri,
        referenceUri: resolvedUri,
        ...(cleanSnapshot ? { inlineSnapshot: cleanSnapshot } : {}),
      };
    },
  );
}

function podStagingRequest(
  path: string,
  init: RequestInit,
  onWaking?: () => void,
): Promise<Response> {
  return sendWhileAgentWakes(
    () => ApiService.ownerPodRequest(path, init),
    {
      signal: init.signal,
      isOwnerAgent: async () => !(init.signal?.aborted ?? false),
      isAlreadyAwake: () => isAgentKnownAwake(),
      onWaking: () => onWaking?.(),
    },
  );
}

export function humanizeAttachmentError(error: unknown): string {
  const raw =
    error instanceof Error && typeof error.message === "string"
      ? error.message.trim()
      : "";
  if (!raw) return "Couldn't attach right now. Tap Retry.";
  if (raw === "POD_DEVICE_OFFLINE") {
    return "You appear offline. Reconnect and tap Retry.";
  }
  if (
    raw === "POD_WAKE_TIMEOUT" ||
    raw === "POD_NOT_REACHED" ||
    raw.startsWith("POD_CHALLENGE_REFUSED:") ||
    raw.startsWith("POD_ADMISSION_REFUSED:")
  ) {
    return "One is still waking up. Tap Retry in a moment.";
  }
  if (raw === "PRIVATE_AGENT_SIGN_IN_REQUIRED" || raw === "POD_OWNER_CHANGED") {
    return "Sign in again to attach files.";
  }
  if (raw === "POD_VAULT_SESSION_CHANGED") {
    return "Unlock your Vault and tap Retry.";
  }
  if (/^[A-Z][A-Z0-9_:-]{3,}$/.test(raw)) {
    return "Couldn't attach right now. Tap Retry.";
  }
  return raw;
}

export async function uploadStagedChatAttachment(input: {
  file: File;
  threadId?: string | null;
  source: ChatAttachmentSource;
  onProgress?: (percent: number) => void;
  onWaking?: () => void;
  signal?: AbortSignal;
}): Promise<AgentMediaAttachment> {
  const { file, threadId, source, onProgress, onWaking, signal } = input;
  const mimeType = normalizeClientMimeType(file.type, file.name);
  const lane = classifyClientAttachmentLane(mimeType, file.name);
  if (!lane) {
    throw new Error("Unsupported attachment file type.");
  }
  const requestId = `chat-att-${crypto.randomUUID()}`;
  onProgress?.(5);

  const createResponse = await podStagingRequest(
    "files/chat-staging/create",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: file.name,
        mimeType,
        size: file.size,
        requestId,
        threadId: threadId ?? "",
        source,
      }),
      signal,
    },
    onWaking,
  );
  if (!createResponse.ok) {
    const err = (await createResponse.json().catch(() => null)) as {
      detail?: { code?: string };
    } | null;
    throw new Error(humanizeAttachmentError(new Error(err?.detail?.code ?? "Unable to start encrypted upload.")));
  }
  const created = (await createResponse.json()) as {
    id: string;
    name: string;
    size: number;
    chunkBytes?: number;
    chatStaging?: { lane?: ChatAttachmentLane; expiresAt?: number | null; promoted?: boolean };
  };

  const chunkBytes = created.chunkBytes && created.chunkBytes > 0 ? created.chunkBytes : CHAT_STAGING_CHUNK_BYTES;
  const totalChunks = Math.max(1, Math.ceil(file.size / chunkBytes));
  for (let index = 0; index < totalChunks; index += 1) {
    if (signal?.aborted) throw new DOMException("Upload cancelled", "AbortError");
    const start = index * chunkBytes;
    const slice = file.slice(start, Math.min(file.size, start + chunkBytes));
    const chunkResponse = await podStagingRequest(
      `files/chat-staging/chunk?file_id=${encodeURIComponent(created.id)}&index=${index}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: slice,
        signal,
      },
      onWaking,
    );
    if (!chunkResponse.ok) {
      throw new Error("Encrypted chunk upload failed. Tap Retry.");
    }
    const pct = Math.min(95, Math.round(10 + ((index + 1) / totalChunks) * 85));
    onProgress?.(pct);
  }

  const completeResponse = await podStagingRequest(
    "files/chat-staging/complete",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ file_id: created.id }),
      signal,
    },
    onWaking,
  );
  if (!completeResponse.ok) {
    throw new Error("Could not finalize encrypted attachment. Tap Retry.");
  }
  const completed = (await completeResponse.json()) as {
    id: string;
    name: string;
    size: number;
    chatStaging?: {
      mimeType?: string;
      lane?: ChatAttachmentLane;
      expiresAt?: number | null;
      promoted?: boolean;
    };
  };
  onProgress?.(100);
  return {
    fileId: completed.id,
    name: completed.name,
    mimeType: completed.chatStaging?.mimeType ?? mimeType,
    byteSize: completed.size,
    lane: completed.chatStaging?.lane ?? lane,
    source,
    expiresAt: completed.chatStaging?.expiresAt ?? null,
    promoted: Boolean(completed.chatStaging?.promoted),
  };
}

export async function promoteChatAttachmentToFiles(input: {
  fileId: string;
  targetParent?: string;
  threadId?: string | null;
  messageId?: string | null;
}): Promise<{ fileId: string; promoted: boolean; alreadyPromoted: boolean }> {
  const response = await podStagingRequest("files/chat-staging/promote", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      fileId: input.fileId,
      targetParent: input.targetParent ?? "root",
      threadId: input.threadId ?? "",
      messageId: input.messageId ?? "",
    }),
  });
  if (!response.ok) {
    throw new Error("Unable to save file to One Files.");
  }
  const payload = (await response.json()) as {
    id?: string;
    promoted?: boolean;
    alreadyPromoted?: boolean;
  };
  return {
    fileId: payload.id ?? input.fileId,
    promoted: payload.promoted !== false,
    alreadyPromoted: Boolean(payload.alreadyPromoted),
  };
}

export async function unpromoteChatAttachmentFromFiles(input: {
  fileId: string;
}): Promise<{ fileId: string; promoted: boolean; alreadyUnpromoted: boolean }> {
  const response = await podStagingRequest("files/chat-staging/unpromote", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      fileId: input.fileId,
    }),
  });
  if (!response.ok) {
    throw new Error("Unable to remove file from One Files.");
  }
  const payload = (await response.json()) as {
    id?: string;
    promoted?: boolean;
    alreadyUnpromoted?: boolean;
  };
  return {
    fileId: payload.id ?? input.fileId,
    promoted: Boolean(payload.promoted),
    alreadyUnpromoted: Boolean(payload.alreadyUnpromoted),
  };
}

export async function fetchChatAttachmentBytes(input: {
  fileId: string;
  signal?: AbortSignal;
}): Promise<{ bytes: Uint8Array; mimeType: string }> {
  const response = await podStagingRequest(
    `files/chat-staging/content?file_id=${encodeURIComponent(input.fileId)}&download=false`,
    { method: "GET", cache: "no-store", signal: input.signal },
  );
  if (!response.ok) {
    throw new Error("Unable to load encrypted file preview.");
  }
  const mimeType =
    response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ||
    "application/octet-stream";
  const buffer = await response.arrayBuffer();
  return { bytes: new Uint8Array(buffer), mimeType };
}

export async function downloadChatAttachment(input: {
  fileId: string;
  fileName: string;
  download?: boolean;
}): Promise<void> {
  const response = await podStagingRequest(
    `files/chat-staging/content?file_id=${encodeURIComponent(input.fileId)}&download=${input.download === false ? "false" : "true"}`,
    { method: "GET", cache: "no-store" },
  );
  if (!response.ok) {
    throw new Error("Unable to download encrypted file.");
  }
  if (Capacitor.isNativePlatform()) {
    const mimeType =
      response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ||
      normalizeClientMimeType(undefined, input.fileName);
    const bytes = new Uint8Array(await response.arrayBuffer());
    await openBytesInSystemViewer({
      bytes,
      fileName: input.fileName || "attachment",
      mimeType,
    });
    return;
  }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  try {
    if (input.download === false) {
      window.open(url, "_blank", "noopener,noreferrer");
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      return;
    }
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = input.fileName || "attachment";
    anchor.rel = "noopener";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  } catch {
    URL.revokeObjectURL(url);
  }
}

export function parseDeliverableA2uiIntent(
  intent: string,
): { action: "download" | "preview" | "save_to_files"; fileId: string } | null {
  const match = /^deliverable\.(download|preview|save_to_files):([a-f0-9]{32})$/.exec(
    intent.trim(),
  );
  if (!match) return null;
  return {
    action: match[1] as "download" | "preview" | "save_to_files",
    fileId: match[2]!,
  };
}
