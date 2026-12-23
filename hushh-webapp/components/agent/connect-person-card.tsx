"use client";

import { ConnectionPersonAvatar } from "@/components/connections/connection-person-avatar";
import { Button } from "@/components/ui/button";
import {
  awaitsConnectAnswer,
  type ConnectCardPerson,
  type ConnectCardStatus,
} from "@/lib/agent/connect-person-card";

export type ConnectPersonCardProps = {
  people: ConnectCardPerson[];
  /** Where each person stands. The workspace owns it; this card keeps no answer of its own. */
  statusOf: (person: ConnectCardPerson) => ConnectCardStatus;
  /** Sends one request. Only a tap on that person's button calls it. */
  onSend: (person: ConnectCardPerson) => void;
  onDecline: (person: ConnectCardPerson) => void;
  onOpenConnect: () => void;
  reviewPulse?: boolean;
  reviewNudge?: string | null;
};

function statusText(person: ConnectCardPerson, status: ConnectCardStatus): string {
  if (status.kind === "sent") return "Request sent";
  if (status.kind === "declined") return "No request sent";
  if (person.relationship === "pending_outgoing") return "On Hussh · Request pending";
  if (person.relationship === "pending_incoming") return "On Hussh · Asked to connect with you";
  return "On Hussh · Not connected yet";
}

function publicLine(person: ConnectCardPerson): string {
  const mutual = person.mutualConnections;
  return [
    person.role,
    mutual ? `${mutual} mutual ${mutual === 1 ? "connection" : "connections"}` : null,
  ].filter(Boolean).join(" · ");
}

/** One compact profile per person One found on Hussh, with the two answers the owner can tap. */
export function ConnectPersonCard({
  people,
  statusOf,
  onSend,
  onDecline,
  onOpenConnect,
  reviewPulse = false,
  reviewNudge = null,
}: ConnectPersonCardProps) {
  const firstOpen = people.find(
    (person) => person.relationship === "none" && awaitsConnectAnswer(statusOf(person)),
  );
  const anySending = people.some((person) => statusOf(person).kind === "sending");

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
          const sending = status.kind === "sending";
          const line = publicLine(person);
          const open = person.relationship === "none" && (sending || awaitsConnectAnswer(status));
          return (
            <li key={person.personRef} data-testid="connect-person-card-row" data-status={status.kind}>
              <div className="flex items-center gap-3">
                <ConnectionPersonAvatar photoUrl={person.photoUrl} label={person.name} size="list" />
                <div className="min-w-0 flex-1">
                  <p className="break-words text-sm font-semibold text-foreground">{person.name}</p>
                  {line ? <p className="break-words text-xs text-foreground/70">{line}</p> : null}
                  <p role="status" className="text-xs text-foreground/70">{statusText(person, status)}</p>
                </div>
              </div>
              {failed ? (
                <p role="alert" className="mt-2.5 text-xs font-medium text-foreground/80">{failed.message}</p>
              ) : null}
              {open ? (
                <div className="mt-3 grid w-full grid-cols-2 items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="subdued"
                    className="h-9 min-h-9 w-full justify-center px-3.5"
                    aria-label={`No thanks, do not connect with ${person.name}`}
                    onClick={() => onDecline(person)}
                    disabled={sending}
                    data-testid="connect-person-decline"
                  >
                    No thanks
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    className="h-9 min-h-9 w-full justify-center px-3.5"
                    aria-label={`Send request to ${person.name}`}
                    onClick={() => onSend(person)}
                    disabled={sending}
                    data-testid="connect-person-send"
                    data-review-pulse={reviewPulse && person === firstOpen ? "true" : undefined}
                  >
                    {sending ? "Sending…" : "Send request"}
                  </Button>
                </div>
              ) : null}
              {person.relationship === "pending_incoming" ? (
                <Button
                  type="button"
                  size="sm"
                  variant="subdued"
                  className="mt-3 h-9 min-h-9 w-full justify-center px-3.5"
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
      {reviewNudge && (firstOpen || anySending) ? (
        <p role="status" className="mt-2.5 text-xs font-medium text-[color:var(--app-accent)]">{reviewNudge}</p>
      ) : null}
    </section>
  );
}
