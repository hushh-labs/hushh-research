// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import type { LocalFileName } from "@/lib/desktop/agent";
import type {
  CoreFileConflictChoice,
  FileConflictChoice,
  MigrationCategory,
} from "@/lib/desktop/local-to-cloud-migration";
import {
  useLocalToCloudMigration,
  type UseLocalToCloudMigrationParams,
} from "@/lib/desktop/use-local-to-cloud-migration";
import { useAuth } from "@/lib/firebase/auth-context";
import { useVault } from "@/lib/vault/vault-context";
import { Button } from "@hushh/morphy/ui/morphy";

const CATEGORY_LABELS: Record<MigrationCategory, string> = {
  chats: "Chats",
  folders: "Folders",
  files: "Files",
  coreFiles: "Memory files",
  tasks: "Tasks",
  schedules: "Schedules",
};

const CATEGORY_ORDER: MigrationCategory[] = [
  "chats",
  "folders",
  "files",
  "coreFiles",
  "tasks",
  "schedules",
];

const CONFLICT_OPTIONS: Array<{ value: CoreFileConflictChoice; label: string }> = [
  { value: "merge_both", label: "Merge both" },
  { value: "keep_cloud", label: "Keep cloud" },
  { value: "keep_local", label: "Keep local" },
];

const FILE_CONFLICT_OPTIONS: Array<{ value: FileConflictChoice; label: string }> = [
  { value: "keep_cloud", label: "Keep cloud" },
  { value: "keep_local_rename", label: "Rename local copy" },
  { value: "skip", label: "Skip" },
];

export interface LocalCloudMigrationDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Optional overrides for isolated tests and custom hosts. */
  migrationOverrides?: Partial<Omit<UseLocalToCloudMigrationParams, "enabled">>;
}

/**
 * Previewed, conflict-aware, resumable local-to-cloud migration dialog.
 * Never mutates or deletes the local vault.
 */
export function LocalCloudMigrationDialog({
  open,
  onOpenChange,
  migrationOverrides,
}: LocalCloudMigrationDialogProps) {
  if (migrationOverrides?.ownerId !== undefined) {
    return (
      <MigrationDialogBody
        open={open}
        onOpenChange={onOpenChange}
        ownerId={migrationOverrides.ownerId}
        cloudVaultKey={migrationOverrides.cloudVaultKey}
        vaultOwnerToken={migrationOverrides.vaultOwnerToken}
        localReader={migrationOverrides.localReader}
        cloudAdapter={migrationOverrides.cloudAdapter}
        checkpointStorage={migrationOverrides.checkpointStorage}
      />
    );
  }
  return <ConnectedMigrationDialog open={open} onOpenChange={onOpenChange} />;
}

function ConnectedMigrationDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { user } = useAuth();
  const { vaultKey, vaultOwnerToken } = useVault();
  return (
    <MigrationDialogBody
      open={open}
      onOpenChange={onOpenChange}
      ownerId={user?.uid ?? null}
      cloudVaultKey={vaultKey}
      vaultOwnerToken={vaultOwnerToken}
    />
  );
}

