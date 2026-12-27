"use client";

import { useState } from "react";
import {
  delegationEnabled,
  isHistoryEntry,
  type HistoryEntry,
} from "@/lib/vault-delegation/contracts";
import { Control, DelegationCard, Scope } from "./shared";
import styles from "./vault-delegation.module.css";

type Props = { entries: readonly HistoryEntry[] };

const events = {
  requested: "Requested",
  approved: "Approved",
  declined: "Declined",
  expired: "Expired",
  revoked: "Revoked",
  consumed: "Use authorized",
  emergency_revoked_all: "All revoked",
  refused: "Refused",
} as const satisfies Record<HistoryEntry["event"], string>;

const filters = ["All", ...Object.values(events), "Used", "Unused"] as const;

export function VaultDelegationHistoryList({ entries }: Props) {
  if (!delegationEnabled() || !Array.isArray(entries)) return null;
  const ids = new Set<string>();
  for (const entry of entries) {
    if (!isHistoryEntry(entry) || entry.ownerId !== entries[0]?.ownerId || ids.has(entry.id)) {
      return null;
    }
    ids.add(entry.id);
  }
  return <History key={entries[0]?.ownerId} entries={entries} />;
}

function History({ entries }: Props) {
  const [filter, setFilter] = useState<(typeof filters)[number]>("All");
  const visible = entries.filter((entry) => {
    if (filter === "Used") return entry.usedCount > 0;
    if (filter === "Unused") return entry.request && entry.usedCount === 0;
    return filter === "All" || events[entry.event] === filter;
  });

  return (
    <DelegationCard kind="history" title="Vault access history">
      <div className={styles.controls} role="group" aria-label="Filter history">
        {filters.map((label) => (
          <Control
            key={label}
            label={label}
            pressed={filter === label}
            onClick={() => setFilter(label)}
          />
        ))}
      </div>
      {visible.length ? (
        <ol className="grid min-w-0 gap-3">
          {visible.map((entry) => {
            const timestamp = new Date(entry.at * 1000);
            return (
              <li key={entry.id} className={styles.panel} data-delegation-panel="">
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <strong>{events[entry.event]}</strong>
                  <time className="text-one-caption" dateTime={timestamp.toISOString()}>
                    {timestamp.toUTCString()}
                  </time>
                </div>
                {entry.request && (
                  <>
                    <Scope request={entry.request} />
                    <p className="text-one-caption">
                      {entry.usedCount ? `Authorizations: ${entry.usedCount}` : "Unused"}
                    </p>
                  </>
                )}
              </li>
            );
          })}
        </ol>
      ) : (
        <p role="status">No matching activity.</p>
      )}
    </DelegationCard>
  );
}
