// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import Image from "next/image";
import Link from "next/link";
import { Capacitor } from "@capacitor/core";
import { morphyToast as toast } from "@hushh/morphy/ui/morphy";

import { ConnectorBrandMark, type ConnectorBrand } from "@/components/agent/connector-brand-mark";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import {
  AlertCircle,
  ArrowLeftIcon as ArrowLeft,
  AudioLines,
  BookOpen,
  CameraIcon as Camera,
  CaretRightIcon as ChevronRight,
  Check,
  FileText,
  FileUp,
  FolderLock,
  MessageCircle,
  Image as ImageIcon,
  Loader2,
  Plus,
  SearchIcon as Search,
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
  isHusshReferenceAttachment,
  MAX_CHAT_ATTACHMENTS,
  normalizeClientMimeType,
  resolveHusshReferenceHref,
  type AgentMediaAttachment,
  type ChatAttachmentSource,
  type PendingChatAttachment,
} from "@/lib/agent/chat-attachments";
import { activeFilesAccess } from "@/lib/files/connection";
import {
  peekFilesListCache,
  peekFilesWikiOverviewCache,
  peekFilesWikiPageCache,
} from "@/lib/files/files-cache";
import {
  FilesService,
  type FileEntry,
  type WikiSummaryPage,
} from "@/lib/files/service";
import { withUnlockedFilesConnection } from "@/lib/files/use-files-connection";
import {
  CORE_AGENT_MARKDOWN_IDS,
  CORE_AGENT_MARKDOWN_META,
  defaultCoreAgentMarkdown,
  loadCoreAgentMarkdownFile,
  peekCoreAgentMarkdownFile,
  type CoreAgentMarkdownId,
} from "@/lib/pkm/agent-core-markdown-files";
import { memoryPageFilename } from "@/lib/pkm/memory-pages";
import { isMemoryV2CorePage } from "@/lib/pkm/memory-v2";
import { useMemoryFormat } from "@/lib/pkm/use-memory-format";
import { useMemoryPages } from "@/lib/pkm/use-memory-pages";
import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";
import { ApiService } from "@/lib/services/api-service";
import {
  captureNativeCameraPhoto,
  captureNativePhotos,
  pickNativeIosFiles,
} from "@/lib/services/native-attachment-picker";
import { cn } from "@/lib/utils";
import styles from "./agent-attachment-composer.module.css";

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
  ".sh",
  ".swift",
  ".kt",
  ".go",
  ".rs",
  ".java",
  ".log",
  ".html",
].join(",");

const untrackedOperation = (operation: Promise<void>) => operation;

/** Where a page lives, in plain words ("Career"), for a picker row. */
function wikiFolderLabel(folder: string | null | undefined): string {
  const name = folder?.trim();
  return name ? `${name.charAt(0).toUpperCase()}${name.slice(1)}` : "Personal Wiki";
}

