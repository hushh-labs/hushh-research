"use client";

import connectTypography from "@hushh/morphy/ui/connect-type-scale.module.css";
import { TaskSurfaceHeader, TaskSurfaceToolbar, TaskSurfaceBody, TaskSurfaceFooter, useTaskSurfacePresentation, taskSurfaceStyles } from "@hushh/morphy/ui/task-surfaces";
import { SheetSearch } from "@/components/app-ui/sheet-parts";
import { connectPersonName } from "@/lib/connections/person-label";
import { cn } from "@/lib/utils";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";
import { Button } from "@/components/ui/button";
import { EmptyStateCard } from "@/components/one-location/redesign/contact-picker/atoms";
import { VirtualContactList } from "@/components/one-location/redesign/contact-picker/virtual-list";
import { PersonSearchInput } from "@/components/one-location/redesign/selectors";
import { circleInviteSelectionLimit } from "@/lib/one-location/circle-invite-contract";
import type {
  OneLocationCircleEligibleConnection,
  OneLocationCircleEligibleConnectionsPage,
} from "@/lib/one-location/types";
import { BLOCKED_CTA } from "./blocked-cta";
import { notifyCircleAddResult } from "./circle-grow-actions";
import { CirclePersonSelectionRow } from "./circle-person-selection-row";

export type CirclePeoplePageLoader = (
  circleId: string,
  options: { page: number; limit: number; query?: string },
) => Promise<OneLocationCircleEligibleConnectionsPage>;

