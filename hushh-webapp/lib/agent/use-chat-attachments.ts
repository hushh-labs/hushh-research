// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { morphyToast as toast } from "@hushh/morphy/ui/morphy";

import {
  classifyClientAttachmentLane,
  humanizeAttachmentError,
  MAX_CHAT_ATTACHMENTS,
  normalizeClientMimeType,
  optimizeMobilePhotoIfNeeded,
  promoteChatAttachmentToFiles,
  unpromoteChatAttachmentFromFiles,
  uploadStagedChatAttachment,
  validateIncomingChatFiles,
  type AgentMediaAttachment,
  type ChatAttachmentSource,
  type PendingChatAttachment,
} from "@/lib/agent/chat-attachments";

export function useChatAttachments(threadId: string | null) {
  const [pendingAttachments, setPendingAttachments] = useState<PendingChatAttachment[]>([]);
  const controllersRef = useRef<Map<string, AbortController>>(new Map());
  const attachmentsRef = useRef<PendingChatAttachment[]>([]);
  attachmentsRef.current = pendingAttachments;

  useEffect(() => {
    const controllers = controllersRef.current;
    return () => {
      for (const controller of controllers.values()) {
        controller.abort();
      }
      controllers.clear();
      for (const item of attachmentsRef.current) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
    };
  }, []);

  const runUpload = useCallback(
    async (localId: string, rawFile: File, source: ChatAttachmentSource) => {
      const controller = new AbortController();
      controllersRef.current.set(localId, controller);
      try {
        const optimized = await optimizeMobilePhotoIfNeeded(rawFile);
        if (controller.signal.aborted) return;
        const mimeType = normalizeClientMimeType(optimized.type, optimized.name);
        const lane = classifyClientAttachmentLane(mimeType, optimized.name) ?? "workspace";
        setPendingAttachments((current) =>
          current.map((item) =>
            item.localId === localId
              ? {
                  ...item,
                  name: optimized.name,
                  mimeType,
                  byteSize: optimized.size,
                  lane,
                  status: "uploading",
                  progress: 10,
                  error: undefined,
                  file: optimized,
                }
              : item,
          ),
        );
        const uploaded = await uploadStagedChatAttachment({
          file: optimized,
          threadId,
          source,
          signal: controller.signal,
          onWaking: () => {
            setPendingAttachments((current) =>
              current.map((item) =>
                item.localId === localId && item.status !== "ready"
                  ? { ...item, status: "waking" }
                  : item,
              ),
            );
          },
          onProgress: (progress) => {
            setPendingAttachments((current) =>
              current.map((item) =>
                item.localId === localId
                  ? { ...item, status: "uploading", progress }
                  : item,
              ),
            );
          },
        });
        if (controller.signal.aborted) return;
        setPendingAttachments((current) =>
          current.map((item) =>
            item.localId === localId
              ? {
                  ...item,
                  fileId: uploaded.fileId,
                  name: uploaded.name,
                  mimeType: uploaded.mimeType,
                  byteSize: uploaded.byteSize,
                  lane: uploaded.lane,
                  expiresAt: uploaded.expiresAt,
                  promoted: source === "one_files" ? true : Boolean(uploaded.promoted),
                  status: "ready",
                  progress: 100,
                  error: undefined,
                }
              : item,
          ),
        );
      } catch (error) {
        if (controller.signal.aborted) return;
        const message = humanizeAttachmentError(error);
        setPendingAttachments((current) =>
          current.map((item) =>
            item.localId === localId
              ? { ...item, status: "error", error: message }
              : item,
          ),
        );
      } finally {
        controllersRef.current.delete(localId);
      }
    },
    [threadId],
  );

  const selectLocalFiles = useCallback(
    (incoming: File[], source: ChatAttachmentSource) => {
      const { accepted, rejected } = validateIncomingChatFiles(
        incoming,
        attachmentsRef.current,
      );
      if (rejected.length > 0) {
        const first = rejected[0]!;
        toast.error(`${first.name}: ${first.reason}`);
      }
      if (accepted.length === 0) return;

      const created: Array<{ item: PendingChatAttachment; file: File }> = accepted.map((file) => {
        const mimeType = normalizeClientMimeType(file.type, file.name);
        const lane = classifyClientAttachmentLane(mimeType, file.name) ?? "workspace";
        const previewUrl =
          mimeType.startsWith("image/") && typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
            ? URL.createObjectURL(file)
            : undefined;
        return {
          file,
          item: {
            localId: `att-${crypto.randomUUID()}`,
            name: file.name,
            mimeType,
            byteSize: file.size,
            lane,
            source,
            status: "optimizing",
            progress: 5,
            previewUrl,
            file,
          },
        };
      });

      setPendingAttachments((current) => [...current, ...created.map((entry) => entry.item)]);
      for (const entry of created) {
        void runUpload(entry.item.localId, entry.file, source);
      }
    },
    [runUpload],
  );

  const selectOneFile = useCallback((attachment: AgentMediaAttachment) => {
    if (attachmentsRef.current.length >= MAX_CHAT_ATTACHMENTS) {
      toast.error(`Up to ${MAX_CHAT_ATTACHMENTS} files can be attached per message.`);
      return;
    }
    if (attachmentsRef.current.some((item) => item.fileId === attachment.fileId)) {
      return;
    }
    setPendingAttachments((current) => [
      ...current,
      {
        localId: `one-${attachment.fileId}`,
        fileId: attachment.fileId,
        name: attachment.name,
        mimeType: attachment.mimeType,
        byteSize: attachment.byteSize,
        lane: attachment.lane,
        source: "one_files",
        status: "ready",
        progress: 100,
        promoted: true,
        referenceUri: attachment.referenceUri,
        referenceHref: attachment.referenceHref,
        inlineText: attachment.inlineText,
      },
    ]);
  }, []);

  const removeAttachment = useCallback((localId: string) => {
    controllersRef.current.get(localId)?.abort();
    controllersRef.current.delete(localId);
    setPendingAttachments((current) => {
      const removed = current.find((item) => item.localId === localId);
      if (removed?.previewUrl) URL.revokeObjectURL(removed.previewUrl);
      return current.filter((item) => item.localId !== localId);
    });
  }, []);

  const retryAttachment = useCallback(
    (localId: string) => {
      const target = attachmentsRef.current.find((item) => item.localId === localId);
      if (!target?.file) return;
      setPendingAttachments((current) =>
        current.map((item) =>
          item.localId === localId
            ? { ...item, status: "optimizing", progress: 5, error: undefined }
            : item,
        ),
      );
      void runUpload(localId, target.file, target.source);
    },
    [runUpload],
  );

  const clearAttachments = useCallback((revokePreviews = true) => {
    for (const controller of controllersRef.current.values()) {
      controller.abort();
    }
    controllersRef.current.clear();
    if (revokePreviews) {
      for (const item of attachmentsRef.current) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
    }
    setPendingAttachments([]);
  }, []);

  const readyAttachments = useMemo<AgentMediaAttachment[]>(
    () =>
      pendingAttachments
        .filter((item): item is PendingChatAttachment & { fileId: string } =>
          item.status === "ready" && Boolean(item.fileId),
        )
        .map((item) => ({
          fileId: item.fileId,
          name: item.name,
          mimeType: item.mimeType,
          byteSize: item.byteSize,
          lane: item.lane,
          source: item.source,
          expiresAt: item.expiresAt ?? null,
          promoted: Boolean(item.promoted),
          previewUrl: item.previewUrl,
          ...(item.referenceUri ? { referenceUri: item.referenceUri } : {}),
          ...(item.referenceHref ? { referenceHref: item.referenceHref } : {}),
          ...(item.inlineText !== undefined ? { inlineText: item.inlineText } : {}),
        })),
    [pendingAttachments],
  );

  const unpromoteAttachment = useCallback(async (localId: string) => {
    const target = attachmentsRef.current.find((item) => item.localId === localId);
    if (!target?.fileId || !target.promoted || target.promoting || target.source === "one_files") {
      return;
    }
    setPendingAttachments((current) =>
      current.map((item) =>
        item.localId === localId ? { ...item, promoting: true } : item,
      ),
    );
    try {
      await unpromoteChatAttachmentFromFiles({ fileId: target.fileId });
      setPendingAttachments((current) =>
        current.map((item) =>
          item.localId === localId
            ? { ...item, promoted: false, promoting: false }
            : item,
        ),
      );
      toast.info(`Removed "${target.name}" from One Files. Still available in this chat.`);
    } catch (error) {
      setPendingAttachments((current) =>
        current.map((item) =>
          item.localId === localId ? { ...item, promoting: false } : item,
        ),
      );
      toast.error(humanizeAttachmentError(error));
    }
  }, []);

  const promoteAttachment = useCallback(
    async (localId: string) => {
      const target = attachmentsRef.current.find((item) => item.localId === localId);
      if (!target?.fileId || target.promoted || target.promoting) return;
      setPendingAttachments((current) =>
        current.map((item) =>
          item.localId === localId ? { ...item, promoting: true } : item,
        ),
      );
      try {
        await promoteChatAttachmentToFiles({
          fileId: target.fileId,
          threadId,
        });
        setPendingAttachments((current) =>
          current.map((item) =>
            item.localId === localId
              ? { ...item, promoted: true, promoting: false }
              : item,
          ),
        );
        toast.success(`Saved "${target.name}" to One Files.`, {
          duration: 6000,
          action: {
            label: "Undo",
            onClick: () => void unpromoteAttachment(localId),
          },
        });
      } catch (error) {
        setPendingAttachments((current) =>
          current.map((item) =>
            item.localId === localId ? { ...item, promoting: false } : item,
          ),
        );
        toast.error(humanizeAttachmentError(error));
      }
    },
    [threadId, unpromoteAttachment],
  );

  const hasUploadingAttachments = useMemo(
    () =>
      pendingAttachments.some(
        (item) =>
          item.status === "optimizing" ||
          item.status === "waking" ||
          item.status === "uploading",
      ),
    [pendingAttachments],
  );

  const restoreReadyAttachments = useCallback((items: readonly AgentMediaAttachment[]) => {
    if (!items.length) return;
    setPendingAttachments((current) => {
      if (current.length > 0) return current;
      return items.map((item) => ({
        localId: `restored-${item.fileId}`,
        fileId: item.fileId,
        name: item.name,
        mimeType: item.mimeType,
        byteSize: item.byteSize,
        lane: item.lane,
        source: item.source,
        status: "ready",
        progress: 100,
        expiresAt: item.expiresAt ?? null,
        promoted: Boolean(item.promoted),
        previewUrl: item.previewUrl,
        referenceUri: item.referenceUri,
        referenceHref: item.referenceHref,
        inlineText: item.inlineText,
      }));
    });
  }, []);

  return {
    pendingAttachments,
    readyAttachments,
    hasUploadingAttachments,
    selectLocalFiles,
    selectOneFile,
    removeAttachment,
    retryAttachment,
    promoteAttachment,
    unpromoteAttachment,
    clearAttachments,
    restoreReadyAttachments,
  };
}
