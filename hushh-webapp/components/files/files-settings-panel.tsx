"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { FilesService, type FilesSettings } from "@/lib/files/service";

function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B uploaded";
  if (bytes < 1024) return `${Math.round(bytes)} B uploaded`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB uploaded`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MiB uploaded`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB uploaded`;
}

export type FilesAction = (
  operation: () => Promise<unknown>,
  success: string | (() => string),
  refresh?: boolean,
) => Promise<void>;

function reportedDays(seconds: number | null | undefined): number | null {
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0
    ? Math.ceil(seconds / 86400)
    : null;
}

export function FilesSettingsPanel({
  settings,
  signal,
  busy,
  unavailable,
  act,
}: {
  settings: FilesSettings | null;
  signal: AbortSignal;
  busy: boolean;
  unavailable: boolean;
  act: FilesAction;
}) {
  const [usage, setUsage] = useState<number | null>(null);
  const [checkingUsage, setCheckingUsage] = useState(false);
  const autoCheckedRef = useRef(false);
  const disabled = busy || unavailable || !settings;

  const measureUsage = useCallback(async () => {
    setCheckingUsage(true);
    try {
      let next = "",
        bytes = 0;
      do {
        const page = await FilesService.usagePage(next, signal);
        signal.throwIfAborted();
        bytes += page.bytes;
        next = page.cursor;
      } while (next);
      setUsage(bytes);
    } catch {
      // Leave previous usage intact if background probe fails or aborts.
    } finally {
      if (!signal.aborted) setCheckingUsage(false);
    }
  }, [signal]);

  useEffect(() => {
    if (unavailable || !settings || autoCheckedRef.current) return;
    if (typeof FilesService.usagePage !== "function") return;
    autoCheckedRef.current = true;
    void measureUsage();
  }, [measureUsage, settings, unavailable]);
  const retention = settings?.retention;
  const retentionDays = reportedDays(retention?.retentionSeconds);
  const softDeleteDays = reportedDays(retention?.softDeleteSeconds);

  return (
    <div className="space-y-4">
      {settings ? (
        <SettingsGroup title="Files Agent" embedded headingClassName="mt-0">
          <SettingsRow
            title="Allow library analysis"
            description={
              settings.foregroundOnly
                ? "Selected files use Hussh-managed Gemini while your vault is unlocked."
                : "Allow your model provider to analyze file content."
            }
            trailing={
              <Switch
                size="ios"
                aria-label="Allow library analysis"
                checked={settings.analysis}
                disabled={disabled}
                onCheckedChange={(analysis) =>
                  void act(
                    () =>
                      FilesService.configure(
                        {
                          ...settings,
                          analysis,
                          automatic: analysis && settings.automatic,
                        },
                        signal,
                      ),
                    "Analysis preference saved",
                  )
                }
              />
            }
          />
          <SettingsRow
            title="Organize new uploads"
            description={
              settings.backgroundAvailable && settings.backgroundProvider
                ? "New uploads only. View provider details below."
                : settings.foregroundOnly
                  ? "Set up Agent One for unattended organization."
                  : "Unavailable. You can still turn it off."
            }
            trailing={
              <Switch
                size="ios"
                aria-label="Automatically organize new uploads"
                checked={settings.automatic}
                disabled={
                  disabled ||
                  (!settings.automatic &&
                    (!settings.analysis || !settings.backgroundAvailable))
                }
                onCheckedChange={(automatic) =>
                  void act(
                    () =>
                      FilesService.configure(
                        { ...settings, automatic },
                        signal,
                      ),
                    "Organization preference saved",
                  )
                }
              />
            }
          />
        </SettingsGroup>
      ) : null}
      <p className="text-xs text-muted-foreground">
        Folder exclusions also protect everything inside. Use the file or folder
        menu.
      </p>
      <SettingsGroup title="Storage" embedded>
        <SettingsRow
          title={
            usage === null
              ? checkingUsage
                ? "Calculating library usage…"
                : "Library usage"
              : formatStorageBytes(usage)
          }
          description="Includes partial uploads and Trash."
          trailing={
            <Button
              variant="ghost"
              size="compact"
              aria-label="Check storage"
              disabled={disabled || checkingUsage}
              onClick={() =>
                void act(
                  async () => {
                    let next = "",
                      bytes = 0;
                    do {
                      const page = await FilesService.usagePage(next, signal);
                      signal.throwIfAborted();
                      bytes += page.bytes;
                      next = page.cursor;
                    } while (next);
                    setUsage(bytes);
                  },
                  "Storage checked",
                  false,
                )
              }
            >
              {usage === null ? "Check" : "Refresh"}
            </Button>
          }
        />
        {usage !== null ? (
          <div className="px-4 pb-3 pt-1" data-testid="files-storage-meter">
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-foreground/[0.08]">
              <div
                className="h-full w-full origin-left rounded-full bg-[color:var(--app-accent)] transition-transform duration-300 ease-[var(--motion-curve-enter,cubic-bezier(0.19,1,0.22,1))]"
                style={{
                  transform: `scaleX(${Math.max(usage > 0 ? 0.02 : 0, Math.min(1, usage / (10 * 1024 ** 3)))})`,
                }}
              />
            </div>
            <p className="mt-1.5 text-[11px] tabular-nums text-muted-foreground">
              {`${(usage / 1024 ** 3).toFixed(2)} GiB / 10 GiB baseline`}
            </p>
          </div>
        ) : null}
      </SettingsGroup>
      <details className="text-sm">
        <summary className="min-h-11 cursor-pointer py-3 font-medium">
          Storage details
        </summary>
        <div className="space-y-2 pb-1 text-muted-foreground">
          <p>
            Trash is reversible. It does not physically delete files or reduce
            storage charges.
          </p>
          <p>Cloud versions and storage overhead are additional.</p>
          {settings?.backgroundProvider ? (
            <p>Background organization: {settings.backgroundProvider}.</p>
          ) : null}
          {retention ? (
            <dl className="space-y-2">
              <div className="flex flex-wrap justify-between gap-2">
                <dt>Minimum retention</dt>
                <dd>
                  {retentionDays === null
                    ? retention.retentionLocked
                      ? "Restricted; duration is unavailable"
                      : "Not reported"
                    : `${retentionDays} days${retention.retentionLocked ? " (locked)" : ""}`}
                </dd>
              </div>
              <div className="flex flex-wrap justify-between gap-2">
                <dt>Soft-delete retention</dt>
                <dd>
                  {softDeleteDays === null
                    ? "Not reported"
                    : `${softDeleteDays} days`}
                </dd>
              </div>
              <div className="flex flex-wrap justify-between gap-2">
                <dt>Object versioning</dt>
                <dd>{retention.versioning ? "Enabled" : "Disabled"}</dd>
              </div>
            </dl>
          ) : (
            <p>Retention settings have not been reported by your storage.</p>
          )}
        </div>
      </details>
    </div>
  );
}
