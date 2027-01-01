// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type { LocalFileName } from "@/lib/desktop/agent";
import {
  checkMigrationVerificationReceipt,
  clearMigrationCheckpoint,
  loadMigrationCheckpoint,
  previewLocalToCloudMigration,
  runLocalToCloudMigration,
  type CheckpointStorageLike,
  type CloudMigrationAdapter,
  type CoreFileConflictChoice,
  type FileConflictChoice,
  type LocalToCloudMigrationResult,
  type LocalToCloudPreview,
  type LocalToCloudProgress,
  type MigrationVerificationStatus,
  type ReadOnlyLocalMigrationReader,
} from "@/lib/desktop/local-to-cloud-migration";

export interface UseLocalToCloudMigrationParams {
  ownerId: string | null | undefined;
  cloudVaultKey: string | null | undefined;
  vaultOwnerToken: string | null | undefined;
  enabled?: boolean;
  localReader?: ReadOnlyLocalMigrationReader;
  cloudAdapter?: CloudMigrationAdapter;
  checkpointStorage?: CheckpointStorageLike;
}

export interface UseLocalToCloudMigrationState {
  preview: LocalToCloudPreview | null;
  previewLoading: boolean;
  previewError: string | null;
  progress: LocalToCloudProgress | null;
  result: LocalToCloudMigrationResult | null;
  running: boolean;
  conflictChoices: Partial<Record<LocalFileName, CoreFileConflictChoice>>;
  fileConflictChoices: Record<string, FileConflictChoice>;
  verificationStatus: MigrationVerificationStatus;
  checkingVerification: boolean;
  setConflictChoice: (name: LocalFileName, choice: CoreFileConflictChoice) => void;
  setFileConflictChoice: (fileId: string, choice: FileConflictChoice) => void;
  checkVerification: () => Promise<void>;
  refreshPreview: () => Promise<void>;
  startMigration: () => Promise<void>;
  resumeMigration: () => Promise<void>;
  pauseMigration: () => void;
  resetMigration: () => void;
}

