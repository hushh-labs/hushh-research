// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";

import { AgentSectionIcon } from "@/components/app-ui/agent-section-icon";
import {
  buildModes,
  OneAgentRosterBody,
  useAgentRosterView,
  type AgentMetric,
} from "@/components/dashboard/one-agent-roster";
import { ArrowLeft } from "@/components/icons";
import type { LocalPageProps } from "@/components/local-one/local-page";
import { NeedsAccount } from "@/components/local-one/needs-account";
import { Button } from "@/components/ui/button";
import type { LocalItem } from "@/lib/desktop/library";
import { countSaved } from "@/lib/desktop/local-memory";
import { openLocalAgent } from "@/lib/desktop/local-pages";
import { getCapabilitySetupCopy } from "@/lib/onboarding/capability-setup-copy";
import { ONE_CAPABILITIES } from "@/lib/onboarding/one-capabilities";

const SIGN_IN: AgentMetric = { value: "", label: "Sign in" };

/** What is on this computer. Undefined until it is read, or when it can't be. */
interface Counts {
  saved: number;
  files: number;
  tasks: number;
}

/** The files on the Files page: not in the trash, also not inside a folder that is. */
function countFiles(items: LocalItem[]): number {
  const byId = new Map(items.map((item) => [item.id, item]));
  const inTrash = (item: LocalItem | undefined): boolean =>
    Boolean(item && (item.trashedAt || (item.folderId && inTrash(byId.get(item.folderId)))));
  return items.filter((item) => item.kind === "file" && !inTrash(item)).length;
}

const counted = (count: number | undefined, one: string, many: string): AgentMetric => ({
  value: count === undefined ? "—" : String(count),
  label: count === 1 ? one : many,
});

/** The web's agents. Memory, files and tasks are on this computer; the others need an account. */
export function LocalDashboard({ agent, onFiles, onTasks }: LocalPageProps) {
  const [counts, setCounts] = useState<Counts>();
  const opened = useSearchParams()?.get("open");

  const read = useCallback(async () => {
    try {
      const [about, { tasks }, items] = await Promise.all([
        agent.listFiles(),
        agent.listPlans(),
        window.__HUSHH_DESKTOP__?.library?.list() ?? [],
      ]);
      setCounts({
        saved: countSaved(about.find(({ name }) => name === "memory.md")?.text ?? ""),
        files: countFiles(items),
        tasks: tasks.filter(({ completed }) => !completed).length,
      });
    } catch {
      setCounts(undefined);
    }
  }, [agent]);
  useEffect(() => {
    void read();
    return agent.onNotice(() => void read());
  }, [agent, read]);

  const modes = useMemo(() => {
    const metrics = Object.fromEntries(ONE_CAPABILITIES.map(({ id }) => [id, SIGN_IN]));
    metrics.pkm = counted(counts?.saved, "saved", "saved");
    metrics.files = counted(counts?.files, "file", "files");
    metrics.goals = counted(counts?.tasks, "task", "tasks");
    return buildModes({}, metrics, true, false);
  }, [counts]);
  const model = useAgentRosterView(modes);
  const mode = modes.find(({ id }) => id === opened);

  if (mode)
    return (
      <div>
        <Button type="button" variant="ghost" size="compact" onClick={() => openLocalAgent(null)}>
          <ArrowLeft aria-hidden className="size-4" />
          Dashboard
        </Button>
        <NeedsAccount
          icon={
            <AgentSectionIcon
              id={mode.id}
              icon={mode.icon}
              tone={mode.tone}
              paletteIndex={mode.paletteIndex}
              isActive
              size="roster"
              treatment="profile"
              glyphContrast="default"
            />
          }
          title={mode.title}
          href={ONE_CAPABILITIES.find(({ id }) => id === mode.id)?.href ?? mode.href}
          text={getCapabilitySetupCopy(mode.id)?.setupBlurb ?? mode.description}
        />
      </div>
    );
  const here: Record<string, () => void> = { pkm: () => onFiles("you"), files: () => onFiles("files"), goals: onTasks };
  return (
    <OneAgentRosterBody
      model={model}
      onOpen={({ id }) => (here[id] ?? (() => openLocalAgent(id)))()}
    />
  );
}
