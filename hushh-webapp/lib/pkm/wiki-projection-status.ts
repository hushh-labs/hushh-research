"use client";

import { useSyncExternalStore } from "react";

type Status = "idle" | "compiling" | "error";
type Progress = { status: Status; revision: number };
const idle: Progress = { status: "idle", revision: 0 };
const progress = new Map<string, Progress>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function publishProjectionStatus(owner: string, status?: Status, refreshed = false) {
  const revision = progress.get(owner)?.revision ?? 0;
  if (status) progress.set(owner, { status, revision: revision + Number(refreshed) });
  else progress.delete(owner);
  listeners.forEach((notify) => notify());
}

function useProgress(owner: string | null | undefined) {
  return useSyncExternalStore(subscribe, () => (owner && progress.get(owner)) || idle, () => idle);
}

export function useWikiProjectionStatus(owner: string | null | undefined) {
  return useProgress(owner).status;
}

export function useWikiProjectionRevision(owner: string | null | undefined) {
  return useProgress(owner).revision;
}
