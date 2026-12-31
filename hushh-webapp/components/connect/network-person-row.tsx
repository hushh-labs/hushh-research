"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useAuth } from "@/hooks/use-auth";
import { cn } from "@/lib/utils";
import { Check } from "@/components/icons";
import { ConnectionPersonAvatar } from "@/components/connections/connection-person-avatar";
import { Button } from "@hushh/morphy/ui/button";
import { CONNECT_ROW_ACTION_CLASSNAME } from "./connect-row-action";
import { DirectoryMutualLine } from "@/components/connect/connect-person-row";
import { ConnectionsService, type NetworkPerson } from "@/lib/services/connections-service";
import { connectPersonName } from "@/lib/connections/person-label";
import { openPersonProfilePreview } from "@/lib/connections/person-profile-preview";
import { getAuthSessionGeneration } from "@/lib/auth/session-owner";

/** Independent action/profile controls: connecting never opens or selects a profile. */
export function NetworkPersonRow({ person, onOpen, onRemember, onConnect, connecting, connectionError }: {
  person: NetworkPerson; onOpen: (element: HTMLButtonElement) => void; onRemember: () => void;
  onConnect: () => void; connecting: boolean; connectionError?: string;
}) {
  const { user } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const name = connectPersonName(person);
  const suggestionId = useId();
  const status = person.relationship ?? (person.networkDegree === 1 ? "connected" : undefined);
  const current = (generation: ReturnType<typeof getAuthSessionGeneration>) => mounted.current && generation === getAuthSessionGeneration();
  const openMutual = async (element: HTMLElement) => {
    if (pending.current) return;
    onRemember();
    const count = person.mutualConnectionCount ?? 0;
    const previewRef = person.mutualConnectionPreviews?.[0]?.publicPersonRef ?? person.mutualConnectionPreview?.publicPersonRef;
    if (count > 1) { openPersonProfilePreview({ personRef: person.publicPersonRef, networkList: "mutuals", presentation: "connect" }, element); return; }
    if (previewRef) { openPersonProfilePreview({ personRef: previewRef, presentation: "connect" }, element); return; }
    if (!user) return;
    const generation = getAuthSessionGeneration();
    pending.current = true; setBusy(true); setError(null);
    try {
      const token = await user.getIdToken();
      if (!current(generation)) return;
      const result = await ConnectionsService.listMutualConnections({ personRef: person.publicPersonRef, idToken: token, page: 1 });
      if (!current(generation)) return;
      if (result.totalCount > 1) openPersonProfilePreview({ personRef: person.publicPersonRef, networkList: "mutuals", presentation: "connect" }, element);
      else if (result.items[0]) openPersonProfilePreview({ personRef: result.items[0].publicPersonRef, presentation: "connect" }, element);
      else setError("This mutual connection is unavailable.");
    } catch { if (current(generation)) setError("Could not open mutual connections. Please try again."); }
    finally { if (current(generation)) { pending.current = false; setBusy(false); } }
  };
  const hasMutuals = (person.mutualConnectionCount ?? 0) > 0;
  const trailingClassName = "col-span-full mb-1.5 justify-self-end @min-[17rem]:mb-0 @min-[17rem]:col-span-1 @min-[17rem]:col-start-2 @min-[17rem]:row-start-1";
  return <li className="relative @container grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 py-2.5 after:pointer-events-none after:absolute after:bottom-0 after:start-[3.25rem] after:end-0 after:h-px after:bg-[color:var(--app-separator)] after:content-[''] last:after:hidden">
    <div className="relative col-span-full flex min-h-10 min-w-0 flex-col justify-center @min-[17rem]:col-span-1">
      <button
        type="button"
        data-network-person={person.publicPersonRef}
        aria-label={`Open ${name}'s profile`}
        aria-describedby={person.suggestionReason ? suggestionId : undefined}
        className={cn(
          "group/network-person flex w-full min-w-0 items-center rounded-lg ps-[3.25rem] text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:opacity-80",
          hasMutuals ? "py-0.5" : "min-h-10 py-0.5",
        )}
        onClick={event => onOpen(event.currentTarget)}
      >
        <span className="absolute start-0 top-1/2 -translate-y-1/2">
          <ConnectionPersonAvatar label={name} photoUrl={person.photoUrl} size="list" className="!size-10" />
        </span>
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
          <span data-connect-role="name" dir="auto" className="min-w-0 text-[15px] leading-snug font-semibold text-[color:var(--app-label)] group-hover/network-person:text-[color:var(--app-accent)] [overflow-wrap:anywhere]">{name}</span>
          {person.suggestionReason ? <span id={suggestionId} className="basis-full text-xs leading-snug text-muted-foreground">
            Suggested · {person.suggestionReason === "verified_advisor" ? "Verified advisor" : person.suggestionReason === "name_match" ? "Name match" : "Discover someone new"}
          </span> : null}
        </span>
      </button>
      <DirectoryMutualLine
        person={person}
        networkPersonRef={person.publicPersonRef}
        className="ui-text-row-description ms-[3.25rem] min-h-0 items-center py-0.5 text-[13px] leading-snug text-[color:var(--app-secondary-label)]"
        onOpenMutual={element => void openMutual(element)}
      />
    </div>
    {status === "none" ? <Button variant="none" effect="fade" size="compact" type="button" data-network-person={person.publicPersonRef} data-network-focus="connect" aria-label={`Connect with ${name}`} disabled={busy || connecting} data-connect-role="action" className={cn(CONNECT_ROW_ACTION_CLASSNAME, trailingClassName)} onClick={onConnect}><span data-slot="connect-row-action-pill" className="inline-flex min-h-8 items-center justify-center rounded-full bg-[color:var(--app-accent)] px-4 text-[13px] font-semibold text-[color:var(--app-accent-fg)] transition-colors hover:bg-[color:var(--app-accent-hover)]">{connecting ? "Sending" : "Connect"}</span></Button>
      : status === "pending_incoming" ? <Button variant="none" effect="fade" size="compact" type="button" data-network-person={person.publicPersonRef} data-network-focus="request" data-connect-role="action" className={cn(CONNECT_ROW_ACTION_CLASSNAME, trailingClassName)} onClick={event => onOpen(event.currentTarget)}><span data-slot="connect-row-action-pill" className="inline-flex min-h-8 items-center justify-center rounded-full bg-[color:var(--app-accent-surface)] px-3.5 text-[13px] font-semibold text-[color:var(--app-accent)] transition-colors hover:bg-[color:var(--app-accent-ring)]">View request</span></Button>
      : status === "connected" ? <span data-connect-role="description" className={cn("inline-flex items-center justify-end gap-1 whitespace-nowrap text-[13px] font-medium leading-snug text-[color:var(--app-secondary-label)]", trailingClassName)}><Check aria-hidden="true" className="size-3.5 shrink-0" />Connected</span>
      : status === "pending_outgoing" ? <span data-connect-role="description" className={cn("whitespace-nowrap text-end text-[13px] font-medium leading-snug text-[color:var(--app-secondary-label)]", trailingClassName)}>Request sent</span> : null}
    {error ? <p data-connect-role="description" role="alert" className="col-span-full text-[12px] text-destructive">{error}</p> : null}
    {connectionError ? <p data-connect-role="description" role="alert" className="col-span-full text-[12px] text-destructive">{connectionError}</p> : null}
  </li>;
}
