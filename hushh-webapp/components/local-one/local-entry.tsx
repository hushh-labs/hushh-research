"use client";

import { useState } from "react";

import { HushhLoader } from "@/components/app-ui/hushh-loader";
import { LocalAccountPlacementBanner } from "@/components/local-one/local-account-placement";
import { LocalCloudMigrationDialog } from "@/components/local-one/local-cloud-migration-dialog";
import { LocalModelSetup, LocalServerSetup } from "@/components/local-one/local-model-setup";
import { LocalOneChat } from "@/components/local-one/local-one-chat";
import { LocalStart, LocalStartProblem } from "@/components/local-one/local-start";
import { readLocalPrincipal } from "@/lib/desktop/local-principal";
import type { AccountPlacementState } from "@/lib/desktop/use-account-placement";
import { useLocalPrincipal } from "@/lib/desktop/use-local-principal";
import { useLocalModels } from "@/lib/desktop/use-local-models";

type LocalEntryProps = {
  signedIn?: boolean;
  placement?: AccountPlacementState;
  onOpenCloud?: () => void;
  onSetupCloud?: () => void;
};

/** One in the desktop app: start, get a model, then the chat on this computer. */
export function LocalEntry({
  signedIn = false,
  placement,
  onOpenCloud,
  onSetupCloud,
}: LocalEntryProps = {}) {
  const { status } = useLocalPrincipal();
  const [migrationOpen, setMigrationOpen] = useState(false);
  const canMigrateToCloud = Boolean(
    signedIn && placement?.status === "resolved" && placement.canOpenCloud,
  );
  const banner = signedIn ? (
    <>
      <LocalAccountPlacementBanner
        mode="local"
        placement={placement}
        onOpenCloud={onOpenCloud}
        onSetupCloud={onSetupCloud}
        onMigrateToCloud={canMigrateToCloud ? () => setMigrationOpen(true) : undefined}
      />
      {migrationOpen ? (
        <LocalCloudMigrationDialog open={migrationOpen} onOpenChange={setMigrationOpen} />
      ) : null}
    </>
  ) : null;

  if (status === "loading") return <HushhLoader stage="session" label="Opening One" />;
  if (status === "none") {
    return banner ? (
      <div className="flex h-dvh min-h-0 flex-col">
        {banner}
        <div className="relative min-h-0 flex-1">
          <LocalStart />
        </div>
      </div>
    ) : (
      <LocalStart />
    );
  }
  if (status === "failed") {
    return banner ? (
      <div className="flex h-dvh min-h-0 flex-col">
        {banner}
        <div className="relative min-h-0 flex-1">
          <LocalStartProblem onRetry={() => void readLocalPrincipal()} />
        </div>
      </div>
    ) : (
      <LocalStartProblem onRetry={() => void readLocalPrincipal()} />
    );
  }

  return banner ? (
    <div className="flex h-dvh min-h-0 flex-col">
      {banner}
      <div className="min-h-0 flex-1">
        <LocalOne />
      </div>
    </div>
  ) : (
    <div className="h-dvh min-h-0">
      <LocalOne />
    </div>
  );
}

function LocalOne() {
  const status = useLocalModels();
  const [serverSetup, setServerSetup] = useState(false);
  const [changingModel, setChangingModel] = useState(false);
  if (status === "loading") return <HushhLoader stage="workspace" label="Opening your chat" />;

  const ready = status !== "missing" && (status.server || status.models.some(({ state }) => state === "ready"));
  if (serverSetup && status !== "missing") {
    return (
      <LocalOneChat onChangeModel={() => setChangingModel(true)}>
        <LocalServerSetup
          current={status.server}
          onBack={() => setServerSetup(false)}
          onDone={() => {
            setServerSetup(false);
            setChangingModel(false);
          }}
        />
      </LocalOneChat>
    );
  }
  if (ready && !changingModel) return <LocalOneChat onChangeModel={() => setChangingModel(true)} />;
  return (
    <LocalModelSetup
      status={status}
      onServer={() => setServerSetup(true)}
      onDone={ready ? () => setChangingModel(false) : undefined}
    />
  );
}
