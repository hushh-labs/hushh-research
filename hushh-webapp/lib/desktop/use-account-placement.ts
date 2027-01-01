"use client";

// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState } from "react";

import { ApiService } from "@/lib/services/api-service";
import type { PersonalAgentStatus } from "@/lib/services/personal-agent-status";

export type AccountPlacementKind =
  | "unplaced"
  | "hussh_pods"
  | "byoc"
  | "pending"
  | "unknown";

export type AccountPlacementDetails = {
  kind: AccountPlacementKind;
  title: string;
  description: string;
  canSetUpCloud: boolean;
  canOpenCloud: boolean;
};

export type AccountPlacementState =
  | { status: "idle" }
  | { status: "checking" }
  | ({ status: "resolved" } & AccountPlacementDetails);

const PLACEMENT_COPY: Record<AccountPlacementKind, AccountPlacementDetails> = {
  unplaced: {
    kind: "unplaced",
    title: "No cloud account yet",
    description:
      "Set up a cloud account when you are ready. Your local chats stay on this computer.",
    canSetUpCloud: true,
    canOpenCloud: false,
  },
  hussh_pods: {
    kind: "hussh_pods",
    title: "Private Sandbox detected",
    description:
      "Your cloud account uses a Private Sandbox. Your local vault and chats are unchanged.",
    canSetUpCloud: false,
    canOpenCloud: true,
  },
  byoc: {
    kind: "byoc",
    title: "Your own cloud detected",
    description:
      "Your cloud account runs in your own cloud. Your local vault and chats are unchanged.",
    canSetUpCloud: false,
    canOpenCloud: true,
  },
  pending: {
    kind: "pending",
    title: "Account placement not confirmed yet",
    description:
      "Your account setup is still pending. Nothing was changed and your local vault stays untouched.",
    canSetUpCloud: false,
    canOpenCloud: false,
  },
  unknown: {
    kind: "unknown",
    title: "Account placement could not be confirmed",
    description:
      "We could not confirm your cloud account yet. Nothing was changed and your local vault stays untouched.",
    canSetUpCloud: false,
    canOpenCloud: false,
  },
};

export function classifyAccountPlacement(
  hostingMode: PersonalAgentStatus["hostingMode"] | string | null | undefined,
): AccountPlacementDetails {
  switch (hostingMode) {
    case "unplaced":
      return PLACEMENT_COPY.unplaced;
    case "hussh_pods":
      return PLACEMENT_COPY.hussh_pods;
    case "byoc":
      return PLACEMENT_COPY.byoc;
    case "pending":
      return PLACEMENT_COPY.pending;
    default:
      return PLACEMENT_COPY.unknown;
  }
}

export function useAccountPlacement({
  enabled,
  ownerId,
}: {
  enabled: boolean;
  ownerId?: string | null;
}): AccountPlacementState {
  const [state, setState] = useState<AccountPlacementState>({ status: "idle" });

  useEffect(() => {
    if (!enabled) return;

    let cancelled = false;
    const controller = new AbortController();
    setState({ status: "checking" });

    void ApiService.getPersonalAgentStatusForRouting({
      signal: controller.signal,
      allowCloudDuringLocalWorkspace: true,
    })
      .then((status) => {
        if (cancelled) return;
        const details = classifyAccountPlacement(status?.hostingMode);
        setState({ status: "resolved", ...details });
      })
      .catch(() => {
        if (cancelled) return;
        setState({ status: "resolved", ...PLACEMENT_COPY.unknown });
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [enabled, ownerId]);

  if (!enabled && state.status === "checking") {
    return { status: "idle" };
  }
  return state;
}
