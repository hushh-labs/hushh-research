"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { TaskDialogContent, TaskSurfaceBody } from "@/lib/morphy-ux/ui/task-surfaces";
import {
  AnswerRequestService,
  type OwnerLiveFileGrant,
} from "@/lib/services/answer-request-service";
import { AuthService } from "@/lib/services/auth-service";
import { ROUTES } from "@/lib/navigation/routes";
import { buildConsentCenterHref } from "@/lib/consent/consent-sheet-route";
import type { FileEntry } from "@/lib/files/service";

function formatGrantDate(iso?: string | null): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function grantStatusLabel(status: OwnerLiveFileGrant["status"]): string {
  if (status === "active") return "Active";
  if (status === "revoked") return "Access removed";
  return "Expired";
}

export function FilesShareAccessDialog({
  entry,
  open,
  onOpenChange,
}: {
  entry: FileEntry;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [grants, setGrants] = useState<OwnerLiveFileGrant[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  const loadGrants = useCallback(async () => {
    setLoading(true);
    setFailed(false);
    try {
      const idToken = await AuthService.getIdToken();
      if (!idToken) {
        setGrants([]);
        return;
      }
      const list = await AnswerRequestService.listLiveFileGrants(idToken, entry.id);
      setGrants(list);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, [entry.id]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoading(true);
    setFailed(false);
    void (async () => {
      try {
        const idToken = await AuthService.getIdToken();
        if (!active) return;
        if (!idToken) {
          setGrants([]);
          return;
        }
        const list = await AnswerRequestService.listLiveFileGrants(idToken, entry.id);
        if (!active) return;
        setGrants(list);
      } catch {
        if (active) setFailed(true);
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [open, entry.id]);

  const activeGrants = grants.filter((grant) => grant.status === "active");

  return (
    <Dialog modal open={open} onOpenChange={onOpenChange}>
      <TaskDialogContent
        size="form"
        data-one-type-scale="16-14-12"
        data-testid="files-share-access-dialog"
        srDescription="Review who has access to this file and open sharing or access controls."
      >
        <DialogHeader>
          <DialogTitle>Share and access</DialogTitle>
        </DialogHeader>
        <TaskSurfaceBody className="space-y-4">
          <div className="space-y-1">
            <p className="truncate text-sm font-medium text-foreground">{entry.name}</p>
            <p className="text-xs text-muted-foreground">
              Files stay private to your vault until you approve a request or share them directly.
            </p>
          </div>

          <section aria-label="People with access" className="space-y-2">
            <h3 className="text-xs font-medium text-muted-foreground">People with access</h3>
            {loading ? (
              <p role="status" className="text-sm text-muted-foreground">
                Checking access…
              </p>
            ) : failed ? (
              <div className="flex items-center justify-between gap-3 rounded-xl border border-border/70 px-3 py-2.5 text-sm">
                <span className="text-muted-foreground">Couldn’t load access list right now.</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="compact"
                  onClick={() => void loadGrants()}
                >
                  Retry
                </Button>
              </div>
            ) : activeGrants.length === 0 ? (
              <p className="rounded-xl border border-border/70 px-3 py-2.5 text-sm text-muted-foreground">
                Only you have access to this file right now.
              </p>
            ) : (
              <ul className="space-y-2">
                {activeGrants.map((grant) => {
                  const expires = formatGrantDate(grant.expiresAt);
                  const manageHref = buildConsentCenterHref("active", {
                    requestId: grant.requestId,
                  });
                  return (
                    <li
                      key={grant.grantId}
                      className="flex items-center justify-between gap-3 rounded-xl border border-border/70 px-3 py-2.5"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-foreground">
                          {grant.mode === "live" ? "Live shared access" : "Shared snapshot"}
                        </p>
                        <p className="truncate text-xs text-muted-foreground">
                          {grantStatusLabel(grant.status)} · Version {grant.currentRevision}
                          {expires ? ` · Until ${expires}` : ""}
                        </p>
                      </div>
                      <Button asChild variant="ghost" size="compact">
                        <Link href={manageHref} onClick={() => onOpenChange(false)}>
                          Manage
                        </Link>
                      </Button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button asChild variant="outline" size="compact">
              <Link href={ROUTES.ONE_MESSAGES} onClick={() => onOpenChange(false)}>
                Share in Messages
              </Link>
            </Button>
            <Button asChild variant="ghost" size="compact">
              <Link href={ROUTES.CONSENTS} onClick={() => onOpenChange(false)}>
                Open Consent Center
              </Link>
            </Button>
          </div>
        </TaskSurfaceBody>
        <DialogFooter>
          <Button type="button" variant="outline" size="compact" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        </DialogFooter>
      </TaskDialogContent>
    </Dialog>
  );
}
