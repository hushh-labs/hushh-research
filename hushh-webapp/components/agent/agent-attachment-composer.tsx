// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import Image from "next/image";
import { Capacitor } from "@capacitor/core";
import { morphyToast as toast } from "@/lib/morphy-ux/morphy";

import { ConnectorBrandMark, type ConnectorBrand } from "@/components/agent/connector-brand-mark";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import {
  AlertCircle,
  ArrowLeftIcon as ArrowLeft,
  AudioLines,
  CameraIcon as Camera,
  CaretRightIcon as ChevronRight,
  Check,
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
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { useIsMobile } from "@/hooks/use-mobile";
import {
  classifyClientAttachmentLane,
  formatAttachmentSize,
  MAX_CHAT_ATTACHMENTS,
  normalizeClientMimeType,
  type AgentMediaAttachment,
  type ChatAttachmentSource,
  type PendingChatAttachment,
} from "@/lib/agent/chat-attachments";
import { nativeDock } from "@/lib/capacitor/native-dock";
import { FilesService, type FileEntry } from "@/lib/files/service";
import { MaterialRipple } from "@/lib/morphy-ux/material-ripple";
import { cn } from "@/lib/utils";

export type NativeAttachRequest = {
  seq: number;
  kind: "menu" | "camera" | "photos" | "files" | "one-files";
};

const ACCEPTED_DEVICE_FILES = [
  "image/*",
  "audio/*",
  "application/pdf",
  "text/plain",
  "text/markdown",
  "text/csv",
  "text/tab-separated-values",
  "application/json",
  "application/zip",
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

function isUserPickerCancel(error: unknown): boolean {
  const message = error instanceof Error ? error.message.toLowerCase() : String(error ?? "").toLowerCase();
  return (
    message.includes("cancel") ||
    message.includes("dismiss") ||
    message.includes("no image picked") ||
    message.includes("user denied") === false && message.includes("aborted")
  );
}

function dataUrlToFile(dataUrl: string, format: string | undefined, prefix: string): File | null {
  const match = /^data:([^;,]+)?;base64,(.+)$/i.exec(dataUrl);
  if (!match) return null;
  const ext = format && /^[a-z0-9]+$/i.test(format) ? format.toLowerCase() : "jpg";
  const mime = match[1] || `image/${ext === "jpg" ? "jpeg" : ext}`;
  const binary = atob(match[2] ?? "");
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  const blob = new Blob([bytes], { type: mime });
  return new File([blob], `${prefix}-${Date.now()}.${ext}`, { type: mime });
}

async function webPathToFile(
  webPath: string,
  options: { name?: string; mimeType?: string; format?: string; prefix: string; index?: number },
): Promise<File | null> {
  const response = await fetch(webPath);
  if (!response.ok) return null;
  const blob = await response.blob();
  const ext =
    options.format && /^[a-z0-9]+$/i.test(options.format)
      ? options.format.toLowerCase()
      : "jpg";
  const fallbackName =
    typeof options.index === "number"
      ? `${options.prefix}-${Date.now()}-${options.index + 1}.${ext}`
      : `${options.prefix}-${Date.now()}.${ext}`;
  const fileName = options.name?.trim() ? options.name.trim() : fallbackName;
  const mime = normalizeClientMimeType(
    options.mimeType || blob.type || `image/${ext === "jpg" ? "jpeg" : ext}`,
    fileName,
  );
  return new File([blob], fileName, { type: mime });
}

async function captureNativeCameraPhoto(): Promise<File | null> {
  if (!Capacitor.isNativePlatform()) return null;
  try {
    const { Camera: CapCamera, CameraResultType, CameraSource } = await import(
      "@capacitor/camera"
    );
    const photo = await CapCamera.getPhoto({
      quality: 86,
      allowEditing: false,
      resultType: CameraResultType.Uri,
      source: CameraSource.Camera,
    });
    if (photo.webPath) {
      const fromUri = await webPathToFile(photo.webPath, {
        format: photo.format,
        prefix: "one-camera",
      });
      if (fromUri) return fromUri;
    }
    if (photo.dataUrl) {
      return dataUrlToFile(photo.dataUrl, photo.format, "one-camera");
    }
    return null;
  } catch (error) {
    if (isUserPickerCancel(error)) return null;
    throw error;
  }
}

async function captureNativePhotos(limit: number): Promise<File[]> {
  if (!Capacitor.isNativePlatform()) return [];
  try {
    const { Camera: CapCamera, CameraResultType, CameraSource } = await import(
      "@capacitor/camera"
    );
    if (typeof CapCamera.pickImages === "function") {
      const result = await CapCamera.pickImages({
        quality: 86,
        limit: Math.max(1, limit),
      });
      const selected = (result?.photos ?? []).slice(0, Math.max(1, limit));
      const converted = await Promise.all(
        selected.map((item, index) =>
          item.webPath
            ? webPathToFile(item.webPath, {
                format: item.format,
                prefix: "one-photo",
                index,
              })
            : Promise.resolve(null),
        ),
      );
      return converted.filter((file): file is File => file !== null);
    }
    const single = await CapCamera.getPhoto({
      quality: 86,
      allowEditing: false,
      resultType: CameraResultType.Uri,
      source: CameraSource.Photos,
    });
    if (single.webPath) {
      const file = await webPathToFile(single.webPath, {
        format: single.format,
        prefix: "one-photo",
      });
      return file ? [file] : [];
    }
    if (single.dataUrl) {
      const file = dataUrlToFile(single.dataUrl, single.format, "one-photo");
      return file ? [file] : [];
    }
    return [];
  } catch (error) {
    if (isUserPickerCancel(error)) return [];
    throw error;
  }
}

async function pickNativeIosFiles(limit: number): Promise<File[] | null> {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== "ios") return null;
  try {
    const result = await nativeDock.pickFiles({ limit: Math.max(1, limit) });
    const entries = Array.isArray(result?.files) ? result.files.slice(0, Math.max(1, limit)) : [];
    if (entries.length === 0) return [];
    const converted = await Promise.all(
      entries.map((entry, index) =>
        entry.webPath
          ? webPathToFile(entry.webPath, {
              name: entry.name,
              mimeType: entry.mimeType,
              prefix: "one-file",
              index,
            })
          : Promise.resolve(null),
      ),
    );
    return converted.filter((file): file is File => file !== null);
  } catch (error) {
    if (isUserPickerCancel(error)) return [];
    return null;
  }
}

export function AgentAttachmentLeadingControls({
  disabled,
  vaultUnlocked,
  attachmentCount,
  openSignal,
  nativeAttachRequest,
  hideTrigger = false,
  onSelectLocalFiles,
  onSelectOneFile,
  onRequireVault,
}: {
  disabled?: boolean;
  vaultUnlocked: boolean;
  attachmentCount: number;
  openSignal?: number;
  nativeAttachRequest?: NativeAttachRequest | null;
  hideTrigger?: boolean;
  onSelectLocalFiles: (files: File[], source: ChatAttachmentSource) => void;
  onSelectOneFile: (attachment: AgentMediaAttachment) => void;
  onRequireVault?: () => void;
}) {
  const isMobile = useIsMobile();
  const isNative = Capacitor.isNativePlatform();
  const isAndroidNative = isNative && Capacitor.getPlatform() === "android";
  const showCameraSource = isNative || isMobile;

  const [menuOpen, setMenuOpen] = useState(false);
  const [oneFilesView, setOneFilesView] = useState(false);
  const [oneFilesLoading, setOneFilesLoading] = useState(false);
  const [oneFilesEntries, setOneFilesEntries] = useState<FileEntry[]>([]);
  const [oneFilesError, setOneFilesError] = useState<string | null>(null);
  const handledOpenSignalRef = useRef(openSignal ?? 0);
  const handledAttachSeqRef = useRef(nativeAttachRequest?.seq ?? 0);

  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const photosInputRef = useRef<HTMLInputElement | null>(null);
  const deviceFileInputRef = useRef<HTMLInputElement | null>(null);

  const remainingSlots = Math.max(0, MAX_CHAT_ATTACHMENTS - attachmentCount);
  const atLimit = remainingSlots <= 0;

  const ensureUnlocked = useCallback((): boolean => {
    if (vaultUnlocked) return true;
    setMenuOpen(false);
    onRequireVault?.();
    toast.info("Unlock your Vault to attach encrypted files to One.");
    return false;
  }, [vaultUnlocked, onRequireVault]);

  const loadOneFilesEntries = useCallback(async () => {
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
  }, []);

  const triggerCamera = useCallback(async () => {
    if (disabled || atLimit || !ensureUnlocked()) return;
    setMenuOpen(false);
    if (Capacitor.isNativePlatform()) {
      try {
        const file = await captureNativeCameraPhoto();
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
    setMenuOpen(false);
    if (Capacitor.isNativePlatform()) {
      try {
        const files = await captureNativePhotos(remainingSlots);
        if (files.length > 0) onSelectLocalFiles(files, "photos");
      } catch {
        toast.error("Could not open Photos. Check photo library permissions in Settings.");
      }
      return;
    }
    photosInputRef.current?.click();
  }, [disabled, atLimit, ensureUnlocked, onSelectLocalFiles, remainingSlots]);

  const triggerDeviceFiles = useCallback(async () => {
    if (disabled || atLimit || !ensureUnlocked()) return;
    setMenuOpen(false);
    if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === "ios") {
      const picked = await pickNativeIosFiles(remainingSlots);
      if (picked !== null) {
        if (picked.length > 0) onSelectLocalFiles(picked, "device");
        return;
      }
    }
    deviceFileInputRef.current?.click();
  }, [disabled, atLimit, ensureUnlocked, onSelectLocalFiles, remainingSlots]);

  const openOneFilesBrowser = useCallback(async () => {
    if (disabled || atLimit || !ensureUnlocked()) return;
    await loadOneFilesEntries();
  }, [disabled, atLimit, ensureUnlocked, loadOneFilesEntries]);

  useEffect(() => {
    const nextSignal = openSignal ?? 0;
    if (nextSignal === handledOpenSignalRef.current) return;
    handledOpenSignalRef.current = nextSignal;
    if (nextSignal > 0 && !disabled) {
      setMenuOpen(true);
    }
  }, [disabled, openSignal]);

  useEffect(() => {
    if (!nativeAttachRequest) return;
    if (nativeAttachRequest.seq === handledAttachSeqRef.current) return;
    handledAttachSeqRef.current = nativeAttachRequest.seq;
    if (disabled) return;
    if (atLimit) {
      toast.error(`Up to ${MAX_CHAT_ATTACHMENTS} files can be attached per message.`);
      return;
    }
    switch (nativeAttachRequest.kind) {
      case "camera":
        void triggerCamera();
        break;
      case "photos":
        void triggerPhotos();
        break;
      case "files":
        void triggerDeviceFiles();
        break;
      case "one-files":
        if (!ensureUnlocked()) return;
        setMenuOpen(true);
        void loadOneFilesEntries();
        break;
      case "menu":
      default:
        setMenuOpen(true);
        break;
    }
  }, [
    atLimit,
    disabled,
    ensureUnlocked,
    loadOneFilesEntries,
    nativeAttachRequest,
    triggerCamera,
    triggerDeviceFiles,
    triggerPhotos,
  ]);

  useEffect(() => {
    if (!menuOpen) {
      setOneFilesView(false);
      setOneFilesError(null);
    }
  }, [menuOpen]);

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

  const triggerButton = (
    <ShellActionSurface
      type="button"
      data-testid="agent-chat-attach-trigger"
      aria-label="Attach files or media"
      aria-haspopup="dialog"
      aria-expanded={menuOpen}
      disabled={disabled}
      className={cn(
        "!border-0 !shadow-none size-11 shrink-0 rounded-full bg-foreground/[0.06] text-foreground/85 hover:bg-foreground/[0.10] hover:text-foreground dark:bg-white/[0.09] dark:text-white/90 dark:hover:bg-white/[0.14]",
        menuOpen && "bg-foreground/[0.11] text-foreground dark:bg-white/[0.16]",
        "disabled:cursor-not-allowed disabled:opacity-45",
      )}
    >
      <Plus
        className={cn(
          "size-5 transition-transform duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
          menuOpen && "rotate-45",
        )}
        aria-hidden="true"
      />
    </ShellActionSurface>
  );

  const menuBody = oneFilesView ? (
    <div className="space-y-2.5">
      <div className="flex items-center gap-2 border-b border-[color:var(--app-separator)] pb-2">
        <button
          type="button"
          onClick={() => setOneFilesView(false)}
          className="relative inline-flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-full text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/50"
          aria-label="Back to attachment sources"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          <MaterialRipple variant="none" effect="fade" disableHover />
        </button>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[14px] font-semibold leading-5 text-foreground">
            Attach from One Files
          </div>
          <div className="truncate text-[12px] leading-4 text-muted-foreground">
            Encrypted files attach without re-uploading
          </div>
        </div>
      </div>

      {oneFilesLoading ? (
        <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          <span>Loading encrypted files...</span>
        </div>
      ) : oneFilesError ? (
        <p className="rounded-[14px] border border-destructive/20 bg-destructive/[0.06] px-3 py-3 text-xs text-foreground">
          {oneFilesError}
        </p>
      ) : oneFilesEntries.length === 0 ? (
        <p className="rounded-[14px] bg-foreground/[0.04] px-3 py-6 text-center text-xs text-muted-foreground">
          No ready files in your One Files root yet.
        </p>
      ) : (
        <div
          data-ui-role="grouped-card"
          className="max-h-[42dvh] divide-y divide-[color:var(--app-separator)] overflow-y-auto rounded-[16px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)]"
        >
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
                  setMenuOpen(false);
                }}
                className="relative flex w-full items-center gap-3 overflow-hidden px-3 py-2.5 text-left transition-colors hover:bg-foreground/[0.045] active:enabled:duration-0 active:enabled:bg-foreground/[0.07] disabled:cursor-not-allowed disabled:opacity-45"
              >
                <span className="flex size-9 shrink-0 items-center justify-center rounded-[11px] bg-foreground/[0.055] text-foreground dark:bg-white/[0.08]">
                  <FileText className="size-[18px]" aria-hidden="true" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[14px] font-medium leading-5 text-foreground">
                    {entry.name}
                  </span>
                  <span className="block truncate text-[12px] leading-4 text-muted-foreground">
                    {formatAttachmentSize(entry.size)} in One Files
                  </span>
                </span>
                <MaterialRipple variant="none" effect="fade" disableHover />
              </button>
            );
          })}
        </div>
      )}
    </div>
  ) : (
    <div
      data-ui-role="grouped-card"
      className="divide-y divide-[color:var(--app-separator)] overflow-hidden rounded-[16px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)]"
    >
      {showCameraSource ? (
        <AttachSourceRow
          testId="attach-source-camera"
          icon={<Camera className="size-[18px]" aria-hidden="true" />}
          title="Camera"
          subtitle="Capture a document, whiteboard, or photo"
          disabled={atLimit}
          onClick={() => void triggerCamera()}
        />
      ) : null}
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
        title="Files"
        subtitle="PDF, audio, CSV, Excel, Markdown, code, or ZIP"
        disabled={atLimit}
        onClick={() => void triggerDeviceFiles()}
      />
      <AttachSourceRow
        testId="attach-source-one-files"
        icon={<FolderLock className="size-[18px]" aria-hidden="true" />}
        title="One Files"
        subtitle="Attach from your encrypted Files library"
        disabled={atLimit}
        hasSubmenu
        onClick={() => void openOneFilesBrowser()}
      />
    </div>
  );

  return (
    <div className={hideTrigger ? "contents" : "flex shrink-0 items-center"}>
      {isMobile ? (
        <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
          {hideTrigger ? null : <SheetTrigger asChild>{triggerButton}</SheetTrigger>}
          <SheetContent
            side="bottom"
            data-testid="agent-chat-attach-sheet"
            className="mx-auto rounded-t-[26px] border-t border-[color:var(--app-separator)] bg-[color:var(--app-surface-elevated,var(--background))]/95 px-4 pb-6 pt-3 backdrop-blur-xl sm:max-w-lg"
          >
            <SheetHeader className={cn("pb-2 text-left", oneFilesView && "sr-only")}>
              <SheetTitle className="text-base font-semibold">
                {oneFilesView ? "Attach from One Files" : "Attach to One"}
              </SheetTitle>
              <SheetDescription className="text-xs text-muted-foreground">
                {oneFilesView
                  ? "Encrypted files attach without re-uploading."
                  : `Up to ${MAX_CHAT_ATTACHMENTS} files (50 MB each, 100 MB per message).`}
              </SheetDescription>
            </SheetHeader>
            <div className="mt-1">{menuBody}</div>
          </SheetContent>
        </Sheet>
      ) : (
        <Popover open={menuOpen} onOpenChange={setMenuOpen}>
          {hideTrigger ? null : <PopoverTrigger asChild>{triggerButton}</PopoverTrigger>}
          <PopoverContent
            data-testid="agent-chat-attach-popover"
            side="top"
            align="start"
            sideOffset={10}
            className="w-80 rounded-[20px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] p-2 shadow-[var(--app-card-shadow-feature)]"
          >
            {menuBody}
          </PopoverContent>
        </Popover>
      )}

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
        accept={isAndroidNative ? "*/*" : ACCEPTED_DEVICE_FILES}
        multiple
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => handleFileInputChange(event, "device")}
      />
    </div>
  );
}

