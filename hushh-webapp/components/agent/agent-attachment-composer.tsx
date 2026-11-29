// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Image from "next/image";
import { Capacitor } from "@capacitor/core";
import { morphyToast as toast } from "@/lib/morphy-ux/morphy";

import {
  AlertCircle,
  AudioLines,
  CameraIcon as Camera,
  Check,
  Cloud,
  FileText,
  FileUp,
  FolderLock,
  Image as ImageIcon,
  Loader2,
  Plus,
  X,
} from "@/components/icons";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  classifyClientAttachmentLane,
  formatAttachmentSize,
  MAX_CHAT_ATTACHMENTS,
  normalizeClientMimeType,
  type AgentMediaAttachment,
  type ChatAttachmentSource,
  type PendingChatAttachment,
} from "@/lib/agent/chat-attachments";
import { FilesService, type FileEntry } from "@/lib/files/service";
import { cn } from "@/lib/utils";

const ACCEPTED_DEVICE_FILES = [
  "image/*",
  "audio/*",
  "application/pdf",
  ".csv",
  ".tsv",
  ".xlsx",
  ".xls",
  ".docx",
  ".pptx",
  ".json",
  ".jsonl",
  ".md",
  ".markdown",
  ".txt",
  ".yaml",
  ".yml",
  ".xml",
  ".zip",
  ".py",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".sql",
].join(",");

async function captureNativePhoto(source: "camera" | "photos"): Promise<File | null> {
  if (!Capacitor.isNativePlatform()) return null;
  try {
    const { Camera: CapCamera, CameraResultType, CameraSource } = await import(
      "@capacitor/camera"
    );
    const photo = await CapCamera.getPhoto({
      quality: 86,
      allowEditing: false,
      resultType: CameraResultType.DataUrl,
      source: source === "camera" ? CameraSource.Camera : CameraSource.Photos,
    });
    if (!photo.dataUrl) return null;
    const match = /^data:([^;,]+)?;base64,(.+)$/i.exec(photo.dataUrl);
    if (!match) return null;
    const ext = photo.format && /^[a-z0-9]+$/i.test(photo.format) ? photo.format.toLowerCase() : "jpg";
    const mime = match[1] || `image/${ext === "jpg" ? "jpeg" : ext}`;
    const binary = atob(match[2] ?? "");
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    const blob = new Blob([bytes], { type: mime });
    return new File([blob], `one-${source}-${Date.now()}.${ext}`, { type: mime });
  } catch (error) {
    const message = error instanceof Error ? error.message.toLowerCase() : "";
    if (message.includes("cancel")) return null;
    throw error;
  }
}

