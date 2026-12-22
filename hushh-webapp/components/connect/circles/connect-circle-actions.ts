"use client";

import connectTypography from "@hushh/morphy/ui/connect-type-scale.module.css";
import { toast } from "sonner";
import { notifyCircleAddResult } from "@/components/one-location/redesign/circles/circle-grow-actions";

import {
  buildCircleJoinUrl,
  resolveCircleJoinOrigin,
} from "@/lib/one-location/circle-join-url";
import { AuthService } from "@/lib/services/auth-service";
import { ConnectionsService } from "@/lib/services/connections-service";
import { connectPersonName } from "@/lib/connections/person-label";
import { CIRCLE_INVITE_BATCH_LIMIT } from "@/lib/one-location/circle-invite-contract";
import { oneLocationErrorMessage } from "@/lib/one-location/error-message";
import { OneLocationService } from "@/lib/one-location/service";
import {
  buildCircleInviteShareText,
  circleShareLabel,
  shareNamedCircleCode,
} from "@/lib/one-location/share-circle-code";
import { copyToClipboard } from "@/lib/utils/clipboard";
import type {
  OneLocationCircleDetail,
  OneLocationCircleEligibleConnections,
  OneLocationCircleEligibleConnectionsPage,
  OneLocationCircleInvitePreview,
  OneLocationCircleKind,
  OneLocationCircleMemberPage,
  OneLocationCircleOverview,
} from "@/lib/one-location/types";

/**
 * The Circle callbacks, for a screen that is not the Location agent.
 *
 * Every one of these is a call to `OneLocationService` carrying the vault owner
 * token and nothing else -- no saved place, no geolocation permission, no
 * device record. That is the fact this whole file rests on, and it is why
 * Circle management never needed to live inside the Location agent: the
 * dependency people assumed existed is a naming coincidence.
 *
 * `OneLocationService` keeps its name because the endpoints are still mounted
 * under `/api/one/location/*`; moving those is issue #5458's fourth acceptance
 * criterion and its own change. Renaming the client while the routes stay put
 * would be a large mechanical diff that asserts nothing.
 */

/** Candidates for a Circle that has not been created. The invite write still checks eligibility. */
export async function loadCircleDraftConnections(
  ownerId: string | null,
  options: { page: number; limit: number; query?: string },
  isCurrent: () => boolean,
): Promise<OneLocationCircleEligibleConnectionsPage> {
  if (!ownerId || !isCurrent()) throw new DOMException("Circle draft retired.", "AbortError");
  const idToken = await AuthService.getIdTokenWithRetry({ expectedUserId: ownerId });
  if (!idToken || !isCurrent()) throw new DOMException("Circle draft retired.", "AbortError");
  const result = await ConnectionsService.listConnectionsPage({ idToken, ...options, accountCheck: "observe" });
  if (!isCurrent()) throw new DOMException("Circle draft retired.", "AbortError");
  return {
    eligibleConnections: result.items.map(person => ({
      connectionId: person.connectionId,
      userId: person.userId,
      displayName: connectPersonName(person),
      email: person.email ?? null,
      photoUrl: person.photoUrl,
      connectedAt: person.createdAt,
      connectedFromContacts: person.connectedFromContacts,
      isRia: Boolean(person.isRia),
    })),
    pendingInvites: [],
    remainingCapacity: CIRCLE_INVITE_BATCH_LIMIT,
    page: result.page,
    hasMore: result.hasMore,
    totalCount: result.totalCount,
  };
}

export type ConnectCircleActions = ReturnType<typeof createConnectCircleActions>;