function AttachSourceRow({
  testId,
  icon,
  title,
  subtitle,
  disabled,
  hasSubmenu,
  onClick,
}: {
  testId: string;
  icon: ReactNode;
  title: string;
  subtitle: string;
  disabled?: boolean;
  hasSubmenu?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "relative flex w-full items-center gap-3 overflow-hidden px-3 py-2.5 text-left transition-colors",
        "hover:bg-foreground/[0.045] active:enabled:duration-0 active:enabled:bg-foreground/[0.075]",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-accent)]/50",
        "disabled:cursor-not-allowed disabled:opacity-45",
      )}
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-[11px] bg-foreground/[0.055] text-foreground dark:bg-white/[0.08]">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[14.5px] font-medium leading-5 text-foreground">
          {title}
        </span>
        <span className="block truncate text-[12px] leading-4 text-muted-foreground">
          {subtitle}
        </span>
      </span>
      {hasSubmenu ? (
        <ChevronRight className="size-4 shrink-0 text-muted-foreground/70" aria-hidden="true" />
      ) : null}
      <MaterialRipple variant="none" effect="fade" disableHover disabled={disabled} />
    </button>
  );
}

function DraftAttachmentIcon({ mimeType }: { mimeType: string }) {
  if (mimeType.startsWith("audio/")) {
    return <AudioLines className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />;
  }
  if (mimeType.startsWith("image/")) {
    return <ImageIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />;
  }
  return <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />;
}