function MigrationDialogBody({
  open,
  onOpenChange,
  ownerId,
  cloudVaultKey,
  vaultOwnerToken,
  localReader,
  cloudAdapter,
  checkpointStorage,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
} & Omit<UseLocalToCloudMigrationParams, "enabled">) {
  const migration = useLocalToCloudMigration({
    ownerId,
    cloudVaultKey,
    vaultOwnerToken,
    enabled: open,
    localReader,
    cloudAdapter,
    checkpointStorage,
  });

  const vaultsReady = Boolean(ownerId && cloudVaultKey && vaultOwnerToken);
  const preview = migration.preview;
  const progress = migration.progress;
  const conflictList = preview?.conflicts ?? [];
  const choiceConflicts = conflictList.filter((item) => item.requiresChoice);
  const infoConflicts = conflictList.filter((item) => !item.requiresChoice);
  const doneCount = progress ? progress.completed + progress.skipped : 0;
  const percent =
    progress && progress.total > 0
      ? Math.min(100, Math.round((doneCount / progress.total) * 100))
      : 0;
  const nonTransferable = preview?.nonTransferableMetadata;
  const nonTransferableParts = nonTransferable
    ? [
        nonTransferable.pictures > 0
          ? `${nonTransferable.pictures} ${nonTransferable.pictures === 1 ? "picture" : "pictures"}`
          : null,
        nonTransferable.cards > 0
          ? `${nonTransferable.cards} ${nonTransferable.cards === 1 ? "card" : "cards"}`
          : null,
        nonTransferable.ratings > 0
          ? `${nonTransferable.ratings} ${nonTransferable.ratings === 1 ? "rating" : "ratings"}`
          : null,
      ].filter((part): part is string => part !== null)
    : [];
  const awaitingVerification =
    migration.verificationStatus === "awaiting_second_device_verification";
  const verifiedOnSecondDevice =
    migration.verificationStatus === "verified_on_second_device";

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && migration.running) {
          migration.pauseMigration();
        }
        onOpenChange(next);
      }}
    >
      <DialogContent className="max-h-[85dvh] max-w-lg gap-4 overflow-y-auto">
        <div className="space-y-1.5">
          <DialogTitle className="text-base font-semibold">
            Move local data to your cloud account
          </DialogTitle>
          <DialogDescription className="text-sm leading-5 text-muted-foreground">
            Your local copy stays untouched until verified on another device.
          </DialogDescription>
        </div>

        {!vaultsReady ? (
          <div
            role="status"
            className="rounded-lg border border-border/70 bg-muted/40 px-3 py-2.5 text-sm text-foreground"
          >
            Sign in and unlock your cloud vault before moving local items.
          </div>
        ) : null}

        {migration.previewError ? (
          <div
            role="alert"
            className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-sm text-foreground"
          >
            {migration.previewError}
          </div>
        ) : null}

        {migration.previewLoading && !preview ? (
          <div role="status" className="py-4 text-sm text-muted-foreground">
            Checking local and cloud items
          </div>
        ) : null}

        {preview ? (
          <div className="space-y-4">
            <section aria-label="Items to move" className="space-y-2">
              <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                Preview
              </h3>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {CATEGORY_ORDER.map((category) => (
                  <div
                    key={category}
                    data-testid={`migration-count-${category}`}
                    className="rounded-lg border border-border/70 bg-muted/30 px-3 py-2"
                  >
                    <p className="text-xs text-muted-foreground">{CATEGORY_LABELS[category]}</p>
                    <p className="text-lg font-semibold leading-6 text-foreground">
                      {preview.counts[category]}
                    </p>
                  </div>
                ))}
              </div>
              {preview.excludedTrashedCount > 0 ||
              preview.excludedForgottenLinesCount > 0 ||
              preview.stricterPrivacyCount > 0 ||
              nonTransferableParts.length > 0 ||
              preview.counts.schedules > 0 ? (
                <div className="space-y-1 text-xs leading-4 text-muted-foreground">
                  {preview.excludedTrashedCount > 0 ? (
                    <p>
                      {preview.excludedTrashedCount} trashed local{" "}
                      {preview.excludedTrashedCount === 1 ? "item" : "items"} will stay excluded.
                    </p>
                  ) : null}
                  {preview.excludedForgottenLinesCount > 0 ? (
                    <p>
                      {preview.excludedForgottenLinesCount} forgotten memory{" "}
                      {preview.excludedForgottenLinesCount === 1 ? "entry" : "entries"} will stay
                      forgotten.
                    </p>
                  ) : null}
                  {preview.stricterPrivacyCount > 0 ? (
                    <p>
                      Stricter private setting will be kept on {preview.stricterPrivacyCount} memory{" "}
                      {preview.stricterPrivacyCount === 1 ? "file" : "files"}.
                    </p>
                  ) : null}
                  {nonTransferableParts.length > 0 ? (
                    <p data-testid="migration-non-transferable">
                      Not copied to cloud chat history: {nonTransferableParts.join(", ")}. They stay
                      on this computer.
                    </p>
                  ) : null}
                  {preview.counts.schedules > 0 ? (
                    <p data-testid="migration-paused-schedules-notice">
                      Schedules are paused on this computer before copying. If copying stops, retry to finish moving them.
                    </p>
                  ) : null}
                </div>
              ) : null}
            </section>

            {choiceConflicts.length > 0 ? (
              <section aria-label="Conflicts to choose" className="space-y-2">
                <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  Conflicts to choose
                </h3>
                <div className="divide-y divide-border/70 rounded-lg border border-border/70">
                  {choiceConflicts.map((conflict) => {
                    if (conflict.category === "files") {
                      const selected =
                        migration.fileConflictChoices[conflict.localId] ?? "keep_cloud";
                      return (
                        <div key={conflict.id} className="space-y-2 px-3 py-2.5">
                          <div className="space-y-0.5">
                            <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">
                              {conflict.label}
                            </p>
                            <p className="text-xs leading-4 text-muted-foreground">
                              {conflict.detail}
                            </p>
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            {FILE_CONFLICT_OPTIONS.map((option) => (
                              <Button
                                key={option.value}
                                type="button"
                                size="sm"
                                aria-pressed={selected === option.value}
                                variant={selected === option.value ? "morphy" : "muted"}
                                disabled={migration.running}
                                onClick={() =>
                                  migration.setFileConflictChoice(conflict.localId, option.value)
                                }
                              >
                                {option.label}
                              </Button>
                            ))}
                          </div>
                        </div>
                      );
                    }
                    const fileName = conflict.localId as LocalFileName;
                    const selected = migration.conflictChoices[fileName] ?? "merge_both";
                    return (
                      <div key={conflict.id} className="space-y-2 px-3 py-2.5">
                        <div className="space-y-0.5">
                          <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">
                            {conflict.label}
                          </p>
                          <p className="text-xs leading-4 text-muted-foreground">
                            {conflict.detail}
                          </p>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {CONFLICT_OPTIONS.map((option) => (
                            <Button
                              key={option.value}
                              type="button"
                              size="sm"
                              aria-pressed={selected === option.value}
                              variant={selected === option.value ? "morphy" : "muted"}
                              disabled={migration.running}
                              onClick={() => migration.setConflictChoice(fileName, option.value)}
                            >
                              {option.label}
                            </Button>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            ) : null}

            {infoConflicts.length > 0 ? (
              <section aria-label="Existing cloud items" className="space-y-2">
                <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  Already in cloud
                </h3>
                <ul className="max-h-36 divide-y divide-border/60 overflow-y-auto rounded-lg border border-border/70 text-xs">
                  {infoConflicts.map((conflict) => (
                    <li key={conflict.id} className="px-3 py-2">
                      <p className="font-medium text-foreground [overflow-wrap:anywhere]">
                        {conflict.label}
                      </p>
                      <p className="text-muted-foreground">{conflict.detail}</p>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
          </div>
        ) : null}

        {progress ? (
          <section
            aria-label="Migration progress"
            data-testid="migration-progress"
            className="space-y-2 rounded-lg border border-border/70 bg-muted/20 p-3"
          >
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>
                {progress.phase === "running" && progress.currentCategory
                  ? `Moving ${CATEGORY_LABELS[progress.currentCategory].toLowerCase()}`
                  : progress.phase === "paused"
                    ? "Paused"
                    : progress.phase === "failed"
                      ? "Stopped with errors"
                      : "Complete"}
              </span>
              <span>
                {progress.completed} moved
                {progress.skipped > 0 ? `, ${progress.skipped} skipped` : ""}
                {progress.failed > 0 ? `, ${progress.failed} failed` : ""} of {progress.total}
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
              <div
                className="h-full bg-foreground transition-[width] duration-200"
                style={{ width: `${percent}%` }}
              />
            </div>
            <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs text-muted-foreground sm:grid-cols-3">
              {CATEGORY_ORDER.map((category) => {
                const entry = progress.byCategory[category];
                if (entry.total === 0) return null;
                return (
                  <p key={category}>
                    {CATEGORY_LABELS[category]}: {entry.done}/{entry.total}
                    {entry.skipped > 0 ? ` (${entry.skipped} skipped)` : ""}
                    {entry.failed > 0 ? ` (${entry.failed} failed)` : ""}
                  </p>
                );
              })}
            </div>
            {progress.error ? (
              <p role="status" className="text-xs text-foreground">
                {progress.error}
              </p>
            ) : null}
          </section>
        ) : null}

        {awaitingVerification ? (
          <div
            role="status"
            data-testid="migration-verification-status"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/40 px-3 py-2.5 text-sm leading-5 text-foreground"
          >
            <p className="min-w-0 flex-1">
              Waiting for confirmation on a second device. Open your cloud account on another device
              to verify these items. Your local vault was not changed.
            </p>
            <Button
              type="button"
              variant="muted"
              size="sm"
              disabled={!vaultsReady || migration.checkingVerification}
              onClick={() => void migration.checkVerification()}
            >
              Check verification
            </Button>
          </div>
        ) : null}

        {verifiedOnSecondDevice ? (
          <div
            role="status"
            data-testid="migration-verification-status"
            className="rounded-lg border border-border/70 bg-muted/40 px-3 py-2.5 text-sm leading-5 text-foreground"
          >
            Verified on a second device. Your local copy remains on this computer until you choose
            otherwise.
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          {migration.running ? (
            <Button type="button" variant="muted" size="sm" onClick={migration.pauseMigration}>
              Pause
            </Button>
          ) : (
            <>
              <Button
                type="button"
                variant="muted"
                size="sm"
                disabled={!vaultsReady || migration.previewLoading}
                onClick={() => void migration.refreshPreview()}
              >
                Refresh preview
              </Button>
              {preview?.canResume ? (
                <Button
                  type="button"
                  size="sm"
                  disabled={!vaultsReady}
                  onClick={() => void migration.resumeMigration()}
                >
                  Resume
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  disabled={!vaultsReady || !preview || preview.totalItems === 0}
                  onClick={() => void migration.startMigration()}
                >
                  Start migration
                </Button>
              )}
            </>
          )}
          <Button
            type="button"
            variant="muted"
            size="sm"
            onClick={() => {
              if (migration.running) {
                migration.pauseMigration();
              }
              onOpenChange(false);
            }}
          >
            Close
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
