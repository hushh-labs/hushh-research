"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Loader2, UsersRound } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { circleSharePickerCountLabel } from "@/lib/one-location/circle-member-count";
import { executePrivateCheckIn } from "@/lib/one-location/command-private-check-in";
import { OneLocationStateResource } from "@/lib/one-location/one-location-state-resource";
import { OneLocationService } from "@/lib/one-location/service";
import { isShareReadyRecipient } from "@/lib/one-location/share-recipient-selection";
import { isShareableLocationCircle } from "@/lib/one-location/system-circles";
import { formatShareEndsAt } from "@/lib/one-location/share-countdown";
import type {
  OneLocationCircleSummary,
  OneLocationEncryptedEnvelope,
  OneLocationRecipient,
  PlainLocationPoint,
} from "@/lib/one-location/types";
import { cn } from "@/lib/utils";

const PRIVATE_CHECK_IN_DURATIONS = [
  { value: "0.25", label: "15 min" },
  { value: "0.5", label: "30 min" },
  { value: "1", label: "1 hour" },
  { value: "2", label: "2 hours" },
] as const;

export function PrivateCheckInPanel({
  ownerId,
  vaultOwnerToken,
  initialPlaceName,
  captureCurrentPosition,
  onDone,
}: {
  ownerId: string | null;
  vaultOwnerToken: string | null;
  initialPlaceName?: string | null;
  captureCurrentPosition: (options?: {
    maxAgeMs?: number;
    fresh?: boolean;
    requireMeasurement?: boolean;
    fastNetworkFallback?: boolean;
  }) => Promise<PlainLocationPoint>;
  onDone?: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [recipients, setRecipients] = useState<OneLocationRecipient[]>([]);
  const [circles, setCircles] = useState<OneLocationCircleSummary[]>([]);
  const [selectedRecipientIds, setSelectedRecipientIds] = useState<string[]>([]);
  const [selectedCircleId, setSelectedCircleId] = useState<string | null>(null);
  const [circleBusyId, setCircleBusyId] = useState<string | null>(null);
  const [durationHours, setDurationHours] = useState<string>("1");
  const [placeNote, setPlaceNote] = useState<string>(() =>
    initialPlaceName?.trim() ? `Checked in at ${initialPlaceName.trim()}` : "",
  );
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [receipt, setReceipt] = useState<{
    recipients: string;
    note: string;
    endsAtLabel: string;
  } | null>(null);
  const mountedRef = useRef(true);
  const envelopeCacheRef = useRef(new Map<string, OneLocationEncryptedEnvelope>());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!initialPlaceName?.trim()) return;
    setPlaceNote((current) =>
      current.trim() ? current : `Checked in at ${initialPlaceName.trim()}`,
    );
  }, [initialPlaceName]);

  useEffect(() => {
    if (!ownerId || !vaultOwnerToken) {
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    setLoadError(null);
    void OneLocationStateResource.load(ownerId, () =>
      OneLocationService.getState(vaultOwnerToken),
    )
      .then((state) => {
        if (!active) return;
        setRecipients(state.recipients ?? []);
        setCircles((state.circles ?? []).filter((circle) => isShareableLocationCircle(circle)));
      })
      .catch(() => {
        if (active) setLoadError("Couldn’t load your people and circles.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [ownerId, vaultOwnerToken]);

  const readyRecipients = useMemo(
    () => recipients.filter(isShareReadyRecipient),
    [recipients],
  );

  const filteredRecipients = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return readyRecipients;
    return readyRecipients.filter((person) =>
      (person.displayName || "").toLowerCase().includes(q),
    );
  }, [readyRecipients, search]);

  const selectedCircle = useMemo(
    () => circles.find((circle) => circle.id === selectedCircleId) ?? null,
    [circles, selectedCircleId],
  );

  const toggleRecipient = (userId: string) => {
    setSelectedCircleId(null);
    setSelectedRecipientIds((current) =>
      current.includes(userId)
        ? current.filter((id) => id !== userId)
        : [...current, userId],
    );
  };

  const handleSelectCircle = async (circle: OneLocationCircleSummary) => {
    if (!vaultOwnerToken || !ownerId || circleBusyId) return;
    if (selectedCircleId === circle.id) {
      setSelectedCircleId(null);
      setSelectedRecipientIds([]);
      return;
    }
    setCircleBusyId(circle.id);
    setSubmitError(null);
    try {
      const page = await OneLocationService.listCircleMembersPage({
        vaultOwnerToken,
        circleId: circle.id,
        page: 1,
        limit: 50,
      });
      if (!mountedRef.current) return;
      const memberIds = new Set(
        page.items.filter((member) => member.userId !== ownerId).map((member) => member.userId),
      );
      const readyIds = readyRecipients
        .filter((recipient) => memberIds.has(recipient.userId))
        .map((recipient) => recipient.userId);
      if (!readyIds.length) {
        setSubmitError(`${circle.name} has no other members ready for a private check-in yet.`);
        return;
      }
      setSelectedCircleId(circle.id);
      setSelectedRecipientIds(readyIds);
    } catch {
      if (mountedRef.current) {
        setSubmitError(`Couldn’t load members for ${circle.name}.`);
      }
    } finally {
      if (mountedRef.current) setCircleBusyId(null);
    }
  };

  const handleSubmit = async () => {
    if (!ownerId || !vaultOwnerToken || submitting || !selectedRecipientIds.length) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const point = await captureCurrentPosition({
        maxAgeMs: 30_000,
        requireMeasurement: true,
        fastNetworkFallback: true,
      });
      if (!mountedRef.current) return;
      const confirmedAt = new Date().toISOString();
      const sourceCircleId =
        selectedCircle && selectedCircle.systemKind !== "trusted"
          ? selectedCircle.id
          : null;
      const result = await executePrivateCheckIn({
        ownerId,
        token: vaultOwnerToken,
        recipients: readyRecipients,
        envelopeCache: envelopeCacheRef.current,
        isCurrent: () => mountedRef.current,
        request: {
          recipientIds: selectedRecipientIds,
          durationHours,
          message: placeNote.trim() || "I've checked in here, let's catch up",
          point,
          clientOperationId: crypto.randomUUID(),
          confirmedAt,
          sourceCircleId,
        },
      });
      if (!mountedRef.current) return;
      if (!result.succeededRecipientIds.length) {
        setSubmitError("Couldn’t send your private check-in. Try again.");
        return;
      }
      const names = readyRecipients
        .filter((person) => result.succeededRecipientIds.includes(person.userId))
        .map((person) => person.displayName);
      const hours = Number(durationHours) || 1;
      const endsAtLabel = formatShareEndsAt(Date.now() + Math.round(hours * 60) * 60_000);
      CacheSyncService.onOneLocationStateMutated(ownerId, ["workspace"]);
      setReceipt({
        recipients: names.join(", "),
        note: placeNote.trim() || "I've checked in here, let's catch up",
        endsAtLabel,
      });
      toast.success(`Check-in sent to ${names.join(", ")}.`);
    } catch (error) {
      if (!mountedRef.current) return;
      setSubmitError(
        error instanceof Error
          ? error.message
          : "Couldn’t send your private check-in. Try again.",
      );
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  if (receipt) {
    return (
      <div className="space-y-4 py-2" data-testid="one-location-private-check-in-receipt">
        <div className="rounded-2xl border border-emerald-500/30 bg-emerald-500/10 p-4 text-sm">
          <p className="font-semibold text-foreground">Private check-in sent</p>
          <p className="mt-1 text-muted-foreground">
            <strong className="text-foreground">Recipients:</strong> {receipt.recipients}
          </p>
          <p className="mt-1 text-muted-foreground">
            <strong className="text-foreground">Note:</strong> {receipt.note}
          </p>
          <p className="mt-1 text-muted-foreground">
            <strong className="text-foreground">Visible until:</strong> {receipt.endsAtLabel} (no continuous live tracking)
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="rounded-full"
            onClick={() => setReceipt(null)}
          >
            Send another
          </Button>
          {onDone ? (
            <Button type="button" size="sm" className="rounded-full" onClick={onDone}>
              Done
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4 py-1" data-testid="one-location-private-check-in-panel">
      <p className="text-sm text-muted-foreground">
        Send your check-in pin, directions, and note only to selected people or a Circle.
      </p>

      {loading ? (
        <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading people and circles…
        </div>
      ) : loadError ? (
        <p role="alert" className="text-sm text-destructive">
          {loadError}
        </p>
      ) : (
        <>
          {circles.length > 0 ? (
            <div className="space-y-2">
              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Circles
              </p>
              <div className="flex flex-wrap gap-2">
                {circles.map((circle) => {
                  const selected = selectedCircleId === circle.id;
                  const empty = circle.memberCount <= 1;
                  return (
                    <button
                      key={circle.id}
                      type="button"
                      disabled={empty || circleBusyId === circle.id}
                      onClick={() => void handleSelectCircle(circle)}
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50",
                        selected
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-border bg-background text-foreground hover:bg-muted",
                      )}
                    >
                      <UsersRound className="h-3.5 w-3.5" />
                      <span>{circle.name}</span>
                      <span className="opacity-75">
                        ({circleSharePickerCountLabel(circle)})
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          <div className="space-y-2">
            <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              People
            </p>
            {readyRecipients.length > 5 ? (
              <Input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search connections"
                className="h-9 text-sm"
              />
            ) : null}
            {filteredRecipients.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No ready connections found.
              </p>
            ) : (
              <div className="max-h-48 space-y-1.5 overflow-y-auto pr-1">
                {filteredRecipients.map((person) => {
                  const checked = selectedRecipientIds.includes(person.userId);
                  return (
                    <button
                      key={person.userId}
                      type="button"
                      onClick={() => toggleRecipient(person.userId)}
                      className={cn(
                        "flex w-full items-center justify-between rounded-xl border px-3 py-2 text-left text-sm transition-colors",
                        checked
                          ? "border-primary bg-primary/10 text-foreground"
                          : "border-border/70 bg-background text-foreground hover:bg-muted/50",
                      )}
                    >
                      <span className="truncate font-medium">{person.displayName}</span>
                      {checked ? <Check className="h-4 w-4 shrink-0 text-primary" /> : null}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="space-y-2">
            <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Visible for
            </p>
            <div className="flex flex-wrap gap-2">
              {PRIVATE_CHECK_IN_DURATIONS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => setDurationHours(option.value)}
                  className={cn(
                    "rounded-full border px-3 py-1.5 text-xs font-medium transition-colors",
                    durationHours === option.value
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-background text-foreground hover:bg-muted",
                  )}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="one-location-private-check-in-note"
              className="text-xs font-semibold uppercase tracking-wide text-muted-foreground"
            >
              Place or note
            </label>
            <Textarea
              id="one-location-private-check-in-note"
              value={placeNote}
              onChange={(event) => setPlaceNote(event.target.value.slice(0, 120))}
              placeholder="Checked in at Office"
              rows={2}
              className="text-sm"
            />
          </div>

          {submitError ? (
            <p role="alert" className="text-sm text-destructive">
              {submitError}
            </p>
          ) : null}

          <Button
            type="button"
            disabled={submitting || !selectedRecipientIds.length}
            onClick={() => void handleSubmit()}
            className="w-full rounded-full"
            data-testid="one-location-private-check-in-submit"
          >
            {submitting ? (
              <>
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                Sending check-in…
              </>
            ) : (
              "Send private check-in"
            )}
          </Button>
        </>
      )}
    </div>
  );
}
