"use client";

import { useRef, useState } from "react";

import { ConnectionPersonAvatar } from "@/components/connections/connection-person-avatar";
import { Button } from "@/components/ui/button";
import type { ConnectCardOutcome, ConnectCardPerson } from "@/lib/agent/connect-person-card";

type Answer = { kind: "sending" | "sent" | "declined" } | Extract<ConnectCardOutcome, { kind: "failed" }>;

export type ConnectPersonCardProps = {
  people: ConnectCardPerson[];
  /** Sends one request. Only a tap on that person's button calls it. */
  onSend: (person: ConnectCardPerson) => Promise<ConnectCardOutcome>;
  /** Nobody is left to tap: each was sent, declined, or can no longer be asked from here. */
  onAnswered: (sent: ConnectCardPerson[], declined: ConnectCardPerson[]) => void;
  onOpenConnect: () => void;
  reviewPulse?: boolean;
  reviewNudge?: string | null;
};

function statusText(person: ConnectCardPerson, answer: Answer | undefined): string {
  if (answer?.kind === "sent") return "Request sent";
  if (answer?.kind === "declined") return "No request sent";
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
  onSend,
  onAnswered,
  onOpenConnect,
  reviewPulse = false,
  reviewNudge = null,
}: ConnectPersonCardProps) {
  // The ref settles a double tap before React renders the disabled button.
  const answersRef = useRef<Record<string, Answer>>({});
  const [answers, setAnswers] = useState<Record<string, Answer>>({});

  const settle = (person: ConnectCardPerson, answer: Answer) => {
    answersRef.current = { ...answersRef.current, [person.personRef]: answer };
    setAnswers(answersRef.current);
    const open = people.filter((one) => one.relationship === "none");
    const by = (kind: Answer["kind"]) => open.filter((one) => answersRef.current[one.personRef]?.kind === kind);
    const settled = open.every((one) => {
      const given = answersRef.current[one.personRef];
      return given && given.kind !== "sending" && (given.kind !== "failed" || given.final);
    });
    if (settled) onAnswered(by("sent"), by("declined"));
  };

  const canAnswer = (person: ConnectCardPerson) => {
    const answer = answersRef.current[person.personRef];
    return !answer || (answer.kind === "failed" && !answer.final);
  };

  const send = async (person: ConnectCardPerson) => {
    if (!canAnswer(person)) return;
    settle(person, { kind: "sending" });
    settle(person, await onSend(person));
  };

  const firstOpen = people.find((person) => {
    const answer = answers[person.personRef];
    return person.relationship === "none" && (!answer || (answer.kind === "failed" && !answer.final));
  });

  return (
    <section
      aria-label={people.length === 1 ? `Connect with ${people[0]!.name}` : "People to connect with"}
      className="rounded-[var(--app-card-radius-standard)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-standard,var(--app-card-surface-default-solid))] p-3.5"
      data-testid="connect-person-card"
    >
      <ul className="space-y-3.5">
        {people.map((person) => {
          const answer = answers[person.personRef];
          const failed = answer?.kind === "failed" ? answer : null;
          const sending = answer?.kind === "sending";
          const line = publicLine(person);
          const open = person.relationship === "none" && (!answer || sending || (failed && !failed.final));
          return (
            <li key={person.personRef} data-testid="connect-person-card-row">
              <div className="flex items-center gap-3">
                <ConnectionPersonAvatar photoUrl={person.photoUrl} label={person.name} size="list" />
                <div className="min-w-0 flex-1">
                  <p className="break-words text-sm font-semibold text-foreground">{person.name}</p>
                  {line ? <p className="break-words text-xs text-foreground/70">{line}</p> : null}
                  <p role="status" className="text-xs text-foreground/70">{statusText(person, answer)}</p>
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
                    onClick={() => { if (canAnswer(person)) settle(person, { kind: "declined" }); }}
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
                    onClick={() => void send(person)}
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
      {reviewNudge && firstOpen ? (
        <p role="status" className="mt-2.5 text-xs font-medium text-[color:var(--app-accent)]">{reviewNudge}</p>
      ) : null}
    </section>
  );
}
