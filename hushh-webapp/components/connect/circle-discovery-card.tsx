"use client";
import { useId, useState } from "react";
import { ChevronDown, X } from "@/components/icons";
import { Button } from "@hushh/morphy/ui/button";
import type { ConnectionSummaryEntry } from "@/lib/services/connections-service";
import type { OneLocationCircleMember } from "@/lib/one-location/types";
import {
  CIRCLE_STARTERS,
  findStarterCircle,
  type CircleStarter,
  type CircleStarterId,
  type ConnectCirclesSnapshot,
} from "./circle-discovery";
import styles from "./connect-workspace.module.css";

export type CircleDiscoveryCardProps = {
  ownerName: string;
  ownerPhotoUrl?: string | null;
  connections: readonly ConnectionSummaryEntry[];
  totalCount: number;
  loading: boolean;
  error: boolean;
  snapshot: ConnectCirclesSnapshot;
  loadCircleMembers?: (
    circleId: string,
  ) => Promise<readonly OneLocationCircleMember[]>;
  creating: CircleStarterId | null;
  onFindPeople: () => void;
  onCreateCircle: () => void;
  onUseStarter: (starter: CircleStarter) => void;
  onOpenCircle: (circleId: string) => void;
  onRetry: () => void;
  onRetryCircles: () => void;
  onSetupCircles: () => void;
};

export function useCircleDiscoveryCardModel({
  snapshot,
  creating,
  onUseStarter,
  onRetryCircles,
  onSetupCircles,
}: CircleDiscoveryCardProps) {
  const contentId = useId();
  const [userExpanded, setUserExpanded] = useState<boolean | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [hidden, setHidden] = useState<CircleStarterId[]>([]);
  const unavailable = !snapshot.loading && Boolean(snapshot.error);
  const needsSetup = !snapshot.loading && !snapshot.available && !unavailable;
  const customCircleCount = snapshot.circles.filter(
    (circle) =>
      !circle.isSystem &&
      circle.systemKind !== "trusted" &&
      circle.systemKind !== "sms",
  ).length;
  const expanded = userExpanded ?? customCircleCount <= 2;
  const suggestions = CIRCLE_STARTERS.filter(
    (starter) =>
      !hidden.includes(starter.id) &&
      !findStarterCircle(snapshot.circles, starter),
  );
  return {
    snapshot,
    creating,
    onUseStarter,
    onRetryCircles,
    onSetupCircles,
    contentId,
    expanded,
    showAll,
    toggleShowAll: () => setShowAll((value) => !value),
    toggle: () => setUserExpanded((current) => !(current ?? customCircleCount <= 2)),
    hidden,
    restore: () => setHidden([]),
    hide: (id: CircleStarterId) => setHidden((current) => [...current, id]),
    unavailable,
    needsSetup,
    suggestions,
  };
}
export type CircleDiscoveryCardModel = ReturnType<typeof useCircleDiscoveryCardModel>;
export function CircleDiscoveryCard(props: CircleDiscoveryCardProps) {
  return <CircleDiscoveryCardBody model={useCircleDiscoveryCardModel(props)} />;
}
export function CircleDiscoveryCardBody({ model }: { model: CircleDiscoveryCardModel }) {
  const {
    snapshot,
    creating,
    onUseStarter,
    onRetryCircles,
    onSetupCircles,
    contentId,
    expanded,
    showAll,
    toggleShowAll,
    toggle,
    hidden,
    restore,
    hide,
    unavailable,
    needsSetup,
    suggestions,
  } = model;
  const visibleSuggestions = showAll ? suggestions : suggestions.slice(0, 3);
  const remainingCount = Math.max(0, suggestions.length - visibleSuggestions.length);
  return (
    <section
      data-testid="connect-living-connections"
      data-circle-discovery-card=""
      className={styles.ideas}
    >
      <div className={styles.ideaHeader}>
        <h3 data-connect-role="section" className={styles.ideaHeading}>Suggested circles</h3>
        <div className="flex items-center gap-1">
          {hidden.length ? (
            <Button
              type="button"
              variant="plain"
              size="compact"
              className={`min-h-11 ${styles.quietAction}`}
              onClick={restore}
            >
              Restore hidden
            </Button>
          ) : null}
          <button
            type="button"
            className={styles.ideaToggle}
            aria-expanded={expanded}
            aria-controls={contentId}
            aria-label={expanded ? "Hide Circle ideas" : "Show Circle ideas"}
            onClick={toggle}
          >
            <span>{expanded ? "Hide" : "Show"}</span>
            <ChevronDown
              aria-hidden="true"
              className={`size-3.5 transition-transform motion-reduce:transition-none ${expanded ? "rotate-180" : ""}`}
            />
          </button>
        </div>
      </div>
      {expanded ? (
        <div
          id={contentId}
          data-circle-discovery-content=""
          className={styles.circleGroup}
        >
          {visibleSuggestions.map((starter) => (
            <div
              key={starter.id}
              className={styles.ideaRow}
              data-testid={`circle-starter-${starter.id}`}
            >
              <button
                type="button"
                disabled={snapshot.loading || Boolean(creating) || unavailable}
                onClick={() =>
                  needsSetup ? onSetupCircles() : onUseStarter(starter)
                }
                aria-label={`Setup ${starter.label} circle`}
                className="flex flex-1 items-center justify-between gap-3 text-left"
              >
                <span className="min-w-0 flex-1">
                  <strong>
                    {creating === starter.id ? "Creating…" : starter.label}
                  </strong>
                  <small>{starter.description}</small>
                </span>
                <span
                  aria-hidden="true"
                  className="shrink-0 text-[13px] font-semibold text-[color:var(--app-accent)]"
                >
                  + Add
                </span>
              </button>
              <Button
                type="button"
                variant="plain"
                size="icon-touch"
                className="min-h-11 min-w-11 shrink-0 text-[color:var(--app-secondary-label)]"
                aria-label={`Hide ${starter.label} suggestion`}
                disabled={Boolean(creating)}
                onClick={() => hide(starter.id)}
              >
                <X aria-hidden="true" className="size-4" />
              </Button>
            </div>
          ))}
          {remainingCount > 0 || (showAll && suggestions.length > 3) ? (
            <button
              type="button"
              onClick={toggleShowAll}
              className="flex min-h-11 w-full items-center justify-center border-t border-[color:var(--app-separator)] px-4 text-[13px] font-semibold text-[color:var(--app-accent)] transition-colors hover:bg-[color:var(--app-neutral-fill)]"
            >
              {remainingCount > 0
                ? `Show ${remainingCount} more ${remainingCount === 1 ? "idea" : "ideas"}`
                : "Show fewer ideas"}
            </button>
          ) : null}
          {!suggestions.length ? (
            <p className="px-4 py-4 text-xs text-muted-foreground">
              No suggestions to show.
            </p>
          ) : null}
          {unavailable ? (
            <div className="border-t border-[color:var(--app-separator)] px-4 py-1">
              <Button
                type="button"
                variant="plain"
                size="compact"
                className="min-h-11"
                onClick={onRetryCircles}
              >
                Retry circles
              </Button>
            </div>
          ) : null}
          {needsSetup ? (
            <div className="border-t border-[color:var(--app-separator)] px-4 py-1">
              <Button
                type="button"
                variant="plain"
                size="compact"
                className="min-h-11"
                onClick={onSetupCircles}
              >
                Finish setting up One
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