export function useLocalToCloudMigration({
  ownerId,
  cloudVaultKey,
  vaultOwnerToken,
  enabled = true,
  localReader,
  cloudAdapter,
  checkpointStorage,
}: UseLocalToCloudMigrationParams): UseLocalToCloudMigrationState {
  const [preview, setPreview] = useState<LocalToCloudPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [progress, setProgress] = useState<LocalToCloudProgress | null>(null);
  const [result, setResult] = useState<LocalToCloudMigrationResult | null>(null);
  const [running, setRunning] = useState(false);
  const [conflictChoices, setConflictChoices] = useState<
    Partial<Record<LocalFileName, CoreFileConflictChoice>>
  >({});
  const [fileConflictChoices, setFileConflictChoices] = useState<Record<string, FileConflictChoice>>({});
  const [verificationStatus, setVerificationStatus] =
    useState<MigrationVerificationStatus>("not_started");
  const [checkingVerification, setCheckingVerification] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);
  const checkingVerificationRef = useRef(false);
  const autoCheckedVerificationRef = useRef<string | null>(null);

  const canRun = Boolean(enabled && ownerId && cloudVaultKey && vaultOwnerToken);

  const refreshPreview = useCallback(async () => {
    if (!enabled || !ownerId || !cloudVaultKey || !vaultOwnerToken) {
      setPreview(null);
      setPreviewError(null);
      return;
    }
    previewAbortRef.current?.abort();
    const controller = new AbortController();
    previewAbortRef.current = controller;
    setPreviewLoading(true);
    setPreviewError(null);
    try {
      const next = await previewLocalToCloudMigration({
        ownerId,
        cloudVaultKey,
        vaultOwnerToken,
        localReader,
        cloudAdapter,
        checkpointStorage,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      setPreview(next);
      if (next.checkpoint) {
        setVerificationStatus(next.checkpoint.verificationStatus);
        if (Object.keys(next.checkpoint.conflictChoices).length > 0) {
          setConflictChoices((prev) => ({
            ...next.checkpoint!.conflictChoices,
            ...prev,
          }));
        }
        if (next.checkpoint.fileConflictChoices && Object.keys(next.checkpoint.fileConflictChoices).length > 0) {
          setFileConflictChoices((prev) => ({
            ...next.checkpoint!.fileConflictChoices,
            ...prev,
          }));
        }
      } else {
        setVerificationStatus("not_started");
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      const message = error instanceof Error ? error.message : "";
      if (message.toLowerCase().includes("local vault")) {
        setPreviewError("Unlock your local vault first to preview what will move.");
      } else if (message.includes("MIGRATION_CLOUD_VAULT_REQUIRED")) {
        setPreviewError("Unlock your cloud vault first to preview what will move.");
      } else if (message.includes(":501") || message.includes("not_available_locally")) {
        setPreviewError("Cloud access is blocked while using the local workspace. Sign in and retry.");
      } else if (message.includes("CLOUD_PREVIEW_READ_FAILED") || message.includes("Failed to get")) {
        setPreviewError("Could not read your cloud account to check existing items. Try again shortly.");
      } else {
        setPreviewError("Could not load the migration preview. Check your connection and try again.");
      }
    } finally {
      if (!controller.signal.aborted) {
        setPreviewLoading(false);
      }
    }
  }, [enabled, ownerId, cloudVaultKey, vaultOwnerToken, localReader, cloudAdapter, checkpointStorage]);

  useEffect(() => {
    if (!ownerId) {
      setVerificationStatus("not_started");
      return;
    }
    const existing = loadMigrationCheckpoint(ownerId, checkpointStorage);
    if (existing) {
      setVerificationStatus(existing.verificationStatus);
      setConflictChoices((prev) => ({ ...existing.conflictChoices, ...prev }));
      if (existing.fileConflictChoices) {
        setFileConflictChoices((prev) => ({ ...existing.fileConflictChoices, ...prev }));
      }
    }
  }, [ownerId, checkpointStorage]);

  const checkVerification = useCallback(async () => {
    if (!ownerId || !cloudVaultKey || !vaultOwnerToken || checkingVerificationRef.current) return;
    checkingVerificationRef.current = true;
    setCheckingVerification(true);
    try {
      const outcome = await checkMigrationVerificationReceipt({
        ownerId,
        cloudVaultKey,
        vaultOwnerToken,
        cloudAdapter,
        checkpointStorage,
      });
      if (outcome.checkpoint) {
        setVerificationStatus(outcome.checkpoint.verificationStatus);
        setPreview((prev) =>
          prev ? { ...prev, checkpoint: outcome.checkpoint } : prev,
        );
      }
    } catch {
      // Keep waiting state if cloud check fails temporarily.
    } finally {
      checkingVerificationRef.current = false;
      setCheckingVerification(false);
    }
  }, [ownerId, cloudVaultKey, vaultOwnerToken, cloudAdapter, checkpointStorage]);

  useEffect(() => {
    if (!canRun || !ownerId || verificationStatus !== "awaiting_second_device_verification") return;
    const key = `${ownerId}:${preview?.checkpoint?.migrationId ?? "pending"}`;
    if (autoCheckedVerificationRef.current === key) return;
    autoCheckedVerificationRef.current = key;
    void checkVerification();
  }, [canRun, ownerId, verificationStatus, preview?.checkpoint?.migrationId, checkVerification]);

  useEffect(() => {
    if (!canRun) return;
    void refreshPreview();
  }, [canRun, refreshPreview]);

  useEffect(() => {
    return () => {
      previewAbortRef.current?.abort();
      abortRef.current?.abort();
    };
  }, []);

  const execute = useCallback(
    async (resume: boolean) => {
      if (!ownerId || !cloudVaultKey || !vaultOwnerToken || running) return;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setRunning(true);
      setResult(null);
      setPreviewError(null);
      setVerificationStatus("in_progress");
      try {
        const outcome = await runLocalToCloudMigration({
          ownerId,
          cloudVaultKey,
          vaultOwnerToken,
          localReader,
          cloudAdapter,
          checkpointStorage,
          conflictChoices,
          fileConflictChoices,
          setSchedulePaused: async (id, paused) => {
            const agent = window.__HUSHH_DESKTOP__?.agent;
            if (!agent?.setSchedulePaused) throw new Error("SCHEDULE_PAUSE_UNAVAILABLE");
            await agent.setSchedulePaused(id, paused);
          },
          resume,
          signal: controller.signal,
          onProgress: (next) => {
            setProgress(next);
          },
        });
        setResult(outcome);
        if (outcome.checkpoint) {
          setVerificationStatus(outcome.checkpoint.verificationStatus);
        } else if (outcome.status === "vault_locked") {
          setVerificationStatus("paused");
        }
        if (outcome.status === "awaiting_second_device_verification") {
          setPreview((prev) =>
            prev
              ? { ...prev, canResume: false, checkpoint: outcome.checkpoint }
              : prev,
          );
        } else if (outcome.status === "paused" || outcome.status === "failed") {
          setPreview((prev) =>
            prev
              ? { ...prev, canResume: true, checkpoint: outcome.checkpoint }
              : prev,
          );
        }
      } finally {
        setRunning(false);
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
      }
    },
    [
      ownerId,
      cloudVaultKey,
      vaultOwnerToken,
      running,
      localReader,
      cloudAdapter,
      checkpointStorage,
      conflictChoices,
      fileConflictChoices,
    ],
  );

  const startMigration = useCallback(() => execute(false), [execute]);
  const resumeMigration = useCallback(() => execute(true), [execute]);

  const pauseMigration = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const setConflictChoice = useCallback((name: LocalFileName, choice: CoreFileConflictChoice) => {
    setConflictChoices((prev) => ({ ...prev, [name]: choice }));
  }, []);

  const setFileConflictChoice = useCallback((fileId: string, choice: FileConflictChoice) => {
    setFileConflictChoices((prev) => ({ ...prev, [fileId]: choice }));
  }, []);

  const resetMigration = useCallback(() => {
    abortRef.current?.abort();
    if (ownerId) {
      clearMigrationCheckpoint(ownerId, checkpointStorage);
    }
    setProgress(null);
    setResult(null);
    setVerificationStatus("not_started");
    setConflictChoices({});
    setFileConflictChoices({});
    void refreshPreview();
  }, [ownerId, checkpointStorage, refreshPreview]);

  return {
    preview,
    previewLoading,
    previewError,
    progress,
    result,
    running,
    conflictChoices,
    fileConflictChoices,
    verificationStatus,
    checkingVerification,
    setConflictChoice,
    setFileConflictChoice,
    checkVerification,
    refreshPreview,
    startMigration,
    resumeMigration,
    pauseMigration,
    resetMigration,
  };
}
