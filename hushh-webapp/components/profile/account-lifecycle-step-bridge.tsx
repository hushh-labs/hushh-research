"use client";

/**
 * Runs the device half of a voice-armed account reset or deletion, from any
 * screen. Mounted once inside VaultProvider so an already-unlocked vault's
 * owner token is used instead of asking for an unlock the person just did.
 *
 * The decisions live in lib/one-voice/account-lifecycle-step.ts (pure,
 * tested); this only binds the real flows: the same auth resolution and
 * deletion the Profile screen uses, the same reset route, the same cleanup.
 */

import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";

import { snapshotValidatedAuthSessionPrincipal, isValidatedAuthSessionOwnerCurrent } from "@/lib/auth/session-owner";
import { useAuth } from "@/hooks/use-auth";
import { buildLoginRouteWithAuthSessionNotice } from "@/lib/auth/session-invalidation";
import {
  executeVerifiedAccountDeletion,
  resolveDeleteAccountAuth,
} from "@/lib/flows/delete-account";
import {
  finishAccountResetOnDevice,
  requestAccountReset,
  type ConfirmedReset,
  settleResetOnStart,
} from "@/lib/flows/reset-account";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { ROUTES } from "@/lib/navigation/routes";
import {
  ACCOUNT_LIFECYCLE_STEP_KIND,
  runAccountLifecycleStep,
} from "@/lib/one-voice/account-lifecycle-step";
import { useVoiceToolEffects } from "@/lib/one-voice/session-store";
import { resetFollowUpMessage } from "@/lib/profile/profile-action-outcomes";
import {
  setOnboardingFlowActiveCookie,
  setOnboardingRequiredCookie,
} from "@/lib/services/onboarding-route-cookie";
import { useVault } from "@/lib/vault/vault-context";

export function AccountLifecycleStepBridge() {
  const { user, signOut } = useAuth();
  const { vaultKey, vaultOwnerToken, lockVault } = useVault();
  const router = useRouter();
  const handledRef = useRef<Set<string>>(new Set());
  const signedInUid = user?.uid;
  const lockVaultRef = useRef(lockVault);
  useEffect(() => { lockVaultRef.current = lockVault; }, [lockVault]);

  useEffect(() => {
    const owner = snapshotValidatedAuthSessionPrincipal();
    if (!signedInUid || owner?.firebaseUid !== signedInUid) return;
    void settleResetOnStart(owner.ownerId, {
      lockVault: () => lockVaultRef.current(),
      isCurrent: () => isValidatedAuthSessionOwnerCurrent(owner),
    }).catch(() => undefined);
  }, [signedInUid]);

  useVoiceToolEffects({
    onClientStep: (step, report) => {
      if (step.kind !== ACCOUNT_LIFECYCLE_STEP_KIND) return;
      if (handledRef.current.has(step.stepId)) return;
      handledRef.current.add(step.stepId);

      const sessionUser = user;
      const owner = snapshotValidatedAuthSessionPrincipal();
      const isCurrent = () => !!owner && owner.firebaseUid === sessionUser?.uid && isValidatedAuthSessionOwnerCurrent(owner);
      let confirmed: ConfirmedReset | null = null;
      void runAccountLifecycleStep(step, {
        currentUid: isCurrent() ? owner!.ownerId : null,
        existingVaultOwnerToken: vaultOwnerToken ?? null,
        resolveAuth: (params) => resolveDeleteAccountAuth({ ...params, owner: owner ?? undefined }),
        resetAccount: async ({ token, operationId, hasVault }) => {
          if (!sessionUser || !owner || !isCurrent()) throw new Error("Signed out before reset could run.");
          confirmed = await requestAccountReset({
            userId: owner.ownerId,
            isCurrent,
            operationId,
            hasVault,
            vaultKey,
            vaultOwnerToken: token,
          });
          return confirmed.result;
        },
        afterReset: async (uid, result) => {
          if (!confirmed) return;
          // Same order as Profile: lock first, then the cleanup that can fail.
          const device = await finishAccountResetOnDevice(uid, confirmed, { lockVault, isCurrent });
          const followUp = resetFollowUpMessage(result, device !== "leftovers");
          if (followUp) morphyToast.warning(followUp);
          if (!isCurrent() || device === "untouched") return;
          setOnboardingRequiredCookie(true);
          setOnboardingFlowActiveCookie(true);
          router.replace(ROUTES.HOME);
        },
        executeDeletion: ({ userId, vaultOwnerToken: token }) => {
          if (!sessionUser || !owner || !isCurrent()) throw new Error("Signed out before deletion could run.");
          return executeVerifiedAccountDeletion({
            userId,
            vaultOwnerToken: token,
            sessionUser,
            vaultKey,
            owner,
            isCurrent,
          });
        },
        afterDelete: async (uid) => {
          if (!isCurrent()) return;
          await signOut({
            redirectTo: buildLoginRouteWithAuthSessionNotice("account_deleted"),
            expectedUserId: uid,
            skipFcmCleanup: true,
          });
        },
      }).then((result) => report(result.status, result.payload));
    },
  });

  return null;
}
