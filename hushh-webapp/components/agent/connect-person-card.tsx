"use client";

import type { ReactNode } from "react";
import { ConnectionPersonAvatar } from "@/components/connections/connection-person-avatar";
import { Button } from "@/components/ui/button";
import {
  awaitsConnectAnswer,
  type ConnectCardPerson,
  type ConnectCardStatus,
  type PendingRequestAction,
} from "@/lib/agent/connect-person-card";

export type ConnectPersonCardProps = {
  people: ConnectCardPerson[];
  /** Where each person stands. The workspace owns it; this card keeps no answer of its own. */
  statusOf: (person: ConnectCardPerson) => ConnectCardStatus;
  /** Sends one request to each of these people, who are all still waiting for an answer. */
  onSend: (people: ConnectCardPerson[]) => void;
  onDecline: (people: ConnectCardPerson[]) => void;
  onOpenConnect: () => void;
  onPending?: (person: ConnectCardPerson, action: PendingRequestAction) => void;
  reviewPulse?: boolean;
  reviewNudge?: string | null;
  footer?: ReactNode;
};

function statusText(person: ConnectCardPerson, status: ConnectCardStatus): string {
  switch (status.kind) {
    case "accepting": return "Accepting…";
    case "rejecting": return "Declining…";
    case "cancelling": return "Cancelling…";
    case "chooseSharing": return "Connect without sharing information?";
    case "expired": return status.message;
    case "accepted": return "Connected";
    case "rejected": return "Request declined";
    case "cancelled": return "Request cancelled";
  }
  if (status.kind === "sent") return "Request sent";
  if (status.kind === "declined") return "No request sent";
  if (person.relationship === "pending_outgoing") return "Request pending";
  if (person.relationship === "pending_incoming") return "Wants to connect";
  return "On Hussh · Not connected yet";
}

const names = (people: readonly ConnectCardPerson[]) => people.map((person) => person.name).join(", ");

function publicLine(person: ConnectCardPerson): string {
  const mutual = person.mutualConnections;
  return [
    person.role,
    mutual ? `${mutual} mutual ${mutual === 1 ? "connection" : "connections"}` : null,
  ].filter(Boolean).join(" · ");
}

/** One compact profile per person One found on Hussh, and one answer for everyone still waiting. */
export function ConnectPersonCard({
  people,
  statusOf,
  onSend,
  onDecline,
  onOpenConnect,
  onPending,
  reviewPulse = false,
  reviewNudge = null,
  footer,
}: ConnectPersonCardProps) {
  const waiting = people.filter(
    (person) => person.relationship === "none" && awaitsConnectAnswer(statusOf(person)),
  );
  const anySending = people.some((person) => statusOf(person).kind === "sending");
  const asked = waiting.length ? waiting : people.filter((person) => statusOf(person).kind === "sending");

  return (
    <section
      aria-label={people.length === 1 ? `Connect with ${people[0]!.name}` : "People to connect with"}
      className="rounded-[var(--app-card-radius-standard)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-standard,var(--app-card-surface-default-solid))] p-3.5"
      data-testid="connect-person-card"
    >
      <ul className="space-y-3.5">
        {people.map((person) => {
          const status = statusOf(person);
          const failed = status.kind === "failed" ? status : null;
          const line = publicLine(person);
          // With several people, one can be left out before the rest are sent.
          const canSkip = waiting.length > 1 && waiting.includes(person);
          return (
            <li key={person.personRef} data-testid="connect-person-card-row" data-status={status.kind}>
              <div className="flex items-center gap-3">
                <ConnectionPersonAvatar photoUrl={person.photoUrl} label={person.name} size="list" />
                <div className="min-w-0 flex-1">
                  <p className="break-words text-sm font-semibold text-foreground">{person.name}</p>
                  {line ? <p className="break-words text-xs text-foreground/70">{line}</p> : null}
                  <p role="status" className="text-xs text-foreground/70">{statusText(person, status)}</p>
                </div>
                {canSkip ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="min-h-11 shrink-0 px-3"
                    aria-label={`Skip ${person.name}`}
                    onClick={() => onDecline([person])}
                    data-testid="connect-person-skip"
                  >
                    Skip
                  </Button>
                ) : null}
              </div>
              {failed ? (
                <p role="alert" className="mt-2.5 text-xs font-medium text-foreground/80">{failed.message}</p>
              ) : null}
              {onPending && status.kind === "chooseSharing" ? (
                <div className="mt-3 flex gap-2">
                  <Button type="button" variant="subdued" className="min-h-11 flex-1"
                    onClick={() => onPending(person, "dismiss")}>Close</Button>
                  <Button type="button" className="min-h-11 flex-1"
                    onClick={() => onPending(person, "connectOnly")}>Connect only</Button>
                </div>
              ) : onPending && person.relationship !== "none" && status.kind === "idle" ? (
                <div className="mt-3 flex gap-2">
                  {person.relationship === "pending_outgoing" ? (
                    <Button type="button" variant="subdued" className="min-h-11 flex-1"
                      onClick={() => onPending(person, "cancel")}>Cancel request</Button>
                  ) : (
                    <>
                      <Button type="button" variant="subdued" className="min-h-11 flex-1"
                        onClick={() => onPending(person, "reject")}>Decline</Button>
                      <Button type="button" className="min-h-11 flex-1"
                        onClick={() => onPending(person, "accept")}>Accept</Button>
                    </>
                  )}
                </div>
              ) : person.relationship === "pending_incoming" && status.kind === "idle" ? (
                <Button
                  type="button"
                  size="sm"
                  variant="subdued"
                  className="mt-3 min-h-11 w-full justify-center px-3.5"
                  onClick={onOpenConnect}
                  data-testid="connect-person-open-connect"
                >
                  Review in Connect
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
      {waiting.length || anySending ? (
        <div className="mt-3 grid w-full grid-cols-2 items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="subdued"
            className="min-h-11 w-full justify-center px-3.5"
            aria-label={`No thanks, do not connect with ${names(asked)}`}
            onClick={() => onDecline(waiting)}
            disabled={!waiting.length}
            data-testid="connect-person-decline"
          >
            No thanks
          </Button>
          <Button
            type="button"
            size="sm"
            className="min-h-11 w-full justify-center px-3.5"
            aria-label={`Send request to ${names(asked)}`}
            onClick={() => onSend(waiting)}
            disabled={!waiting.length}
            data-testid="connect-person-send"
            data-review-pulse={reviewPulse && waiting.length ? "true" : undefined}
          >
            {!waiting.length ? "Sending…" : waiting.length > 1 ? `Send all ${waiting.length}` : "Send request"}
          </Button>
        </div>
      ) : null}
      {waiting.length ? footer : null}
      {reviewNudge && (waiting.length || anySending) ? (
        <p role="status" className="mt-2.5 text-xs font-medium text-[color:var(--app-accent)]">{reviewNudge}</p>
      ) : null}
    </section>
  );
}