export function AgentAttachmentLeadingControls({
  disabled,
  showQuickCamera,
  vaultUnlocked,
  attachmentCount,
  onSelectLocalFiles,
  onSelectOneFile,
  onOpenGoogleDrive,
  onRequireVault,
}: {
  disabled?: boolean;
  /** Shown beside + on mobile while the composer is empty; collapses as soon as typing starts. */
  showQuickCamera: boolean;
  vaultUnlocked: boolean;
  attachmentCount: number;
  onSelectLocalFiles: (files: File[], source: ChatAttachmentSource) => void;
  onSelectOneFile: (attachment: AgentMediaAttachment) => void;
  onOpenGoogleDrive?: () => void;
  onRequireVault?: () => void;
}) {
  const [sheetOpen, setSheetOpen] = useState(false);
  const [oneFilesView, setOneFilesView] = useState(false);
  const [oneFilesLoading, setOneFilesLoading] = useState(false);
  const [oneFilesEntries, setOneFilesEntries] = useState<FileEntry[]>([]);
  const [oneFilesError, setOneFilesError] = useState<string | null>(null);

  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const photosInputRef = useRef<HTMLInputElement | null>(null);
  const deviceFileInputRef = useRef<HTMLInputElement | null>(null);

  const atLimit = attachmentCount >= MAX_CHAT_ATTACHMENTS;

  const ensureUnlocked = useCallback((): boolean => {
    if (vaultUnlocked) return true;
    setSheetOpen(false);
    onRequireVault?.();
    toast.info("Unlock your Vault to attach encrypted files to One.");
    return false;
  }, [vaultUnlocked, onRequireVault]);

  const triggerCamera = useCallback(async () => {
    if (disabled || atLimit || !ensureUnlocked()) return;
    setSheetOpen(false);
    if (Capacitor.isNativePlatform()) {
      try {
        const file = await captureNativePhoto("camera");
        if (file) onSelectLocalFiles([file], "camera");
      } catch {
        toast.error("Could not open Camera. Check camera permissions in Settings.");
      }
      return;
    }
    cameraInputRef.current?.click();
  }, [disabled, atLimit, ensureUnlocked, onSelectLocalFiles]);

  const triggerPhotos = useCallback(async () => {
    if (disabled || atLimit || !ensureUnlocked()) return;
    setSheetOpen(false);
    if (Capacitor.isNativePlatform()) {
      try {
        const file = await captureNativePhoto("photos");
        if (file) onSelectLocalFiles([file], "photos");
      } catch {
        toast.error("Could not open Photos. Check photo library permissions in Settings.");
      }
      return;
    }
    photosInputRef.current?.click();
  }, [disabled, atLimit, ensureUnlocked, onSelectLocalFiles]);

  const triggerDeviceFiles = useCallback(() => {
    if (disabled || atLimit || !ensureUnlocked()) return;
    setSheetOpen(false);
    deviceFileInputRef.current?.click();
  }, [disabled, atLimit, ensureUnlocked]);

  const openOneFilesBrowser = useCallback(async () => {
    if (disabled || atLimit || !ensureUnlocked()) return;
    setOneFilesView(true);
    setOneFilesLoading(true);
    setOneFilesError(null);
    try {
      const page = await FilesService.list("root");
      setOneFilesEntries(
        page.entries.filter((entry: FileEntry) => entry.kind === "file" && entry.state === "ready"),
      );
    } catch {
      setOneFilesError("Could not load your encrypted One Files library right now.");
      setOneFilesEntries([]);
    } finally {
      setOneFilesLoading(false);
    }
  }, [disabled, atLimit, ensureUnlocked]);

  useEffect(() => {
    if (!sheetOpen) {
      setOneFilesView(false);
      setOneFilesError(null);
    }
  }, [sheetOpen]);

  const handleFileInputChange = (
    event: React.ChangeEvent<HTMLInputElement>,
    source: ChatAttachmentSource,
  ) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (files.length > 0) {
      onSelectLocalFiles(files, source);
    }
  };

  return (
    <>
      <div className="flex shrink-0 items-center gap-0.5 pl-0.5">
        <button
          type="button"
          data-testid="agent-chat-attach-trigger"
          aria-label="Attach files or media"
          aria-haspopup="dialog"
          aria-expanded={sheetOpen}
          disabled={disabled}
          onClick={() => setSheetOpen(true)}
          className={cn(
            "inline-flex size-9 items-center justify-center rounded-full text-muted-foreground transition-colors",
            "hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/50",
            "disabled:cursor-not-allowed disabled:opacity-45",
          )}
        >
          <Plus className="size-[19px]" aria-hidden="true" />
        </button>

        {showQuickCamera ? (
          <button
            type="button"
            data-testid="agent-chat-quick-camera"
            aria-label="Take a photo"
            disabled={disabled || atLimit}
            onClick={() => void triggerCamera()}
            className={cn(
              "inline-flex size-9 items-center justify-center rounded-full text-muted-foreground transition-colors sm:hidden",
              "hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/50",
              "disabled:cursor-not-allowed disabled:opacity-45",
            )}
          >
            <Camera className="size-[18px]" aria-hidden="true" />
          </button>
        ) : null}
      </div>

      {/* Hidden native/web pickers */}
      <input
        ref={cameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => handleFileInputChange(event, "camera")}
      />
      <input
        ref={photosInputRef}
        type="file"
        accept="image/*"
        multiple
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => handleFileInputChange(event, "photos")}
      />
      <input
        ref={deviceFileInputRef}
        type="file"
        accept={ACCEPTED_DEVICE_FILES}
        multiple
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => handleFileInputChange(event, "device")}
      />

      <Sheet open={sheetOpen} onOpenChange={setSheetOpen}>
        <SheetContent
          side="bottom"
          data-testid="agent-chat-attach-sheet"
          className="mx-auto sm:max-w-lg rounded-t-[26px] border-t border-[color:var(--app-separator)] bg-[color:var(--app-surface-elevated,var(--background))]/95 px-4 pb-6 pt-3 backdrop-blur-xl"
        >
          <SheetHeader className="pb-2 text-left">
            <SheetTitle className="text-base font-semibold">
              {oneFilesView ? "Attach from One Files" : "Attach to One"}
            </SheetTitle>
            <SheetDescription className="text-xs text-muted-foreground">
              {oneFilesView
                ? "Encrypted files attach instantly without re-uploading."
                : `Up to ${MAX_CHAT_ATTACHMENTS} files (50 MB each, 100 MB per message). Encrypted in 90-day staging until saved.`}
            </SheetDescription>
          </SheetHeader>

          {oneFilesView ? (
            <div className="mt-2 space-y-2">
              <div className="flex items-center justify-between">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-8 px-2 text-xs"
                  onClick={() => setOneFilesView(false)}
                >
                  Back to sources
                </Button>
              </div>
              {oneFilesLoading ? (
                <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                  <span>Loading encrypted files…</span>
                </div>
              ) : oneFilesError ? (
                <p className="rounded-2xl border border-destructive/20 bg-destructive/[0.06] px-3 py-3 text-xs text-foreground">
                  {oneFilesError}
                </p>
              ) : oneFilesEntries.length === 0 ? (
                <p className="rounded-2xl bg-foreground/[0.04] px-3 py-6 text-center text-xs text-muted-foreground">
                  No ready files in your One Files root yet.
                </p>
              ) : (
                <div className="max-h-[42dvh] space-y-1.5 overflow-y-auto pr-1">
                  {oneFilesEntries.map((entry) => {
                    const mimeType = normalizeClientMimeType(undefined, entry.name);
                    const lane = classifyClientAttachmentLane(mimeType, entry.name);
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        disabled={!lane || atLimit}
                        onClick={() => {
                          if (!lane) return;
                          onSelectOneFile({
                            fileId: entry.id,
                            name: entry.name,
                            mimeType,
                            byteSize: Math.max(1, entry.size),
                            lane,
                            source: "one_files",
                            promoted: true,
                          });
                          setSheetOpen(false);
                        }}
                        className="flex w-full items-center gap-3 rounded-2xl border border-[color:var(--app-separator)] bg-foreground/[0.03] px-3 py-2.5 text-left transition-colors hover:bg-foreground/[0.06] disabled:opacity-45"
                      >
                        <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-sm font-medium text-foreground">
                            {entry.name}
                          </div>
                          <div className="text-[11px] text-muted-foreground">
                            {formatAttachmentSize(entry.size)} · Already saved in Files
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            <div className="mt-2 grid grid-cols-1 gap-1.5">
              <AttachSourceRow
                testId="attach-source-camera"
                icon={<Camera className="size-[18px]" aria-hidden="true" />}
                title="Camera"
                subtitle="Capture a document, whiteboard, or photo"
                disabled={atLimit}
                onClick={() => void triggerCamera()}
              />
              <AttachSourceRow
                testId="attach-source-photos"
                icon={<ImageIcon className="size-[18px]" aria-hidden="true" />}
                title="Photos"
                subtitle="Choose images from your library"
                disabled={atLimit}
                onClick={() => void triggerPhotos()}
              />
              <AttachSourceRow
                testId="attach-source-device"
                icon={<FileUp className="size-[18px]" aria-hidden="true" />}
                title="Device File"
                subtitle="PDF, audio, CSV, Excel, Markdown, code, or ZIP"
                disabled={atLimit}
                onClick={triggerDeviceFiles}
              />
              <AttachSourceRow
                testId="attach-source-one-files"
                icon={<FolderLock className="size-[18px]" aria-hidden="true" />}
                title="From One Files"
                subtitle="Attach directly from your encrypted Files library"
                disabled={atLimit}
                onClick={() => void openOneFilesBrowser()}
              />
              {onOpenGoogleDrive ? (
                <AttachSourceRow
                  testId="attach-source-google-drive"
                  icon={<Cloud className="size-[18px]" aria-hidden="true" />}
                  title="From Google Drive"
                  subtitle="Pick from your connected Google Drive accounts"
                  disabled={atLimit}
                  onClick={() => {
                    setSheetOpen(false);
                    onOpenGoogleDrive();
                  }}
                />
              ) : null}
            </div>
          )}
        </SheetContent>
      </Sheet>
    </>
  );
}

function AttachSourceRow({
  testId,
  icon,
  title,
  subtitle,
  disabled,
  onClick,
}: {
  testId: string;
  icon: React.ReactNode;
  title: string;
  subtitle: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex w-full items-center gap-3 rounded-2xl border border-transparent bg-foreground/[0.04] px-3.5 py-2.5 text-left transition-colors",
        "hover:border-[color:var(--app-separator)] hover:bg-foreground/[0.07]",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/50",
        "disabled:cursor-not-allowed disabled:opacity-45",
      )}
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-foreground/[0.06] text-foreground">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-foreground">{title}</span>
        <span className="block truncate text-xs text-muted-foreground">{subtitle}</span>
      </span>
    </button>
  );
}

function DraftAttachmentIcon({ mimeType, lane }: { mimeType: string; lane: string }) {
  if (mimeType.startsWith("audio/")) {
    return <AudioLines className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />;
  }
  if (mimeType.startsWith("image/")) {
    return <ImageIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />;
  }
  if (lane === "workspace") {
    return <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />;
  }
  return <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />;
}

export function AgentAttachmentDraftTray({
  attachments,
  onRemove,
  onRetry,
}: {
  attachments: readonly PendingChatAttachment[];
  onRemove: (localId: string) => void;
  onRetry?: (localId: string) => void;
}) {
  if (attachments.length === 0) return null;
  return (
    <div
      data-testid="agent-chat-attachment-tray"
      className="mb-2 flex flex-wrap items-center gap-2 px-1"
      aria-label="Attached files"
    >
      {attachments.map((item) => {
        const isBusy = item.status === "optimizing" || item.status === "uploading";
        const isError = item.status === "error";
        return (
          <div
            key={item.localId}
            data-testid="agent-chat-draft-attachment"
            data-attachment-status={item.status}
            data-attachment-lane={item.lane}
            className={cn(
              "relative flex max-w-[230px] items-center gap-2 overflow-hidden rounded-[16px] border px-2.5 py-1.5 text-xs",
              isError
                ? "border-destructive/35 bg-destructive/[0.08] text-foreground"
                : "border-[color:var(--app-separator)] bg-foreground/[0.045] text-foreground",
            )}
          >
            {item.previewUrl ? (
              <Image
                src={item.previewUrl}
                alt={item.name}
                width={32}
                height={32}
                unoptimized
                className="size-8 shrink-0 rounded-lg object-cover"
              />
            ) : (
              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-foreground/[0.06]">
                <DraftAttachmentIcon mimeType={item.mimeType} lane={item.lane} />
              </span>
            )}
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium">{item.name}</div>
              <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                {isBusy ? (
                  <>
                    <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                    <span>
                      {item.status === "optimizing"
                        ? "Optimizing…"
                        : `Encrypting ${item.progress}%`}
                    </span>
                  </>
                ) : isError ? (
                  <span className="inline-flex items-center gap-1 text-destructive">
                    <AlertCircle className="size-3 shrink-0" aria-hidden="true" />
                    <span className="truncate">{item.error ?? "Upload failed"}</span>
                  </span>
                ) : (
                  <>
                    <Check className="size-3 shrink-0 text-emerald-500" aria-hidden="true" />
                    <span className="truncate">
                      {formatAttachmentSize(item.byteSize)} ·{" "}
                      {item.promoted
                        ? "One Files"
                        : item.lane === "workspace"
                          ? "Workspace"
                          : item.mimeType === "application/pdf"
                            ? "PDF"
                            : "Media"}
                    </span>
                  </>
                )}
              </div>
            </div>
            {isError && onRetry ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 px-1.5 text-[11px]"
                onClick={() => onRetry(item.localId)}
              >
                Retry
              </Button>
            ) : null}
            <button
              type="button"
              aria-label={`Remove ${item.name}`}
              onClick={() => onRemove(item.localId)}
              className="inline-flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/[0.08] hover:text-foreground"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
            {isBusy ? (
              <span
                aria-hidden="true"
                className="absolute inset-x-0 bottom-0 h-0.5 bg-[color:var(--app-accent)]/75 transition-all"
                style={{ width: `${Math.max(8, item.progress)}%` }}
              />
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