/** Circle eligibility owns membership; SMS contributes only its shared picker UI. */
export type CreateCirclePeopleProps = {
  circleId: string;
  circleName: string;
  draftKey?: string;
  onCommitDraft?: (userIds: string[]) => Promise<{ circleId: string; added: string[] | null }>;
  active: boolean;
  onLoad: CirclePeoplePageLoader;
  onAdd: (circleId: string, userIds: string[]) => Promise<string[]>;
  onComplete: (circleId: string) => void;
  onBack: () => void;
  onSavingChange: (saving: boolean) => void;
};
export function useCreateCirclePeopleModel({ circleId, draftKey, active, onLoad, onAdd, onCommitDraft, onComplete, onSavingChange }: CreateCirclePeopleProps) {
  const scope = draftKey ?? circleId;
  const [query, setQuery] = useState("");
  const [lookupVersion, setLookupVersion] = useState(0);
  const [page, setPage] = useState(1);
  const [retry, setRetry] = useState(0);
  const [people, setPeople] = useState<OneLocationCircleEligibleConnection[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [capacity, setCapacity] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const selectionRef = useRef<string[]>(selected);
  const pagingRef = useRef(false);
  // Invalidate displayed results synchronously, before React commits a new
  // search or an earlier request's completion can reach the current owner.
  const lookup = useRef({ scope, query: "", revision: 0, ownerEpoch: 0 });
  const [owner, setOwner] = useState({ scope, epoch: 0 });
  const renderedRevision = lookupVersion;
  const ownsCurrentCircle = () => owner.scope === scope && lookup.current.scope === scope && owner.epoch === lookup.current.ownerEpoch;
  const mountedRef = useRef(true);
  const current = useCallback(() => mountedRef.current, []);
  const mutationPending = useCallback(() => inFlight.current, []);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const loaderRef = useRef(onLoad);
  useEffect(() => { loaderRef.current = onLoad; }, [onLoad]);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  useEffect(() => { if (active) headingRef.current?.focus(); }, [active]);
  useLayoutEffect(() => {
    if (lookup.current.scope !== scope) {
      lookup.current = { scope, query: "", revision: lookup.current.revision + 1, ownerEpoch: lookup.current.ownerEpoch + 1 };
      selectionRef.current = [];
      pagingRef.current = false;
      setOwner({ scope, epoch: lookup.current.ownerEpoch });
      setLookupVersion(lookup.current.revision);
    }
    setQuery(""); setPage(1); setPeople([]); setSelected(selectionRef.current); setCapacity(0); setHasMore(false); setFailed(false);
  }, [scope]);

  const lookupEnabled = Boolean(scope) && (!draftKey || active);
  useEffect(() => {
    if (!lookupEnabled) { setLoading(false); return; }
    if (owner.scope !== scope || lookup.current.scope !== scope || owner.epoch !== lookup.current.ownerEpoch || lookup.current.revision !== lookupVersion) return;
    let requestActive = true;
    const revision = lookup.current.revision;
    const currentLookup = () => requestActive && lookup.current.scope === scope && lookup.current.query === query && lookup.current.revision === revision;
    setLoading(true);
    setFailed(false);
    const timer = window.setTimeout(() => {
      void loaderRef.current(circleId, { page, limit: 50, query: query.trim() || undefined })
        .then((result) => {
          if (!currentLookup()) return;
          setPeople((current) => page === 1 ? result.eligibleConnections : [
            ...new Map([...current, ...result.eligibleConnections].map((person) => [person.userId, person])).values(),
          ]);
          setCapacity(result.remainingCapacity);
          setHasMore(result.hasMore);
        })
        .catch(() => { if (currentLookup()) setFailed(true); })
        .finally(() => { if (currentLookup()) { pagingRef.current = false; setLoading(false); } });
    }, query ? 200 : 0);
    return () => { requestActive = false; window.clearTimeout(timer); };
  }, [scope, lookupEnabled, circleId, page, query, retry, lookupVersion, owner]);

  const limit = circleInviteSelectionLimit(capacity);
  const finish = async (addSelected: boolean) => {
    if (!mountedRef.current || !ownsCurrentCircle() || selectionRef.current !== selected || inFlight.current || (addSelected && (!selected.length || selected.length > limit))) return;
    const ownerEpoch = owner.epoch;
    inFlight.current = true;
    setSaving(true);
    onSavingChange(true);
    try {
      const result = onCommitDraft
        ? await onCommitDraft(addSelected ? selected : [])
        : { circleId, added: addSelected ? await onAdd(circleId, selected) : null };
      if (mountedRef.current && lookup.current.scope === scope && lookup.current.ownerEpoch === ownerEpoch) {
        if (result.added) {
          notifyCircleAddResult(
            result.added.length,
            selected.length,
            "Circle members updated.",
          );
        }
        onComplete(result.circleId);
      }
    } catch (error) {
      if (!mountedRef.current || lookup.current.scope !== scope || lookup.current.ownerEpoch !== ownerEpoch) return;
      toast.error(onCommitDraft && error instanceof Error
        ? error.message
        : "Could not add those people. Try again or add people later.", { className: connectTypography.toast });
    } finally {
      inFlight.current = false;
      if (mountedRef.current) {
        setSaving(false);
        onSavingChange(false);
      }
    }
  };

  const changeQuery = (next: string) => {
    if (!mountedRef.current || !ownsCurrentCircle() || inFlight.current || lookup.current.query === next) return;
    lookup.current = { ...lookup.current, query: next, revision: lookup.current.revision + 1 };
    pagingRef.current = false;
    setQuery(next); setLookupVersion(lookup.current.revision); setPage(1); setPeople([]); setHasMore(false); setLoading(true);
  };
  const add = (id: string) => {
    if (mountedRef.current && ownsCurrentCircle() && lookup.current.revision === renderedRevision && !inFlight.current && people.some(person => person.userId === id)) {
      const current = selectionRef.current;
      if (!current.includes(id) && current.length < limit) { selectionRef.current = [...current, id]; setSelected(selectionRef.current); }
    }
  };
  const remove = (id: string) => { if (mountedRef.current && ownsCurrentCircle() && !inFlight.current) { selectionRef.current = selectionRef.current.filter(value => value !== id); setSelected(selectionRef.current); } };
  return { query, page, people, selected, capacity, limit, hasMore, loading, failed, saving, headingRef, finish,
    changeQuery, add, remove, retry: () => { if (ownsCurrentCircle() && lookup.current.revision === renderedRevision) setRetry(value => value + 1); },
    more: () => { if (ownsCurrentCircle() && lookup.current.revision === renderedRevision && !inFlight.current && !pagingRef.current && !loading && hasMore) { pagingRef.current = true; setPage(value => value + 1); } },
    current, mutationPending };
}
export type CreateCirclePeopleModel = ReturnType<
  typeof useCreateCirclePeopleModel
>;
export function CreateCirclePeopleStep(props: CreateCirclePeopleProps) {
  return (
    <CreateCirclePeopleBody
      {...props}
      model={useCreateCirclePeopleModel(props)}
    />
  );
}
export function CreateCirclePeopleBody({
  circleName: _circleName,
  onBack,
  onCommitDraft,
  model,
}: CreateCirclePeopleProps & { model: CreateCirclePeopleModel }) {
  const {
    query,
    page,
    people,
    selected,
    limit,
    hasMore,
    loading,
    failed,
    saving,
    headingRef,
    finish,
    changeQuery,
    add,
    remove,
    retry,
    more,
  } = model;
  const inTaskSurface = useTaskSurfacePresentation();
  const Header = inTaskSurface ? TaskSurfaceHeader : "header";
  const Toolbar = inTaskSurface ? TaskSurfaceToolbar : "div";
  const Body = inTaskSurface ? TaskSurfaceBody : "div";
  const Footer = inTaskSurface ? TaskSurfaceFooter : "footer";
  return (
    <section
      data-profile-type-scale={inTaskSurface ? undefined : "circles"}
      className={inTaskSurface ? "contents" : "motion-step-enter flex min-h-0 flex-1 flex-col gap-3"}
      aria-labelledby="create-circle-people-heading"
    >
      <Header className={inTaskSurface ? undefined : "shrink-0 space-y-1 pr-6"}>
        <h2
          data-profile-role="dialog-title"
          id="create-circle-people-heading"
          tabIndex={-1}
          ref={headingRef}
          className="text-xl font-semibold outline-none"
        >
          Add people
        </h2>
      </Header>
      <Toolbar className={inTaskSurface ? undefined : "contents"}>
      <div className="flex shrink-0 items-center gap-3">
        <div className="min-w-0 flex-1">
          {inTaskSurface ? (
            <SheetSearch value={query} onValueChange={changeQuery} placeholder="Search people" />
          ) : (
            <PersonSearchInput
              value={query}
              onChange={changeQuery}
              placeholder="Search people"
            />
          )}
        </div>
        {limit > 0 ? (
          <span
            data-testid="create-circle-people-counter"
            role="status"
            className="shrink-0 text-[13px] font-medium tabular-nums text-[color:var(--app-secondary-label)]"
          >
            {selected.length}/{limit}
          </span>
        ) : !loading && !failed ? (
          <span
            data-testid="create-circle-people-counter"
            role="status"
            className="shrink-0 text-[12px] font-medium text-[color:var(--app-secondary-label)]"
          >
            Full
          </span>
        ) : null}
      </div>
      </Toolbar>
      <Body className={inTaskSurface ? undefined : "contents"}>
      {loading && page === 1 ? (
        <p data-profile-role="description"
          role="status"
          className="py-8 text-center text-[12px] text-muted-foreground"
        >
          Loading contacts
        </p>
      ) : failed ? (
        <div className="space-y-2">
          <EmptyStateCard message="Could not load your contacts." />
          <Button type="button" variant="text" onClick={retry}>
            Try again
          </Button>
        </div>
      ) : people.length ? (
        <VirtualContactList
          items={people}
          getKey={(person) => person.userId}
          ariaLabel="Contacts to add"
          presentation="cards"
          scrollClassName="min-h-0 max-h-[min(40dvh,360px)] flex-1 overflow-y-auto overscroll-contain divide-y divide-[color:var(--app-separator)]"
          itemClassName="border-b border-[color:var(--app-separator)] last:border-b-0"
          renderItem={(person) => {
            const checked = selected.includes(person.userId);
            return (
              <CirclePersonSelectionRow
                person={person}
                selected={checked}
                disabled={saving || (!checked && selected.length >= limit)}
                description={person.email?.trim() || null}
                ariaLabel={`${checked ? "Remove" : "Add"} ${connectPersonName(person)}`}
                onToggle={() =>
                  checked ? remove(person.userId) : add(person.userId)
                }
              />
            );
          }}
        />
      ) : (
        <EmptyStateCard
          message={
            query.trim()
              ? "No contacts match that name."
              : "No connections to add yet. You can add people later."
          }
        />
      )}
      {hasMore && !failed ? (
        <Button
          type="button"
          variant="text"
          disabled={loading || saving}
          onClick={more}
        >
          {loading ? <span role="status">Loading</span> : "Load more contacts"}
        </Button>
      ) : null}
      </Body>
      <Footer className={inTaskSurface ? taskSurfaceStyles.createPeopleFooter : "flex shrink-0 flex-col items-center gap-2.5 pt-2"}>
        <Button
          type="button"
          size="standard"
          className={cn(
            "min-w-[180px] rounded-full px-6",
            BLOCKED_CTA,
          )}
          disabled={
            saving || ((!onCommitDraft || selected.length > 0) && (loading || !selected.length || selected.length > limit))
          }
          isLoading={saving}
          onClick={() => void finish(!onCommitDraft || selected.length > 0)}
        >
          {onCommitDraft
            ? "Create Circle"
            : `Add ${selected.length === 1 ? "1 person" : selected.length > 1 ? `${selected.length} people` : "people"}`}
        </Button>
        <div className="flex items-center justify-center gap-4">
          <button
            type="button"
            disabled={saving}
            onClick={onBack}
            className="text-[14px] font-medium text-[color:var(--app-secondary-label)] transition-colors hover:text-foreground hover:underline disabled:opacity-50"
          >
            Back
          </button>
          {!onCommitDraft ? (
            <button
              type="button"
              disabled={saving}
              onClick={() => void finish(false)}
              className="text-[14px] font-medium text-[color:var(--app-accent)] transition-colors hover:underline disabled:opacity-50"
            >
              Add people later
            </button>
          ) : null}
        </div>
      </Footer>
    </section>
  );
}
