// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useEffect, useState } from "react";

import { FilesMediaPreviewSheet } from "@/components/files/files-media-preview-sheet";
import { MODEL_ERRORS, modelSize } from "@/components/local-one/local-model-setup";
import { X } from "@/components/icons";
import type { LocalAgentBridge, LocalAttachment } from "@/lib/desktop/agent";
import type { LocalModel, LocalModelsStatus } from "@/lib/desktop/models";
import { Button } from "@hushh/morphy/ui/morphy";

/** The model that answers, once it is known. */
export function modelInUse(models: LocalModelsStatus | "loading" | "missing"): LocalModel | undefined {
  return typeof models === "string" ? undefined : models.models.find(({ id }) => id === models.selectedId);
}

/** A picture in a message or on its way into one. Opens large. */
export function LocalPicture({
  agent,
  file,
  onRemove,
}: {
  agent: LocalAgentBridge;
  file: LocalAttachment;
  onRemove?: () => void;
}) {
  const [data, setData] = useState<string | null | undefined>(file.picture);
  const [bytes, setBytes] = useState<Uint8Array | null>(null);
  const { pictureId } = file;
  useEffect(() => {
    if (!pictureId) return;
    let open = true;
    agent.readPicture(pictureId).then(
      (found) => open && setData(found),
      () => open && setData(null),
    );
    return () => void (open = false);
  }, [agent, pictureId]);

  return (
    <li className="relative size-28 overflow-hidden rounded-xl border border-border/60 bg-foreground/5">
      {data ? (
        <button
          type="button"
          aria-label={`Open ${file.name}`}
          className="size-full"
          onClick={() => setBytes(bytesOf(data))}
        >
          {/* eslint-disable-next-line @next/next/no-img-element -- it comes from the vault, not from an address */}
          <img src={data} alt={file.name} className="size-full object-cover" />
        </button>
      ) : data === null ? (
        <span className="grid size-full place-items-center p-2 text-center text-xs text-muted-foreground">
          This picture is gone
        </span>
      ) : null}
      {onRemove ? (
        <button
          type="button"
          aria-label={`Remove ${file.name}`}
          onClick={onRemove}
          className="absolute right-1 top-1 grid size-6 place-items-center rounded-full bg-background/85 text-foreground"
        >
          <X aria-hidden className="size-4" />
        </button>
      ) : null}
      <FilesMediaPreviewSheet
        target={bytes ? { entry: { name: file.name }, bytes, kind: "image" } : null}
        onClose={() => setBytes(null)}
      />
    </li>
  );
}

const bytesOf = (data: string) => Uint8Array.from(atob(data.slice(data.indexOf(",") + 1)), (c) => c.charCodeAt(0));

/** Stands above the composer while a picture waits for a model that can see it. */
export function VisionDownload({ model }: { model: LocalModel }) {
  const { vision, displayName } = model;
  const bridge = window.__HUSHH_DESKTOP__?.models;
  if (!vision || !bridge) {
    return (
      <Note>
        {displayName} can’t see pictures. Remove them, or choose another model.
      </Note>
    );
  }
  if (vision.state === "downloading" || vision.state === "checking") {
    const checking = vision.state === "checking";
    return (
      <Note>
        <span className="min-w-0 flex-1">
          {checking ? "Checking the download" : `${modelSize(vision.receivedBytes)} of ${modelSize(vision.bytes)}`}
          <progress
            aria-label="Download"
            className="mt-1 block h-1 w-full accent-[color:var(--app-accent)]"
            value={vision.receivedBytes}
            max={vision.bytes}
          />
        </span>
        {checking ? null : (
          <Button variant="link" size="sm" onClick={() => void bridge.cancelDownload()}>
            Stop
          </Button>
        )}
      </Note>
    );
  }
  return (
    <Note>
      <span className="min-w-0 flex-1">
        {vision.error
          ? MODEL_ERRORS[vision.error]
          : `To see pictures, One needs one more download of ${modelSize(vision.bytes)}. Your pictures stay on this computer.`}
      </span>
      <Button size="sm" onClick={() => void bridge.downloadVision(model.id)}>
        {vision.receivedBytes ? "Continue" : "Download"}
      </Button>
    </Note>
  );
}

const Note = ({ children }: { children: React.ReactNode }) => (
  <div
    role="status"
    className="mb-2 flex items-center gap-3 rounded-[14px] border border-border/60 bg-foreground/5 px-3 py-2 text-sm"
  >
    {children}
  </div>
);
