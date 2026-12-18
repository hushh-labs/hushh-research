"use client";

import { useEffect, useMemo, useState } from "react";
import { Capacitor } from "@capacitor/core";
import { Fingerprint, KeyRound } from "@/components/icons";
import { usePathname } from "next/navigation";

import { useAuth } from "@/hooks/use-auth";
import { useVault } from "@/lib/vault/vault-context";
import { VaultService } from "@/lib/services/vault-service";
import {
  type VaultMethod,
  VaultMethodService,
} from "@/lib/services/vault-method-service";
import { VaultMethodPromptLocalService } from "@/lib/services/vault-method-prompt-local-service";
import { KaiNavTourLocalService } from "@/lib/services/finance-nav-tour-local-service";
import { resolvePasskeyRpId } from "@/lib/vault/passkey-rp";
import { Button } from "@/lib/morphy-ux/button";
import { Icon } from "@/lib/morphy-ux/ui";
import { useHostname } from "@/lib/hooks/use-hostname";
import { KAI_MARKET_PATH, ROUTES } from "@/lib/navigation/routes";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { TaskDialogContent } from "@/lib/morphy-ux/ui/task-surfaces";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";

interface VaultMethodPromptProps {
  enabled?: boolean;
}

function readableMethod(method: VaultMethod): string {
  if (method === "generated_default_native_biometric") return "device biometric";
  if (method === "generated_default_native_passkey_prf") return "passkey";
  if (method === "generated_default_web_prf") return "passkey";
  return "passphrase";
}

export function VaultMethodPrompt({ enabled }: VaultMethodPromptProps) {
  const pathname = usePathname();
  const { user, userId, loading } = useAuth();
  const { vaultKey, isVaultUnlocked } = useVault();

  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [targetMethod, setTargetMethod] = useState<VaultMethod | null>(null);
  const hostname = useHostname();
  const currentRpId = useMemo(
    () =>
      resolvePasskeyRpId({
        isNative: Capacitor.isNativePlatform(),
        hostname: hostname,
      }),
    [hostname]
  );

  const canEvaluate = enabled && !loading && !!userId && isVaultUnlocked && !!vaultKey;

  useEffect(() => {
    let cancelled = false;

    async function evaluatePrompt() {
      if (!canEvaluate || !userId) {
        if (!cancelled) {
          setOpen(false);
          setTargetMethod(null);
        }
        return;
      }

      try {
        // Avoid stacking prompts on top of the first-time Kai nav tour.
        if (pathname === KAI_MARKET_PATH || pathname === ROUTES.LEGACY_KAI_HOME) {
          const navTourState = await KaiNavTourLocalService.load(userId);
          if (
            !navTourState?.completed_at &&
            !navTourState?.skipped_at
          ) {
            setOpen(false);
            setTargetMethod(null);
            return;
          }
        }

        const [vaultState, capability, localState] = await Promise.all([
          VaultService.getVaultState(userId),
          VaultMethodService.getCapabilityMatrix(),
          VaultMethodPromptLocalService.load(userId),
        ]);

        if (cancelled) return;

        if (vaultState.primaryMethod !== "passphrase") {
          setOpen(false);
          setTargetMethod(null);
          return;
        }

        if (capability.recommendedMethod === "passphrase") {
          setOpen(false);
          setTargetMethod(null);
          return;
        }

        const hasRecommendedWrapper =
          VaultService.getWrapperByMethod(vaultState, capability.recommendedMethod) !== null;
        if (hasRecommendedWrapper) {
          await VaultMethodPromptLocalService.dismiss(
            userId,
            capability.recommendedMethod,
            currentRpId
          );
          setOpen(false);
          setTargetMethod(capability.recommendedMethod as VaultMethod);
          return;
        }

        if (
          localState?.dismissed_for_method === capability.recommendedMethod &&
          localState?.dismissed_for_rp_id === currentRpId
        ) {
          setOpen(false);
          setTargetMethod(capability.recommendedMethod as VaultMethod);
          return;
        }

        setTargetMethod(capability.recommendedMethod as VaultMethod);
        setOpen(true);
      } catch (error) {
        console.warn("[VaultMethodPrompt] Skipping method prompt:", error);
      }
    }

    void evaluatePrompt();

    return () => {
      cancelled = true;
    };
  }, [canEvaluate, currentRpId, pathname, userId]);

  const title = useMemo(() => {
    if (!targetMethod) return "Enable faster unlock";
    if (targetMethod === "generated_default_native_biometric") {
      return "Use biometric unlock";
    }
    return "Use passkey unlock";
  }, [targetMethod]);

  const description = useMemo(() => {
    if (!targetMethod) return "Switch from password unlock to a faster secure method.";
    if (targetMethod === "generated_default_native_biometric") {
      return "Use device biometric authentication first. Password and recovery key remain available.";
    }
    return "Use passkey authentication first. Password and recovery key remain available.";
  }, [targetMethod]);

  async function handleNotNow() {
    if (!userId || !targetMethod) {
      setOpen(false);
      return;
    }

    await VaultMethodPromptLocalService.dismiss(userId, targetMethod, currentRpId);
    setOpen(false);
  }

  async function handleEnable() {
    if (!user || !userId || !vaultKey || !targetMethod) return;

    setBusy(true);
    try {
      const result = await VaultMethodService.switchMethod({
        userId: userId,
        currentVaultKey: vaultKey,
        displayName: user.displayName || user.email || "Hussh User",
        targetMethod,
      });
      await VaultMethodPromptLocalService.dismiss(
        userId,
        result.method,
        currentRpId
      );
      toast.success(`Vault unlock updated to ${readableMethod(result.method)}.`);
      setOpen(false);
    } catch (error) {
      console.error("[VaultMethodPrompt] Failed to switch method:", error);
      toast.error(
        error instanceof Error
          ? error.message
          : "Failed to update unlock method."
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen} modal>
      <TaskDialogContent size="form" data-testid="vault-method-prompt">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Icon
              icon={
                targetMethod === "generated_default_web_prf" ||
                targetMethod === "generated_default_native_passkey_prf"
                  ? KeyRound
                  : Fingerprint
              }
              size="md"
              className="text-[var(--brand-600)]"
            />
            {title}
          </DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        <DialogFooter className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end sm:gap-2">
          <Button
            variant="none"
            effect="fade"
            size="lg"
            className="h-12 rounded-full border border-[color:var(--app-accent-border)] !bg-[color:var(--app-accent-tint)] px-5 text-[15px] font-medium !text-[color:var(--app-accent-deep)] hover:!bg-[color:var(--app-accent-surface-strong)]"
            onClick={() => void handleNotNow()}
            disabled={busy}
          >
            Not now
          </Button>
          <Button
            variant="blue-gradient"
            effect="fill"
            size="lg"
            className="h-12 rounded-full px-5 text-[15px] font-semibold"
            onClick={() => void handleEnable()}
            disabled={busy}
          >
            {busy ? "Enabling..." : "Enable now"}
          </Button>
        </DialogFooter>
      </TaskDialogContent>
    </Dialog>
  );
}