export function AgentAttachmentLeadingControls({
  disabled,
  vaultUnlocked,
  ownerId,
  vaultKey,
  vaultOwnerToken,
  attachmentCount,
  openSignal,
  nativeAttachRequest,
  hideTrigger = false,
  wikiOnly = false,
  popoverAlign = "end",
  onOpenChatTasks,
  trackOperation = untrackedOperation,
  onSelectLocalFiles,
  onSelectOneFile,
  onRequireVault,
}: {
  disabled?: boolean;
  vaultUnlocked: boolean;
  ownerId?: string | null;
  vaultKey?: string | null;
  vaultOwnerToken?: string | null;
  attachmentCount: number;
  openSignal?: number;
  nativeAttachRequest?: NativeAttachRequest | null;
  hideTrigger?: boolean;
  wikiOnly?: boolean;
  popoverAlign?: "start" | "center" | "end";
  onOpenChatTasks?: () => void;
  // Native pickers can close the menu before the selected file is staged.
  trackOperation?: (operation: Promise<void>) => Promise<void>;
  onSelectLocalFiles: (files: File[], source: ChatAttachmentSource) => void;
  onSelectOneFile: (attachment: AgentMediaAttachment) => void;
  onRequireVault?: () => void;
}) {
  const isMobile = useIsMobile();
  const isNative = Capacitor.isNativePlatform();
  const isAndroidNative = isNative && Capacitor.getPlatform() === "android";
  // Camera and Photos library pickers are native device capabilities. Web
  // browsers (desktop Mac Chrome/Safari and mobile web) use the OS-native
  // file/media chooser via the unified "Photos & files" source.
  const showNativeCameraSource = isNative;
  const showNativePhotosSource = isNative;

  const [menuOpen, setMenuOpen] = useState(false);
  const [oneFilesView, setOneFilesView] = useState(false);
  const [oneFilesLoading, setOneFilesLoading] = useState(false);
  const [oneFilesEntries, setOneFilesEntries] = useState<FileEntry[]>([]);
  const [oneFilesError, setOneFilesError] = useState<string | null>(null);
  const [wikiView, setWikiView] = useState(false);
  const [wikiSearch, setWikiSearch] = useState("");
  const [wikiLoading, setWikiLoading] = useState(false);
  const [wikiPages, setWikiPages] = useState<WikiSummaryPage[]>([]);
  const memoryFormat = useMemoryFormat(ownerId, Boolean(vaultKey && vaultOwnerToken));
  const { pages: memoryPageList } = useMemoryPages({
    userId: ownerId, vaultKey: vaultKey ?? null, vaultOwnerToken: vaultOwnerToken ?? null,
    enabled: memoryFormat === "v2",
  });
  // Confidential Sandbox: pages of the one memory.md. The core files are listed above them.
  const shownWikiPages: WikiSummaryPage[] = memoryFormat === "v2"
    ? memoryPageList.filter((page) => !isMemoryV2CorePage(page.slug)).map((page) => ({
        pageId: page.slug, title: page.title, folder: page.folder ?? "notes",
        tldr: "", revision: 1, updatedAt: 0,
      }))
    : wikiPages;
  const [wikiError, setWikiError] = useState<string | null>(null);
  const [wikiAttachingId, setWikiAttachingId] = useState<string | null>(null);
  const [submenuHistoryCount, setSubmenuHistoryCount] = useState(0);
  const handledOpenSignalRef = useRef(openSignal ?? 0);
  const handledAttachSeqRef = useRef(nativeAttachRequest?.seq ?? 0);
  const oneFilesAbortRef = useRef<AbortController | null>(null);
  const wikiAbortRef = useRef<AbortController | null>(null);
  const closeResetTimerRef = useRef<number | null>(null);
  const triggerPointerDown = useRef(false);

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
    oneFilesAbortRef.current?.abort();
    const controller = new AbortController();
    oneFilesAbortRef.current = controller;
    setWikiView(false);
    setWikiSearch("");
    setOneFilesView(true);
    setSubmenuHistoryCount((count) => count + 1);
    setOneFilesError(null);
    const cacheKey = ownerId ?? "default";
    const warm =
      typeof peekFilesListCache === "function"
        ? peekFilesListCache(cacheKey, "root")
        : null;
    const warmReady = Array.isArray(warm?.entries)
      ? warm.entries.filter((entry: FileEntry) => entry.kind === "file" && entry.state === "ready")
      : null;
    if (warmReady && warmReady.length > 0) {
      setOneFilesEntries(warmReady);
      setOneFilesLoading(false);
    } else if (oneFilesEntries.length > 0) {
      setOneFilesLoading(false);
    } else {
      setOneFilesLoading(true);
    }
    const listRoot = async () => {
      if (activeFilesAccess()) {
        return FilesService.list("root", "", false, controller.signal);
      }
      if (ownerId && vaultKey && vaultOwnerToken) {
        return withUnlockedFilesConnection(
          {
            userId: ownerId,
            vaultKey,
            vaultOwnerToken,
            signal: controller.signal,
          },
          async () => FilesService.list("root", "", false, controller.signal),
        );
      }
      return FilesService.list("root", "", false, controller.signal);
    };
    const retryDelaysMs = [1500, 2500];
    try {
      let page;
      let wokeOnce = false;
      let reconnectedOnce = false;
      let attempt = 0;
      while (true) {
        try {
          page = await listRoot();
          break;
        } catch (err) {
          if (controller.signal.aborted) return;
          const msg = err instanceof Error ? err.message : String(err ?? "");
          const mayBeWaking = /503|wake|waking|fenced|POD_NOT_REACHED|Failed to fetch/i.test(msg);
          const mayNeedReconnect = /401|403|BINDING_|POD_CHALLENGE|POD_ADMISSION/i.test(msg);
          const delay = retryDelaysMs[attempt];
          if ((!mayBeWaking && !mayNeedReconnect) || delay === undefined) {
            throw err;
          }
          attempt += 1;
          if (mayBeWaking && !wokeOnce && typeof ApiService.wakePod === "function") {
            wokeOnce = true;
            void ApiService.wakePod().catch(() => undefined);
          }
          if (mayNeedReconnect && !reconnectedOnce && typeof ApiService.reconnectOwnerPod === "function") {
            reconnectedOnce = true;
            await ApiService.reconnectOwnerPod().catch(() => undefined);
            if (controller.signal.aborted) return;
          }
          await new Promise((resolve) => setTimeout(resolve, delay));
          if (controller.signal.aborted) return;
        }
      }
      if (controller.signal.aborted) return;
      setOneFilesEntries(
        page.entries.filter((entry: FileEntry) => entry.kind === "file" && entry.state === "ready"),
      );
    } catch {
      if (controller.signal.aborted) return;
      if (!warmReady?.length && oneFilesEntries.length === 0) {
        setOneFilesError("Could not load your encrypted One Files library right now.");
        setOneFilesEntries([]);
      }
    } finally {
      if (!controller.signal.aborted) {
        setOneFilesLoading(false);
      }
    }
  }, [oneFilesEntries.length, ownerId, vaultKey, vaultOwnerToken]);

  const triggerCamera = useCallback(async () => {
    if (disabled || atLimit || !ensureUnlocked()) return;
    if (Capacitor.isNativePlatform()) {
      setMenuOpen(false);
      try {
        const file = await captureNativeCameraPhoto();
        if (file) onSelectLocalFiles([file], "camera");
      } catch {
        toast.error("Could not open Camera. Check camera permissions in Settings.");
      }
      return;
    }
    cameraInputRef.current?.click();
    setMenuOpen(false);
  }, [disabled, atLimit, ensureUnlocked, onSelectLocalFiles]);

  const triggerPhotos = useCallback(async () => {
    if (disabled || atLimit || !ensureUnlocked()) return;
    if (Capacitor.isNativePlatform()) {
      setMenuOpen(false);
      try {
        const files = await captureNativePhotos(remainingSlots);
        if (files.length > 0) onSelectLocalFiles(files, "photos");
      } catch (err) {
        const msg = err instanceof Error ? err.message.toLowerCase() : String(err ?? "").toLowerCase();
        if (Capacitor.getPlatform() === "android" && (msg.includes("no such image") || msg.includes("filenotfound"))) {
          photosInputRef.current?.click();
          return;
        }
        toast.error("Could not open Photos. Check photo library permissions in Settings.");
      }
      return;
    }
    photosInputRef.current?.click();
    setMenuOpen(false);
  }, [disabled, atLimit, ensureUnlocked, onSelectLocalFiles, remainingSlots]);

  const triggerDeviceFiles = useCallback(async () => {
    if (disabled || atLimit || !ensureUnlocked()) return;
    if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === "ios") {
      setMenuOpen(false);
      const picked = await pickNativeIosFiles(remainingSlots);
      if (picked !== null) {
        if (picked.length > 0) onSelectLocalFiles(picked, "device");
        return;
      }
      toast.error("Could not read the selected file. Try choosing it again from Files.");
      return;
    }
    // Trigger the hidden file input synchronously within the user click gesture
    // before closing Radix Popover/Sheet so Chrome/Safari never drop activation.
    deviceFileInputRef.current?.click();
    setMenuOpen(false);
  }, [disabled, atLimit, ensureUnlocked, onSelectLocalFiles, remainingSlots]);

  const openOneFilesBrowser = useCallback(async () => {
    if (disabled || atLimit || !ensureUnlocked()) return;
    setWikiView(false);
    await loadOneFilesEntries();
  }, [disabled, atLimit, ensureUnlocked, loadOneFilesEntries]);

  const loadPersonalWikiPages = useCallback(async () => {
    wikiAbortRef.current?.abort();
    const controller = new AbortController();
    wikiAbortRef.current = controller;
    setOneFilesView(false);
    setWikiView(true);
    setWikiSearch("");
    setSubmenuHistoryCount((count) => count + 1);
    setWikiError(null);
    if (memoryFormat === "v2") {
      setWikiLoading(false);
      return;
    }
    const cacheKey = ownerId ?? "default";
    const warm = typeof peekFilesWikiOverviewCache === "function"
      ? peekFilesWikiOverviewCache(cacheKey)
      : null;
    if (warm?.pages && Array.isArray(warm.pages)) {
      setWikiPages(warm.pages);
      setWikiLoading(false);
    } else {
      setWikiLoading(true);
    }
    if (typeof FilesService.wikiOverview !== "function") {
      setWikiLoading(false);
      return;
    }
    try {
      const overview = activeFilesAccess()
        ? await FilesService.wikiOverview(controller.signal)
        : ownerId && vaultKey && vaultOwnerToken
          ? await withUnlockedFilesConnection(
              {
                userId: ownerId,
                vaultKey,
                vaultOwnerToken,
                signal: controller.signal,
              },
              async () => FilesService.wikiOverview(controller.signal),
            )
          : await FilesService.wikiOverview(controller.signal);
      if (controller.signal.aborted) return;
      setWikiPages(Array.isArray(overview?.pages) ? overview.pages : []);
    } catch {
      if (controller.signal.aborted) return;
      if (!warm?.pages?.length) {
        setWikiError("Could not load Personal Wiki pages right now.");
      }
    } finally {
      if (!controller.signal.aborted) {
        setWikiLoading(false);
      }
    }
  }, [ownerId, vaultKey, vaultOwnerToken, memoryFormat]);

  const openPersonalWikiBrowser = useCallback(async () => {
    if (disabled || atLimit || !ensureUnlocked()) return;
    await loadPersonalWikiPages();
  }, [disabled, atLimit, ensureUnlocked, loadPersonalWikiPages]);

  const attachCoreWikiFile = useCallback(async (docId: CoreAgentMarkdownId) => {
    if (disabled || atLimit || !ownerId || !vaultKey || !vaultOwnerToken) {
      toast.info("Unlock your Vault to attach Personal Wiki notes.");
      return;
    }
    const referenceUri = `hussh://core/${docId}`;
    const referenceHref = `/one/files?folder=personal-wiki&doc=${encodeURIComponent(docId)}`;
    const warm = peekCoreAgentMarkdownFile(ownerId, docId);
    if (warm) {
      const content = (warm.markdown ?? "").trim() || defaultCoreAgentMarkdown(docId);
      const byteSize = Math.max(1, new TextEncoder().encode(content).byteLength);
      onSelectOneFile({
        fileId: referenceUri,
        name: docId,
        mimeType: "text/markdown",
        byteSize,
        lane: "workspace",
        source: "one_files",
        promoted: true,
        referenceUri,
        referenceHref,
        inlineText: content,
      });
      setMenuOpen(false);
      return;
    }
    setWikiAttachingId(docId);
    try {
      const doc = await loadCoreAgentMarkdownFile({
        userId: ownerId,
        vaultKey,
        vaultOwnerToken,
        docId,
      });
      const content = (doc?.markdown ?? "").trim() || defaultCoreAgentMarkdown(docId);
      const byteSize = Math.max(1, new TextEncoder().encode(content).byteLength);
      onSelectOneFile({
        fileId: referenceUri,
        name: docId,
        mimeType: "text/markdown",
        byteSize,
        lane: "workspace",
        source: "one_files",
        promoted: true,
        referenceUri,
        referenceHref,
        inlineText: content,
      });
      setMenuOpen(false);
    } catch {
      toast.error(`Could not attach ${CORE_AGENT_MARKDOWN_META[docId].label}.`);
    } finally {
      setWikiAttachingId(null);
    }
  }, [atLimit, disabled, onSelectOneFile, ownerId, vaultKey, vaultOwnerToken]);

  const attachWikiPage = useCallback(async (page: WikiSummaryPage) => {
    if (disabled || atLimit || !ensureUnlocked()) return;
    const referenceUri = `hussh://wiki/${page.pageId}`;
    const referenceHref = `/one/files?folder=personal-wiki&page=${encodeURIComponent(page.pageId)}`;
    const cacheKey = ownerId ?? "default";
    const memoryPage = memoryFormat === "v2" ? memoryPageList.find((item) => item.slug === page.pageId) : undefined;
    if (memoryPage) {
      const markdown = `${memoryPage.body}\n`;
      onSelectOneFile({
        fileId: referenceUri, name: memoryPageFilename(memoryPage), mimeType: "text/markdown",
        byteSize: new TextEncoder().encode(markdown).byteLength, lane: "workspace", source: "one_files",
        promoted: true, referenceUri, referenceHref, inlineText: markdown,
      });
      setMenuOpen(false);
      return;
    }
    const warm = typeof peekFilesWikiPageCache === "function"
      ? peekFilesWikiPageCache(cacheKey, page.pageId)
      : null;
    if (warm) {
      const displayTitle = (warm.title || page.title || page.pageId).trim();
      const parts = [`# ${displayTitle}`];
      const tldr = (warm.tldr || page.tldr || "").trim();
      if (tldr) parts.push(`> TL;DR: ${tldr}`);
      if (warm.body?.trim()) parts.push(warm.body.trim());
      const markdown = `${parts.join("\n\n")}\n`;
      const byteSize = Math.max(1, new TextEncoder().encode(markdown).byteLength);
      onSelectOneFile({
        fileId: referenceUri,
        name: displayTitle,
        mimeType: "text/markdown",
        byteSize,
        lane: "workspace",
        source: "one_files",
        promoted: true,
        referenceUri,
        referenceHref,
        inlineText: markdown,
      });
      setMenuOpen(false);
      return;
    }
    const controller = new AbortController();
    setWikiAttachingId(page.pageId);
    try {
      const detail = activeFilesAccess()
        ? await FilesService.wikiPage(page.pageId, controller.signal)
        : ownerId && vaultKey && vaultOwnerToken
          ? await withUnlockedFilesConnection(
              { userId: ownerId, vaultKey, vaultOwnerToken, signal: controller.signal },
              async () => FilesService.wikiPage(page.pageId, controller.signal),
            )
          : await FilesService.wikiPage(page.pageId, controller.signal);
      const displayTitle = (detail.title || page.title || page.pageId).trim();
      const parts = [`# ${displayTitle}`];
      const tldr = (detail.tldr || page.tldr || "").trim();
      if (tldr) parts.push(`> TL;DR: ${tldr}`);
      if (detail.body?.trim()) parts.push(detail.body.trim());
      const markdown = `${parts.join("\n\n")}\n`;
      const byteSize = Math.max(1, new TextEncoder().encode(markdown).byteLength);
      onSelectOneFile({
        fileId: referenceUri,
        name: displayTitle,
        mimeType: "text/markdown",
        byteSize,
        lane: "workspace",
        source: "one_files",
        promoted: true,
        referenceUri,
        referenceHref,
        inlineText: markdown,
      });
      setMenuOpen(false);
    } catch {
      toast.error(`Could not attach ${page.title}.`);
    } finally {
      setWikiAttachingId(null);
    }
  }, [atLimit, disabled, ensureUnlocked, onSelectOneFile, ownerId, vaultKey, vaultOwnerToken, memoryFormat, memoryPageList]);

  const keyboardModuleRef = useRef<typeof import("@capacitor/keyboard") | null>(null);
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    let active = true;
    void import("@capacitor/keyboard")
      .then((mod) => {
        if (active) keyboardModuleRef.current = mod;
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  const dismissKeyboardForAttachment = useCallback(() => {
    if (typeof document !== "undefined") {
      const active = document.activeElement;
      if (
        active instanceof HTMLElement &&
        (active.tagName === "TEXTAREA" ||
          active.tagName === "INPUT" ||
          active.isContentEditable)
      ) {
        active.blur();
      }
    }
    if (Capacitor.isNativePlatform()) {
      const loaded = keyboardModuleRef.current;
      if (loaded) {
        void loaded.Keyboard.hide().catch(() => undefined);
      } else {
        void import("@capacitor/keyboard")
          .then((mod) => {
            keyboardModuleRef.current = mod;
            return mod.Keyboard.hide();
          })
          .catch(() => undefined);
      }
    }
  }, []);

  const handleMenuOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen) {
        dismissKeyboardForAttachment();
        if (wikiOnly) {
          void loadPersonalWikiPages();
        }
      }
      setMenuOpen(nextOpen);
    },
    [dismissKeyboardForAttachment, loadPersonalWikiPages, wikiOnly],
  );

  useEffect(() => {
    const nextSignal = openSignal ?? 0;
    if (nextSignal === handledOpenSignalRef.current) return;
    handledOpenSignalRef.current = nextSignal;
    if (nextSignal > 0 && !disabled) {
      dismissKeyboardForAttachment();
      setMenuOpen(true);
    }
  }, [disabled, dismissKeyboardForAttachment, openSignal]);

  useEffect(() => {
    if (!nativeAttachRequest) return;
    if (nativeAttachRequest.seq === handledAttachSeqRef.current) return;
    handledAttachSeqRef.current = nativeAttachRequest.seq;
    if (disabled) return;
    dismissKeyboardForAttachment();
    if (atLimit) {
      toast.error(`Up to ${MAX_CHAT_ATTACHMENTS} files can be attached per message.`);
      return;
    }
    switch (nativeAttachRequest.kind) {
      case "camera":
        void trackOperation(triggerCamera());
        break;
      case "photos":
        void trackOperation(triggerPhotos());
        break;
      case "files":
        void trackOperation(triggerDeviceFiles());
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
    dismissKeyboardForAttachment,
    ensureUnlocked,
    loadOneFilesEntries,
    nativeAttachRequest,
    trackOperation,
    triggerCamera,
    triggerDeviceFiles,
    triggerPhotos,
  ]);

  useEffect(() => {
    if (menuOpen) {
      if (closeResetTimerRef.current !== null) {
        window.clearTimeout(closeResetTimerRef.current);
        closeResetTimerRef.current = null;
      }
      return;
    }
    if (closeResetTimerRef.current !== null) {
      window.clearTimeout(closeResetTimerRef.current);
    }
    // Reversing the exit keeps the submenu and its pending request together.
    closeResetTimerRef.current = window.setTimeout(() => {
      closeResetTimerRef.current = null;
      oneFilesAbortRef.current?.abort();
      oneFilesAbortRef.current = null;
      wikiAbortRef.current?.abort();
      wikiAbortRef.current = null;
      setWikiAttachingId(null);
      setOneFilesView(false);
      setOneFilesError(null);
      setWikiView(false);
      setWikiSearch("");
      setWikiError(null);
      setSubmenuHistoryCount(0);
    }, 200);
  }, [menuOpen]);

  useEffect(() => () => {
    oneFilesAbortRef.current?.abort();
    wikiAbortRef.current?.abort();
    if (closeResetTimerRef.current !== null) {
      window.clearTimeout(closeResetTimerRef.current);
    }
  }, []);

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
      ripple={false}
      disabled={disabled}
      onPointerDown={(event) => {
        if (disabled || event.button > 0 || event.isPrimary === false) return;
        triggerPointerDown.current = true;
        event.preventDefault();
        event.stopPropagation();
        handleMenuOpenChange(!menuOpen);
      }}
      onPointerCancel={() => { triggerPointerDown.current = false; }}
      onClick={(event) => {
        event.stopPropagation();
        if (event.detail > 0 && triggerPointerDown.current) event.preventDefault();
        triggerPointerDown.current = false;
      }}
      className={cn(
        "group !border-0 !shadow-none !bg-transparent relative size-11 shrink-0 rounded-full text-foreground/80 transition-none hover:text-foreground dark:text-white/85 dark:hover:text-white",
        "disabled:cursor-not-allowed disabled:opacity-45",
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none flex size-9 items-center justify-center rounded-full border border-foreground/[0.06] bg-foreground/[0.055] group-hover:bg-foreground/[0.09] dark:border-white/[0.08] dark:bg-white/[0.08] dark:group-hover:bg-white/[0.13]",
          menuOpen &&
            "border-[color:var(--app-accent)]/25 bg-[color:var(--app-accent)]/12 text-[color:var(--app-accent)] dark:border-[color:var(--app-accent-bright,var(--app-accent))]/30 dark:bg-[color:var(--app-accent-bright,var(--app-accent))]/18",
        )}
      >
        <Plus className={cn("size-4", styles.plus)} aria-hidden="true" />
      </span>
    </ShellActionSurface>
  );

  const inSubmenu = oneFilesView || wikiView || wikiOnly;
  const limits = `Up to ${MAX_CHAT_ATTACHMENTS} files (50 MB each, 100 MB per message).`;

  const normalizedWikiSearch = wikiSearch.trim().toLowerCase();
  const filteredCoreWikiIds = normalizedWikiSearch
    ? CORE_AGENT_MARKDOWN_IDS.filter((docId) => {
        const meta = CORE_AGENT_MARKDOWN_META[docId];
        return (
          meta.label.toLowerCase().includes(normalizedWikiSearch) ||
          meta.subtitle.toLowerCase().includes(normalizedWikiSearch)
        );
      })
    : CORE_AGENT_MARKDOWN_IDS;
  const filteredShownWikiPages = normalizedWikiSearch
    ? shownWikiPages.filter(
        (page) =>
          page.title.toLowerCase().includes(normalizedWikiSearch) ||
          wikiFolderLabel(page.folder).toLowerCase().includes(normalizedWikiSearch),
      )
    : shownWikiPages;

  const menuBody = (wikiView || wikiOnly) ? (
    <div className="space-y-2.5 transform-gpu animate-in fade-in-0 slide-in-from-right-2 duration-150 ease-(--motion-curve-enter) motion-reduce:animate-none">
      <div className="flex items-center gap-2 border-b border-[color:var(--app-separator)] pb-2">
        {!wikiOnly ? (
          <button
            type="button"
            onClick={() => {
              setWikiView(false);
              setWikiSearch("");
              setSubmenuHistoryCount((count) => count + 1);
            }}
            className="relative inline-flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-full text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/50"
            aria-label="Back to attachment sources"
          >
            <ArrowLeft className="size-4" aria-hidden="true" />
            <MaterialRipple variant="none" effect="fade" disableHover />
          </button>
        ) : null}
        <div className="min-w-0 flex-1">
          <div className="min-w-0 whitespace-normal break-words text-[14px] font-semibold leading-5 text-foreground">
            Attach from Personal Wiki
          </div>
          <div className="min-w-0 whitespace-normal break-words text-[12px] leading-4 text-muted-foreground">
            Memory and wiki notes
          </div>
        </div>
      </div>

      <div className="relative flex items-center">
        <Search
          className="pointer-events-none absolute left-3 size-3.5 text-muted-foreground"
          aria-hidden="true"
        />
        <input
          type="search"
          data-testid="attach-wiki-search-input"
          aria-label="Search Personal Wiki"
          placeholder="Search wiki"
          value={wikiSearch}
          onChange={(event) => setWikiSearch(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && wikiSearch) {
              event.stopPropagation();
              setWikiSearch("");
            }
          }}
          className="h-9 w-full rounded-[12px] border border-[color:var(--app-glass-border)] bg-background/70 pl-8 pr-8 text-[13px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-[color:var(--app-accent)]/40 dark:bg-white/[0.05]"
        />
        {wikiSearch ? (
          <button
            type="button"
            aria-label="Clear wiki search"
            onClick={() => setWikiSearch("")}
            className="absolute right-2 inline-flex size-6 items-center justify-center rounded-full text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
          >
            <X className="size-3.5" aria-hidden="true" />
          </button>
        ) : null}
      </div>

      <div
        data-ui-role="grouped-card"
        className="max-h-[42dvh] divide-y divide-[color:var(--app-separator)] overflow-y-auto rounded-[16px] border border-[color:var(--app-glass-border)] bg-background/60 dark:bg-white/[0.04]"
      >
        {filteredCoreWikiIds.map((docId) => {
          const meta = CORE_AGENT_MARKDOWN_META[docId];
          const busy = wikiAttachingId === docId;
          return (
            <button
              key={docId}
              type="button"
              data-testid={`attach-wiki-core-${docId}`}
              disabled={atLimit || wikiAttachingId !== null}
              onClick={() => void trackOperation(attachCoreWikiFile(docId))}
              className="relative flex w-full items-center gap-3 overflow-hidden px-3 py-2.5 text-left transition-colors hover:bg-foreground/[0.045] active:enabled:duration-0 active:enabled:bg-foreground/[0.07] disabled:cursor-not-allowed disabled:opacity-45"
            >
              <span className="flex size-9 shrink-0 items-center justify-center rounded-[11px] bg-[color:var(--app-accent)]/10 text-[color:var(--app-accent)]">
                {busy ? (
                  <Loader2 className="size-[18px] animate-spin" aria-hidden="true" />
                ) : (
                  <BookOpen className="size-[18px]" aria-hidden="true" />
                )}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block min-w-0 whitespace-normal break-words text-[14px] font-medium leading-5 text-foreground">
                  {meta.label}
                </span>
                <span className="block min-w-0 whitespace-normal break-words text-[12px] leading-4 text-muted-foreground">
                  {meta.subtitle}
                </span>
              </span>
              <MaterialRipple variant="none" effect="fade" disableHover />
            </button>
          );
        })}

        {wikiLoading && memoryFormat !== "v2" ? (
          <div role="status" className="flex items-center justify-center gap-2 py-5 text-xs text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            <span>Loading wiki pages</span>
          </div>
        ) : wikiError && memoryFormat !== "v2" ? (
          <div className="flex items-center justify-between gap-2 px-3 py-2.5 text-xs text-muted-foreground">
            <span className="min-w-0 flex-1 break-words">{wikiError}</span>
            <button
              type="button"
              onClick={() => void loadPersonalWikiPages()}
              className="shrink-0 rounded-full bg-foreground/[0.07] px-2.5 py-1 text-[11px] font-semibold text-foreground transition-colors hover:bg-foreground/[0.12]"
            >
              Retry
            </button>
          </div>
        ) : filteredCoreWikiIds.length === 0 && filteredShownWikiPages.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-3 py-5 text-center text-xs text-muted-foreground">
            <span className="max-w-full break-words">{`No wiki notes match “${wikiSearch.trim()}”.`}</span>
            <button
              type="button"
              onClick={() => setWikiSearch("")}
              className="rounded-full bg-foreground/[0.07] px-2.5 py-1 text-[11px] font-semibold text-foreground transition-colors hover:bg-foreground/[0.12]"
            >
              Clear search
            </button>
          </div>
        ) : (
          filteredShownWikiPages.map((page) => {
            const busy = wikiAttachingId === page.pageId;
            return (
              <button
                key={page.pageId}
                type="button"
                data-testid={`attach-wiki-page-${page.pageId}`}
                disabled={atLimit || wikiAttachingId !== null}
                onClick={() => void trackOperation(attachWikiPage(page))}
                className="relative flex w-full items-center gap-3 overflow-hidden px-3 py-2.5 text-left transition-colors hover:bg-foreground/[0.045] active:enabled:duration-0 active:enabled:bg-foreground/[0.07] disabled:cursor-not-allowed disabled:opacity-45"
              >
                <span className="flex size-9 shrink-0 items-center justify-center rounded-[11px] bg-foreground/[0.055] text-foreground dark:bg-white/[0.08]">
                  {busy ? (
                    <Loader2 className="size-[18px] animate-spin" aria-hidden="true" />
                  ) : (
                    <FileText className="size-[18px]" aria-hidden="true" />
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block min-w-0 whitespace-normal break-words text-[14px] font-medium leading-5 text-foreground">
                    {page.title}
                  </span>
                  <span className="block min-w-0 whitespace-normal break-words text-[12px] leading-4 text-muted-foreground">
                    {/* Where the page lives, never a line of what it says: a picker can be open in front of others. */}
                    {wikiFolderLabel(page.folder)}
                  </span>
                </span>
                <MaterialRipple variant="none" effect="fade" disableHover />
              </button>
            );
          })
        )}
      </div>
    </div>
  ) : oneFilesView ? (
    <div className="space-y-2.5 transform-gpu animate-in fade-in-0 slide-in-from-right-2 duration-150 ease-(--motion-curve-enter) motion-reduce:animate-none">
      <div className="flex items-center gap-2 border-b border-[color:var(--app-separator)] pb-2">
        <button
          type="button"
          onClick={() => {
            setOneFilesView(false);
            setSubmenuHistoryCount((count) => count + 1);
          }}
          className="relative inline-flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-full text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/50"
          aria-label="Back to attachment sources"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          <MaterialRipple variant="none" effect="fade" disableHover />
        </button>
        <div className="min-w-0 flex-1">
          <div className="min-w-0 whitespace-normal break-words text-[14px] font-semibold leading-5 text-foreground">
            Attach from One Files
          </div>
          <div className="min-w-0 whitespace-normal break-words text-[12px] leading-4 text-muted-foreground">
            Encrypted files attach without re-uploading
          </div>
        </div>
      </div>

      {oneFilesLoading ? (
        <div role="status" className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          <span>Loading encrypted files</span>
        </div>
      ) : oneFilesError ? (
        <div className="flex items-center justify-between gap-2 rounded-[14px] border border-destructive/20 bg-destructive/[0.06] px-3 py-3 text-xs text-foreground">
          <p className="min-w-0 flex-1 break-words">{oneFilesError}</p>
          <button
            type="button"
            onClick={() => void loadOneFilesEntries()}
            className="shrink-0 rounded-full bg-foreground/[0.07] px-2.5 py-1 text-[11px] font-semibold text-foreground transition-colors hover:bg-foreground/[0.12] dark:bg-white/[0.10] dark:hover:bg-white/[0.16]"
          >
            Retry
          </button>
        </div>
      ) : oneFilesEntries.length === 0 ? (
        <div className="flex flex-col items-center gap-3 rounded-[14px] bg-foreground/[0.04] px-3 py-5 text-center text-xs text-muted-foreground">
          <p>No ready files in One Files yet.</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="attach-one-files-upload-cta"
            disabled={atLimit}
            onClick={() => void trackOperation(triggerDeviceFiles())}
            className="h-auto min-h-9 gap-1.5 rounded-full px-3.5 whitespace-normal text-xs font-medium text-foreground"
          >
            <FileUp className="size-3.5" aria-hidden="true" />
            <span>Upload from device</span>
          </Button>
        </div>
      ) : (
        <div
          data-ui-role="grouped-card"
          className="max-h-[42dvh] divide-y divide-[color:var(--app-separator)] overflow-y-auto rounded-[16px] border border-[color:var(--app-glass-border)] bg-background/60 dark:bg-white/[0.04]"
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
                  <span className="block min-w-0 whitespace-normal break-words text-[14px] font-medium leading-5 text-foreground">
                    {entry.name}
                  </span>
                  <span className="block min-w-0 whitespace-normal break-words text-[12px] leading-4 text-muted-foreground">
                    <span className="whitespace-nowrap">{formatAttachmentSize(entry.size)}</span> in One Files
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
      className={cn(
        "divide-y divide-[color:var(--app-separator)] overflow-hidden rounded-[16px] border border-[color:var(--app-glass-border)] bg-background/60 dark:bg-white/[0.04]",
        submenuHistoryCount > 0 &&
          "transform-gpu animate-in fade-in-0 slide-in-from-left-2 duration-150 ease-(--motion-curve-enter) motion-reduce:animate-none",
      )}
    >
      {showNativeCameraSource ? (
        <AttachSourceRow
          testId="attach-source-camera"
          icon={<Camera className="size-[18px]" aria-hidden="true" />}
          title="Camera"
          subtitle="Take a photo or scan"
          disabled={atLimit}
          onClick={() => void trackOperation(triggerCamera())}
        />
      ) : null}
      {showNativePhotosSource ? (
        <AttachSourceRow
          testId="attach-source-photos"
          icon={<ImageIcon className="size-[18px]" aria-hidden="true" />}
          title="Photos"
          subtitle="Pick from photo library"
          disabled={atLimit}
          onClick={() => void trackOperation(triggerPhotos())}
        />
      ) : null}
      <AttachSourceRow
        testId="attach-source-device"
        icon={<FileUp className="size-[18px]" aria-hidden="true" />}
        title={isNative ? "Files" : "Photos & files"}
        subtitle={
          isNative
            ? "PDF, docs, sheets, or audio"
            : "Images, PDF, docs, or audio"
        }
        disabled={atLimit}
        onClick={() => void trackOperation(triggerDeviceFiles())}
      />
      <AttachSourceRow
        testId="attach-source-one-files"
        icon={<FolderLock className="size-[18px]" aria-hidden="true" />}
        title="One Files"
        subtitle="Your encrypted Files library"
        disabled={atLimit}
        hasSubmenu
        onClick={() => void openOneFilesBrowser()}
      />
      <AttachSourceRow
        testId="attach-source-personal-wiki"
        icon={<BookOpen className="size-[18px]" aria-hidden="true" />}
        title="Personal Wiki"
        subtitle="Memory and wiki notes"
        disabled={atLimit}
        hasSubmenu
        onClick={() => void openPersonalWikiBrowser()}
      />
      {onOpenChatTasks && <AttachSourceRow
        testId="open-chat-tasks"
        icon={<MessageCircle className="size-[18px]" aria-hidden="true" />}
        title="Chat tasks"
        subtitle="Delegate or check chat tasks"
        disabled={Boolean(disabled)}
        hasSubmenu
        onClick={() => {
          handleMenuOpenChange(false);
          onOpenChatTasks();
        }}
      />}
    </div>
  );

  return (
    <div className={hideTrigger ? "contents" : "flex shrink-0 items-center"}>
      {hideTrigger || isMobile ? (
        <Sheet open={menuOpen} onOpenChange={handleMenuOpenChange} modal>
          {hideTrigger ? null : <SheetTrigger asChild>{triggerButton}</SheetTrigger>}
          <SheetContent
            side="bottom"
            data-testid="agent-chat-attach-sheet"
            overlayClassName="[--app-scrim-filter:none]"
            onOpenAutoFocus={(event) => event.preventDefault()}
            onCloseAutoFocus={(event) => event.preventDefault()}
            className="mx-auto gap-2 rounded-t-[26px] border-t border-[color:var(--app-separator)] bg-[color:var(--app-surface-elevated,var(--background))] px-4 pb-6 pt-1 shadow-[0_-18px_48px_-24px_rgba(15,23,42,0.28)] [contain:layout_style_paint] sm:max-w-lg"
          >
            <SheetHeader className={cn("pb-1.5 text-left", inSubmenu && "sr-only")}>
              <SheetTitle className="text-base font-semibold">
                {wikiView
                  ? "Attach from Personal Wiki"
                  : oneFilesView
                    ? "Attach from One Files"
                    : "Attach to One"}
              </SheetTitle>
              <SheetDescription className="text-xs text-muted-foreground">
                {wikiView
                  ? "Core memory files and encrypted wiki notes attach cleanly as Markdown."
                  : oneFilesView
                    ? "Encrypted files attach without re-uploading."
                    : limits}
              </SheetDescription>
            </SheetHeader>
            <div className="mt-1">{menuBody}</div>
          </SheetContent>
        </Sheet>
      ) : (
        <Popover open={menuOpen} onOpenChange={handleMenuOpenChange}>
          <PopoverTrigger asChild>{triggerButton}</PopoverTrigger>
          <PopoverContent
            data-testid="agent-chat-attach-popover"
            aria-label="Attach files or media"
            side="top"
            align={popoverAlign}
            sideOffset={10}
            swipeToDismiss={false}
            className={cn(
              styles.menu,
              "w-80 max-w-[calc(100vw-1rem)] rounded-[24px] border border-[color:var(--app-glass-border)] bg-popover p-2 shadow-[0_24px_56px_-28px_rgba(15,23,42,0.34)] [contain:layout_style_paint]",
            )}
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
        "relative flex w-full items-center gap-3 overflow-hidden rounded-[12px] px-3 py-2.5 text-left transition-colors",
        "hover:bg-foreground/[0.045] active:enabled:duration-0 active:enabled:bg-foreground/[0.075]",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-accent)]/50",
        "disabled:cursor-not-allowed disabled:opacity-45",
      )}
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-[11px] bg-foreground/[0.055] text-foreground dark:bg-white/[0.08]">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block min-w-0 whitespace-normal break-words text-[14.5px] font-medium leading-5 text-foreground">
          {title}
        </span>
        <span className="block min-w-0 whitespace-normal break-words text-[12px] leading-4 text-muted-foreground">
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
  href?: string | null;
  onClick?: () => void;
  clickLabel?: string;
  ariaLabel?: string;
  testId?: string;
  status?: string;
  lane?: string;
  referenceUri?: string;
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
  href,
  onClick,
  clickLabel,
  ariaLabel,
  testId,
  status,
  lane,
  referenceUri,
  className,
}: ComposerAttachmentChipProps) {
  const isError = tone === "error";
  const showProgress = typeof progress === "number" && Number.isFinite(progress);

  const leadingAndText = (
    <>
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
      <div className="min-w-0 flex-1 text-left">
        <div className="min-w-0 whitespace-normal break-words text-[13px] font-medium leading-[17px] text-foreground">
          {title}
        </div>
        {subtitle ? (
          <div className="flex items-center gap-1.5 min-w-0 whitespace-normal break-words text-[11px] leading-[15px] text-muted-foreground">
            {subtitle}
          </div>
        ) : null}
      </div>
    </>
  );

  return (
    <div
      data-testid={testId}
      data-attachment-status={status}
      data-attachment-lane={lane}
      data-reference-uri={referenceUri}
      aria-label={ariaLabel}
      className={cn(
        "relative flex max-w-[260px] min-w-0 items-center gap-2.5 overflow-hidden rounded-[14px] border px-2.5 py-1.5 text-xs shadow-[0_1px_2px_rgba(0,0,0,0.03)]",
        isError
          ? "border-destructive/35 bg-destructive/[0.08] text-foreground"
          : "border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] text-foreground",
        className,
      )}
    >
      {href ? (
        <Link
          href={href}
          data-testid="agent-draft-attachment-reference-link"
          aria-label={clickLabel ?? `Open ${title}`}
          className="flex min-w-0 flex-1 items-center gap-2.5 rounded-[10px] text-left transition-opacity hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
        >
          {leadingAndText}
        </Link>
      ) : onClick ? (
        <button
          type="button"
          aria-label={clickLabel ?? `Preview ${title}`}
          onClick={onClick}
          className="flex min-w-0 flex-1 items-center gap-2.5 rounded-[10px] text-left transition-opacity hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-focus-ring)]"
        >
          {leadingAndText}
        </button>
      ) : (
        leadingAndText
      )}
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

function isStatementImportCandidate(item: PendingChatAttachment): boolean {
  if (!item.file) return false;
  const name = item.name.toLowerCase();
  const mime = item.mimeType.toLowerCase();
  return (
    name.endsWith(".pdf") ||
    name.endsWith(".csv") ||
    name.endsWith(".xlsx") ||
    mime === "application/pdf" ||
    mime === "text/csv" ||
    mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  );
}

export function AgentAttachmentDraftTray({
  attachments,
  onRemove,
  onRetry,
  onPromote,
  onUnpromote,
  onPreview,
  onImportPortfolioFile,
}: {
  attachments: readonly PendingChatAttachment[];
  onRemove: (localId: string) => void;
  onRetry?: (localId: string) => void;
  onPromote?: (localId: string) => void;
  onUnpromote?: (localId: string) => void;
  onPreview?: (item: PendingChatAttachment) => void;
  onImportPortfolioFile?: (localId: string, file: File) => void;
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
        const isReference = isHusshReferenceAttachment(item);
        const referenceHref = resolveHusshReferenceHref(item);
        const referenceUri = item.referenceUri ?? (isReference ? item.fileId : undefined);
        const isCoreMarkdown =
          (referenceUri?.startsWith("hussh://core/") ?? false) ||
          (CORE_AGENT_MARKDOWN_IDS as readonly string[]).includes(item.name.toLowerCase());
        const isAlreadySavedInLibrary =
          item.source === "one_files" || Boolean(item.promoted);
        const canPromote = Boolean(
          item.status === "ready" &&
            item.fileId &&
            onPromote &&
            !isReference &&
            !isCoreMarkdown &&
            item.source !== "one_files",
        );
        const canImportPortfolio = Boolean(
          onImportPortfolioFile &&
            item.file &&
            !isError &&
            isStatementImportCandidate(item),
        );
        const readyLabel = isCoreMarkdown
          ? "Core file"
          : isReference
            ? "Personal Wiki"
            : isAlreadySavedInLibrary
              ? "In One Files"
              : "Encrypted 90d";
        const subtitle = isBusy ? (
          <>
            <Loader2 className="size-3 shrink-0 animate-spin" aria-hidden="true" />
            <span role="status" className="min-w-0 whitespace-normal break-words">
              {item.status === "optimizing"
                ? "Optimizing"
                : isWaking
                  ? "Waking One"
                  : `Encrypting ${item.progress}%`}
            </span>
          </>
        ) : isError ? (
          <span className="inline-flex min-w-0 items-center gap-1 text-destructive">
            <AlertCircle className="size-3 shrink-0" aria-hidden="true" />
            <span className="min-w-0 whitespace-normal break-words">{item.error ?? "Could not attach file"}</span>
          </span>
        ) : (
          <>
            <Check className="size-3 shrink-0 text-emerald-500" aria-hidden="true" />
            <span className="min-w-0 whitespace-normal break-words">
              <span className="whitespace-nowrap">{formatAttachmentSize(item.byteSize)}</span> · {readyLabel}
            </span>
          </>
        );

        return (
          <ComposerAttachmentChip
            key={item.localId}
            testId="agent-chat-draft-attachment"
            status={item.status}
            lane={item.lane}
            referenceUri={referenceUri}
            title={item.name}
            subtitle={subtitle}
            previewUrl={item.previewUrl}
            icon={
              isReference ? (
                <BookOpen className="size-4 shrink-0 text-[color:var(--app-accent)]" aria-hidden="true" />
              ) : (
                <DraftAttachmentIcon mimeType={item.mimeType} />
              )
            }
            progress={isBusy ? item.progress : null}
            tone={isError ? "error" : "default"}
            className="max-w-full shrink-0"
            href={!isError && referenceHref ? referenceHref : null}
            onClick={
              !referenceHref && onPreview && !isError && (item.file || item.fileId || item.inlineText)
                ? () => onPreview(item)
                : undefined
            }
            clickLabel={referenceHref ? `Open ${item.name}` : `Preview ${item.name}`}
            action={
              isError && onRetry ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-auto min-h-6 px-1.5 text-[11px]"
                  onClick={() => onRetry(item.localId)}
                >
                  Retry
                </Button>
              ) : (canImportPortfolio || canPromote) ? (
                <div className="flex shrink-0 items-center gap-1">
                  {canImportPortfolio && item.file ? (
                    <button
                      type="button"
                      data-testid="agent-draft-attachment-import-portfolio"
                      aria-label={`Import ${item.name} to portfolio`}
                      title="Import statement directly into Finance portfolio"
                      onClick={() => onImportPortfolioFile?.(item.localId, item.file!)}
                      className="inline-flex min-h-6 shrink-0 items-center gap-1 rounded-full bg-primary/12 px-2 text-[11px] font-semibold text-primary transition-colors hover:bg-primary/20"
                    >
                      <FileUp className="size-3" aria-hidden="true" />
                      <span>Portfolio</span>
                    </button>
                  ) : null}
                  {canPromote ? (
                    <button
                      type="button"
                      data-testid="agent-draft-attachment-save-to-files"
                      aria-label={
                        item.promoted
                          ? `Undo saving ${item.name} to Files`
                          : `Save ${item.name} to Files`
                      }
                      title={
                        item.promoted
                          ? "Saved in One Files (click to undo)"
                          : "Save to Files"
                      }
                      disabled={Boolean(item.promoting || (item.promoted && !onUnpromote))}
                      onClick={() => {
                        if (item.promoted) {
                          onUnpromote?.(item.localId);
                        } else {
                          onPromote?.(item.localId);
                        }
                      }}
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
                  ) : null}
                </div>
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