export type ComposerAttachmentChipProps = {
  title: string;
  subtitle?: ReactNode;
  previewUrl?: string | null;
  brand?: ConnectorBrand;
  icon?: ReactNode;
  progress?: number | null;
  tone?: "default" | "error";
  action?: ReactNode;
  removeLabel: string;
  onRemove: () => void;
  ariaLabel?: string;
  testId?: string;
  status?: string;
  lane?: string;
  className?: string;
};

export function ComposerAttachmentChip({
  title,
  subtitle,
  previewUrl,
  brand,
  icon,
  progress,
  tone = "default",
  action,
  removeLabel,
  onRemove,
  ariaLabel,
  testId,
  status,
  lane,
  className,
}: ComposerAttachmentChipProps) {
  const isError = tone === "error";
  const showProgress = typeof progress === "number" && Number.isFinite(progress);

  return (
    <div
      data-testid={testId}
      data-attachment-status={status}
      data-attachment-lane={lane}
      aria-label={ariaLabel}
      className={cn(
        "relative flex max-w-[260px] min-w-0 items-center gap-2.5 overflow-hidden rounded-[14px] border px-2.5 py-1.5 text-xs shadow-[0_1px_2px_rgba(0,0,0,0.03)]",
        isError
          ? "border-destructive/35 bg-destructive/[0.08] text-foreground"
          : "border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] text-foreground",
        className,
      )}
    >
      {previewUrl ? (
        <Image
          src={previewUrl}
          alt={title}
          width={32}
          height={32}
          unoptimized
          className="size-8 shrink-0 rounded-[9px] object-cover"
        />
      ) : (
        <span className="flex size-8 shrink-0 items-center justify-center rounded-[9px] bg-foreground/[0.055] dark:bg-white/[0.08]">
          {brand ? (
            <ConnectorBrandMark brand={brand} size="sm" className="size-4" />
          ) : (
            icon ?? <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          )}
        </span>
      )}
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] font-medium leading-[17px] text-foreground">
          {title}
        </div>
        {subtitle ? (
          <div className="flex items-center gap-1.5 truncate text-[11px] leading-[15px] text-muted-foreground">
            {subtitle}
          </div>
        ) : null}
      </div>
      {action}
      <button
        type="button"
        aria-label={removeLabel}
        onClick={onRemove}
        className="relative inline-flex size-7 shrink-0 items-center justify-center overflow-hidden rounded-full text-muted-foreground transition-colors hover:bg-foreground/[0.08] hover:text-foreground active:duration-0 active:bg-foreground/[0.12]"
      >
        <X className="size-3.5" aria-hidden="true" />
        <MaterialRipple variant="none" effect="fade" disableHover />
      </button>
      {showProgress ? (
        <span
          aria-hidden="true"
          className="absolute inset-x-0 bottom-0 h-0.5 origin-left bg-[color:var(--app-accent)]/80 transition-transform"
          style={{ transform: `scaleX(${Math.max(0.08, Math.min(1, progress / 100))})` }}
        />
      ) : null}
    </div>
  );
}

