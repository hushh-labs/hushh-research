import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  AGENT_FAULT_TEXT,
  resolveAgentEdgeState,
  resolveAgentFault,
} from "@/lib/agent/agent-edge-state";

const base = {
  isPuppySurface: false,
  hasAgentAccess: true,
  isConfirmedStart: false,
  isPendingWake: false,
  fault: null,
  livePresence: null,
  isStreaming: false,
  isBusy: false,
} as const;

describe("agent fault", () => {
  it("comes only from the pod's gone verdict or a failed setup", () => {
    expect(resolveAgentFault({ livePresence: "gone", deploymentState: "active" })).toBe("not_responding");
    expect(resolveAgentFault({ livePresence: null, deploymentState: "failed" })).toBe("setup_failed");
    expect(resolveAgentFault({ livePresence: "unknown", deploymentState: "active" })).toBeNull();
    expect(resolveAgentFault({ livePresence: "waking", deploymentState: "active" })).toBeNull();
    expect(resolveAgentFault({ livePresence: null, deploymentState: null })).toBeNull();
  });

  it("clears when the pod answers awake, even over a stale failed row", () => {
    expect(resolveAgentFault({ livePresence: "awake", deploymentState: "failed" })).toBeNull();
  });

  it("says what happened in plain words", () => {
    expect(AGENT_FAULT_TEXT.not_responding).toBe("Not responding");
    expect(AGENT_FAULT_TEXT.setup_failed).toBe("Setup did not finish");
  });
});

describe("identity pill edge", () => {
  it("draws the amber starting trail for active starts, checks, and pending reconnects", () => {
    expect(resolveAgentEdgeState({ ...base, isConfirmedStart: true, isPendingWake: true })).toBe("starting");
    expect(resolveAgentEdgeState({ ...base, isPendingWake: true })).toBe("starting");
  });

  it("settles to online once the agent answers or streams and rides amber while reconnecting", () => {
    expect(resolveAgentEdgeState({ ...base, livePresence: "awake" })).toBe("online");
    expect(resolveAgentEdgeState({ ...base, isStreaming: true, isBusy: true })).toBe("online");
    expect(resolveAgentEdgeState({ ...base, isBusy: true })).toBeNull();
    expect(resolveAgentEdgeState({ ...base, livePresence: "unknown" })).toBe("starting");
  });

  it("shows error on a real fault and recovers to starting, then online", () => {
    expect(resolveAgentEdgeState({ ...base, fault: "not_responding", livePresence: "gone" })).toBe("error");
    expect(resolveAgentEdgeState({ ...base, fault: "setup_failed", isBusy: true })).toBe("error");
    expect(resolveAgentEdgeState({ ...base, fault: "not_responding", isConfirmedStart: true })).toBe("starting");
    expect(resolveAgentEdgeState({ ...base, livePresence: "awake" })).toBe("online");
  });

  it("never draws on Puppy One or before One can be reached", () => {
    expect(resolveAgentEdgeState({ ...base, isPuppySurface: true, fault: "not_responding" })).toBeNull();
    expect(resolveAgentEdgeState({ ...base, hasAgentAccess: false, isConfirmedStart: true })).toBeNull();
  });
});

describe("header wiring", () => {
  const root = path.resolve(__dirname, "../../..");
  const workspace = readFileSync(path.join(root, "components/agent/agent-chat-workspace.tsx"), "utf8");
  const bubble = readFileSync(path.join(root, "components/agent/workspace/agent-bubble.tsx"), "utf8");
  const css = readFileSync(path.join(root, "app/globals.css"), "utf8");

  it("drives the pill from the resolver and names the subtitle as its description", () => {
    expect(workspace).toContain("data-agent-state={agentEdgeState ?? undefined}");
    expect(workspace).toContain("aria-describedby={agentHeaderStatusId}");
    expect(workspace).toMatch(/isPuppySurface \? \(\s*<p id=\{agentHeaderStatusId\} aria-live="polite"[^>]*>\s*\{puppyConnectionLabel\(/);
    expect(workspace).toContain("id={agentHeaderStatusId} />");
    expect(workspace).toContain(
      'const wakeStatus = useRotatingWakeLine(\n    isConfirmedStart || (!isPuppySurface && hasChatAccess && !agentFault && chatWake.livePresence === "unknown"),\n  );',
    );
    expect(workspace).toContain("if (isTurnReconnecting) return wakeStatus;");
    expect(workspace).toContain("if (agentFault) return AGENT_FAULT_TEXT[agentFault];");
  });

  it("draws no presence dot beside the subtitle text", () => {
    const subtitle = bubble.slice(bubble.indexOf("export function ChatAgentSubtitle"), bubble.indexOf("export type ActiveToolCall"));
    expect(subtitle).not.toMatch(/presenceDot|rounded-full|PRESENCE_DOT/);
    expect(workspace).not.toContain("presenceDot=");
  });

  it("keeps the ring inside the pill's padding box, which paint containment clips to", () => {
    // The centered header gives the pill paint containment; a ring drawn over
    // the border (negative inset) is clipped away and no state shows at all.
    expect(css).toMatch(/\[data-agent-chat-header-region="identity"\] > div:last-child \{[^}]*contain: layout style paint/);
    const edge = css.match(/\n\[data-agent-edge\] \{([^}]*)\}/)?.[1] ?? "";
    expect(edge).toMatch(/\binset: 0;/);
    expect(edge).not.toMatch(/inset: -/);
  });

  it("paints error as a still destructive edge in Light and Dark", () => {
    const light = css.match(/\n\[data-agent-state="error"\] > \[data-agent-edge\] \{([^}]*)\}/);
    const dark = css.match(/\n\.dark \[data-agent-state="error"\] > \[data-agent-edge\] \{([^}]*)\}/);
    expect(light?.[1]).toContain("var(--destructive)");
    expect(light?.[1]).toContain("opacity: 1");
    expect(dark?.[1]).toContain("var(--destructive)");
    expect(css).not.toMatch(/\[data-agent-state="error"\][^{]*\{[^}]*animation/);
  });
});