export function createConnectCircleActions({
  vaultOwnerToken,
}: {
  vaultOwnerToken: string;
}) {
  /** One shape for every failure: the service's own words when they are safe to
   *  show, a plain sentence when they are not. */
  async function guard<T>(fallback: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      throw new Error(oneLocationErrorMessage(error, fallback));
    }
  }

  return {
    createCircle: (name: string, kind: OneLocationCircleKind, existingCircleId?: string, customTypeLabel?: string) =>
      guard("Could not create the Circle.", async () => {
        const circle = existingCircleId ? await OneLocationService.updateNamedCircle({
          vaultOwnerToken,
          circleId: existingCircleId,
          name,
          kind,
          ...(customTypeLabel ? { customTypeLabel } : {}),
        }) : await OneLocationService.createNamedCircle({
          vaultOwnerToken,
          name,
          kind,
          ...(customTypeLabel ? { customTypeLabel } : {}),
        });
        toast.success(existingCircleId ? "Circle updated." : `${circle.name} created.`, { className: connectTypography.toast });
        return circle;
      }),

    resolveCode: (code: string): Promise<OneLocationCircleInvitePreview> =>
      guard("Could not check that code.", () =>
        OneLocationService.resolveNamedCircleCode({ vaultOwnerToken, code }),
      ),

    joinCircle: (code: string): Promise<OneLocationCircleDetail> =>
      guard("Could not join that Circle.", async () => {
        const result = await OneLocationService.joinNamedCircle({
          vaultOwnerToken,
          code,
        });
        // `joined: false` means they were already a member. Saying "joined"
        // again would be a small lie about what just happened.
        toast.success(
          result.joined
            ? `You're in ${result.circle.name}.`
            : `You're already in ${result.circle.name}.`, { className: connectTypography.toast },
        );
        return result.circle;
      }),

    loadCircle: (circleId: string): Promise<OneLocationCircleDetail> =>
      guard("Could not open that Circle.", () =>
        OneLocationService.getCircle({ vaultOwnerToken, circleId }),
      ),

    loadCircleOverview: (circleId: string): Promise<OneLocationCircleOverview> =>
      guard("Could not open that Circle.", () =>
        OneLocationService.getCircleOverview({ vaultOwnerToken, circleId }),
      ),

    loadCircleMembersPage: (
      circleId: string,
      options: { page: number; limit: number; query?: string },
    ): Promise<OneLocationCircleMemberPage> =>
      guard("Could not load Circle members.", () =>
        OneLocationService.listCircleMembersPage({
          vaultOwnerToken,
          circleId,
          ...options,
        }),
      ),

    renameCircle: (circleId: string, name: string) =>
      guard("Could not rename the Circle.", async () => {
        const circle = await OneLocationService.updateNamedCircle({
          vaultOwnerToken,
          circleId,
          name,
        });
        toast.success("Circle renamed.", { className: connectTypography.toast });
        return circle;
      }),

    generateCode: (circleId: string, rotate?: boolean) =>
      guard("Could not create an invite code.", () =>
        OneLocationService.createNamedCircleInviteCode({
          vaultOwnerToken,
          circleId,
          rotate,
        }),
      ),

    updatePhoto: (circleId: string, photoUrl: string | null) =>
      guard("Could not update the Circle photo.", () => OneLocationService.updateNamedCirclePhoto({
        vaultOwnerToken, circleId, photoUrl,
      })),

    loadEligibleConnections: (
      circleId: string,
    ): Promise<OneLocationCircleEligibleConnections> =>
      guard("Could not load your connections.", () =>
        OneLocationService.listNamedCircleEligibleConnections({
          vaultOwnerToken,
          circleId,
        }),
      ),

    loadEligibleConnectionsPage: (
      circleId: string,
      options: { page: number; limit: number; query?: string },
    ): Promise<OneLocationCircleEligibleConnectionsPage> =>
      guard("Could not load your connections.", () =>
        OneLocationService.listNamedCircleEligibleConnectionsPage({
          vaultOwnerToken,
          circleId,
          ...options,
        }),
      ),

    inviteConnections: (circleId: string, inviteeUserIds: string[], notify = true) =>
      guard("Could not add those people.", async () => {
        const { added } = await OneLocationService.addNamedCircleMembers({
          vaultOwnerToken,
          circleId,
          inviteeUserIds,
        });
        if (notify) {
          notifyCircleAddResult(
            added.length,
            inviteeUserIds.length,
            "Circle members updated.",
          );
        }
        return added;
      }),

    cancelMemberInvite: (inviteId: string) =>
      guard("Could not cancel that invitation.", () =>
        OneLocationService.cancelNamedCircleMemberInvite({
          vaultOwnerToken,
          inviteId,
        }),
      ),

    setMemberRole: (circleId: string, memberUserId: string, role: "admin" | "member") =>
      guard("Could not update member admin role.", async () => {
        await OneLocationService.setNamedCircleMemberRole({
          vaultOwnerToken,
          circleId,
          memberUserId,
          role,
        });
        toast.success(
          role === "admin" ? "Added as Circle admin." : "Removed as Circle admin.",
          { className: connectTypography.toast },
        );
      }),

    removeMember: (circleId: string, memberUserId: string) =>
      guard("Could not remove that member.", async () => {
        await OneLocationService.removeNamedCircleMember({
          vaultOwnerToken,
          circleId,
          memberUserId,
        });
        toast.success("Removed from the Circle.", { className: connectTypography.toast });
      }),

    leaveCircle: (circleId: string, notify = true) =>
      guard("Could not leave the Circle.", async () => {
        await OneLocationService.leaveNamedCircle({ vaultOwnerToken, circleId });
        if (notify) toast.success("You left the Circle.", { className: connectTypography.toast });
      }),

    copyCode: async (code: string) => {
      if (await copyToClipboard(code)) {
        toast.success("Circle code copied.", { className: connectTypography.toast });
        return;
      }
      toast.error("Could not copy the Circle code.", { className: connectTypography.toast });
    },

    shareCode: async (circle: OneLocationCircleOverview, code: string) => {
      try {
        // Not window.location.origin: inside the installed iOS/Android build
        // that is a Capacitor scheme, and the link it produced was dead.
        const joinOrigin = resolveCircleJoinOrigin();
        const joinUrl = joinOrigin
          ? buildCircleJoinUrl(joinOrigin, code)
          : undefined;
        const delivery = await shareNamedCircleCode({
          title: `Join ${circle.name} on One`,
          // The link lives in `url` only. Repeating it inline made share
          // targets that append `url` to `text` deliver it twice.
          text: buildCircleInviteShareText({
            circleLabel: circleShareLabel(circle.name),
            code,
            hasJoinLink: Boolean(joinUrl),
          }),
          dialogTitle: "Share Circle code",
          url: joinUrl,
        });
        if (delivery === "copied") toast.success("Circle code copied.", { className: connectTypography.toast });
      } catch {
        toast.error("Could not share the Circle code.", { className: connectTypography.toast });
      }
    },

    deleteCircle: (circleId: string, notify = true) =>
      guard("Could not delete the Circle.", async () => {
        await OneLocationService.deleteNamedCircle({
          vaultOwnerToken,
          circleId,
        });
        if (notify) toast.success("Circle deleted.", { className: connectTypography.toast });
      }),
  };
}