export function AgentAttachmentDraftTray({
  attachments,
  onRemove,
  onRetry,
  onPromote,
}: {
  attachments: readonly PendingChatAttachment[];
  onRemove: (localId: string) => void;
  onRetry?: (localId: string) => void;
  onPromote?: (localId: string) => void;
}) {
  if (attachments.length === 0) return null;
  return (
    <div
      data-testid="agent-chat-attachment-tray"
      className="mb-2 flex flex-nowrap items-center gap-2 overflow-x-auto overscroll-x-contain scroll-smooth px-0.5 py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      aria-label="Attached files"
    >
      {attachments.map((item) => {
        const isWaking = item.status === "waking";
        const isBusy =
          item.status === "optimizing" || isWaking || item.status === "uploading";
        const isError = item.status === "error";
        const canPromote = Boolean(
          item.status === "ready" && item.fileId && onPromote,
        );
        const subtitle = isBusy ? (
          <>
            <Loader2 className="size-3 shrink-0 animate-spin" aria-hidden="true" />
            <span className="truncate">
              {item.status === "optimizing"
                ? "Optimizing..."
                : isWaking
                  ? "Waking One..."
                  : `Encrypting ${item.progress}%`}
            </span>
          </>
        ) : isError ? (
          <span className="inline-flex min-w-0 items-center gap-1 text-destructive">
            <AlertCircle className="size-3 shrink-0" aria-hidden="true" />
            <span className="truncate">{item.error ?? "Could not attach file"}</span>
          </span>
        ) : (
          <>
            <Check className="size-3 shrink-0 text-emerald-500" aria-hidden="true" />
            <span className="truncate">
              {formatAttachmentSize(item.byteSize)} ·{" "}
              {item.promoted ? "Saved in Files" : "Encrypted 90d"}
            </span>
          </>
        );

        return (
          <ComposerAttachmentChip
            key={item.localId}
            testId="agent-chat-draft-attachment"
            status={item.status}
            lane={item.lane}
            title={item.name}
            subtitle={subtitle}
            previewUrl={item.previewUrl}
            icon={<DraftAttachmentIcon mimeType={item.mimeType} />}
            progress={isBusy ? item.progress : null}
            tone={isError ? "error" : "default"}
            className="shrink-0"
            action={
              isError && onRetry ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-1.5 text-[11px]"
                  onClick={() => onRetry(item.localId)}
                >
                  Retry
                </Button>
              ) : canPromote ? (
                <button
                  type="button"
                  data-testid="agent-draft-attachment-save-to-files"
                  aria-label={
                    item.promoted
                      ? `${item.name} saved to Files`
                      : `Save ${item.name} to Files`
                  }
                  title={item.promoted ? "Saved in One Files" : "Save to Files"}
                  disabled={Boolean(item.promoted || item.promoting)}
                  onClick={() => onPromote?.(item.localId)}
                  className="relative inline-flex size-7 shrink-0 items-center justify-center overflow-hidden rounded-full text-muted-foreground transition-colors hover:bg-foreground/[0.08] hover:text-foreground disabled:opacity-80"
                >
                  {item.promoting ? (
                    <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                  ) : item.promoted ? (
                    <Check className="size-3.5 text-emerald-500" aria-hidden="true" />
                  ) : (
                    <FolderLock className="size-3.5" aria-hidden="true" />
                  )}
                </button>
              ) : null
            }
            removeLabel={`Remove ${item.name}`}
            onRemove={() => onRemove(item.localId)}
          />
        );
      })}
    </div>
  );
}
