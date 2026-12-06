"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { IdentityDocumentsFilingCard } from "./identity-documents-filing-card";
import { SecretItemsPanel } from "./secret-items-panel";
import { useSecretsListModel, type SecretsListModel } from "./use-secrets-list-model";
import { WebsiteLoginsWorkspace } from "./website-logins-workspace";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { morphyToast } from "@/lib/morphy-ux/morphy";
import { SegmentedTabs } from "@/lib/morphy-ux/ui/segmented-tabs";
import { SECRET_OFFER_ROUTES } from "@/lib/pkm/secret-offer-handoff";

type SecretsSectionTab = "logins" | "keys";

/** The Profile owner retains one feature model above renderer admission. */
export function SecretsListGroup({
  onUnlock,
  model,
}: {
  onUnlock: () => void;
  model?: SecretsListModel;
}) {
  const [section, setSection] = useState<SecretsSectionTab>("logins");
  return model ? (
    <SecretsListBody
      onUnlock={onUnlock}
      model={model}
      section={section}
      onSectionChange={setSection}
    />
  ) : (
    <OwnedSecretsList
      onUnlock={onUnlock}
      section={section}
      onSectionChange={setSection}
    />
  );
}

function OwnedSecretsList({
  onUnlock,
  section,
  onSectionChange,
}: {
  onUnlock: () => void;
  section: SecretsSectionTab;
  onSectionChange: (next: SecretsSectionTab) => void;
}) {
  // Only decrypt the non-login secrets slice when the Keys & IDs tab is opened,
  // avoiding redundant double-decryption of the encrypted secrets domain.
  const model = useSecretsListModel({
    active: section === "keys",
    native: false,
    current: () => true,
  });
  return (
    <SecretsListBody
      onUnlock={onUnlock}
      model={model}
      section={section}
      onSectionChange={onSectionChange}
    />
  );
}

function SecretsListBody({
  onUnlock,
  model,
  section,
  onSectionChange,
}: {
  onUnlock: () => void;
  model: SecretsListModel;
  section: SecretsSectionTab;
  onSectionChange: (next: SecretsSectionTab) => void;
}) {
  const router = useRouter();
  const lastOutcomeRef = useRef<string | null>(null);

  useEffect(() => {
    if (model.outcome && model.outcome !== lastOutcomeRef.current) {
      lastOutcomeRef.current = model.outcome;
      morphyToast.info(model.outcome);
    } else if (!model.outcome) {
      lastOutcomeRef.current = null;
    }
  }, [model.outcome]);

  if (model.locked) return null;

  const nonLoginItems = model.panelItems.filter(
    (item) => !model.items.some((secret) => secret.id === item.id && secret.websiteLogin),
  );

  return (
    <div className="space-y-4" aria-label="Secrets vault">
      <SegmentedTabs
        value={section}
        onValueChange={(next) => onSectionChange(next as SecretsSectionTab)}
        ariaLabel="Secrets sections"
        options={[
          { value: "logins", label: "Logins" },
          {
            value: "keys",
            label: "Keys & IDs",
            ...(nonLoginItems.length > 0 ? { badge: nonLoginItems.length } : {}),
          },
        ]}
      />

      {section === "logins" ? (
        <WebsiteLoginsWorkspace />
      ) : (
        <div className="space-y-4">
          {model.failed ? (
            <div className="flex items-center justify-between gap-3 px-1 text-xs text-muted-foreground">
              <span>Saved keys could not be refreshed.</span>
              <Button variant="ghost" size="compact" onClick={() => void model.refresh()}>
                Reload
              </Button>
            </div>
          ) : null}
          <IdentityDocumentsFilingCard model={model} />
          <SecretItemsPanel
            testId="profile-secrets-list"
            title="Keys and other secrets"
            description="API keys, ID numbers, and private notes you saved with One. Values decrypt only here."
            items={nonLoginItems}
            revealed={model.revealed}
            locked={model.locked}
            busyId={model.busyId}
            onReveal={(id) => void model.reveal(id)}
            onHide={model.hide}
            onUnlock={onUnlock}
            onOffer={(item) => {
              const target = model.offer(item.id);
              if (target && target !== "kyc_identity_documents") {
                router.push(SECRET_OFFER_ROUTES[target]);
              }
            }}
            onRemove={(item) => model.askRemove(item.id)}
          />
        </div>
      )}

      <AlertDialog
        open={Boolean(model.target)}
        onOpenChange={(open) => {
          if (!open && !model.pending) model.askRemove(null);
        }}
      >
        <AlertDialogContent data-testid="secret-remove-confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {model.target?.label}?</AlertDialogTitle>
            <AlertDialogDescription>
              It is deleted from your vault. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={model.pending}>Keep</AlertDialogCancel>
            <AlertDialogAction
              disabled={model.pending || model.uncertain}
              onClick={(event) => {
                event.preventDefault();
                void model.remove();
              }}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
          {model.outcome ? (
            <p role="status" className="text-xs text-muted-foreground">
              {model.outcome}
            </p>
          ) : null}
          {model.uncertain ? (
            <Button variant="ghost" size="compact" onClick={() => void model.refresh()}>
              Refresh
            </Button>
          ) : null}
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
