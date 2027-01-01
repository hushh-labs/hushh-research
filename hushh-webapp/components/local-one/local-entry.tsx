"use client";

import { useState } from "react";

import { HushhLoader } from "@/components/app-ui/hushh-loader";
import { LocalModelSetup, LocalServerSetup } from "@/components/local-one/local-model-setup";
import { LocalOneChat } from "@/components/local-one/local-one-chat";
import { LocalStart, LocalStartProblem } from "@/components/local-one/local-start";
import { readLocalPrincipal } from "@/lib/desktop/local-principal";
import { useLocalPrincipal } from "@/lib/desktop/use-local-principal";
import { useLocalModels } from "@/lib/desktop/use-local-models";

/** One in the desktop app without an account: start, get a model, then the chat on this computer. */
export function LocalEntry() {
  const { status } = useLocalPrincipal();
  if (status === "loading") return <HushhLoader stage="session" label="Opening One" />;
  if (status === "none") return <LocalStart />;
  if (status === "failed") return <LocalStartProblem onRetry={() => void readLocalPrincipal()} />;
  return <LocalOne />;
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
