import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();

function read(relativePath: string): string {
  return fs.readFileSync(path.join(root, relativePath), "utf8");
}

describe("120fps blur budget, unified motion physics, dock symmetry, and icon continuity", () => {
  it("pins one canonical motion token family and <= 12px static frost blur budget in globals.css", () => {
    const css = read("app/globals.css");
    expect(css).toContain("--motion-curve-enter: cubic-bezier(0.19, 1, 0.22, 1);");
    expect(css).toContain("--motion-curve-exit: cubic-bezier(0.32, 0.72, 0, 1);");
    expect(css).toContain("--motion-popover-enter-duration: 150ms;");
    expect(css).toContain("--motion-popover-exit-duration: 110ms;");
    expect(css).not.toContain("--motion-stack-");
    expect(css).toContain("--motion-sheet-enter-duration: 240ms;");
    expect(css).toContain("--motion-sheet-exit-duration: 190ms;");
    expect(css).toContain("--motion-side-pane-enter-duration: 240ms;");
    expect(css).toContain("--motion-side-pane-exit-duration: 190ms;");

    const blurMatch = css.match(/--app-shell-surface-blur:\s*(\d+)px;/);
    expect(blurMatch).not.toBeNull();
    expect(Number(blurMatch![1])).toBeLessThanOrEqual(12);
  });

  it("bans heavy backdrop-blur-xl/2xl/3xl kernels and modal attachment backdrop blur in core overlay primitives", () => {
    for (const file of [
      "components/ui/popover.tsx",
      "components/ui/dropdown-menu.tsx",
      "components/ui/sheet.tsx",
      "components/ui/dialog.tsx",
      "components/agent/agent-attachment-composer.tsx",
    ]) {
      const source = read(file);
      expect(source, `${file} must not use heavy backdrop-blur-xl/2xl/3xl`).not.toMatch(
        /\bbackdrop-blur-(?:xl|2xl|3xl)\b/,
      );
    }
    const attach = read("components/agent/agent-attachment-composer.tsx");
    expect(attach).not.toContain("withBackdrop");
  });

  it("wires core overlay and stack primitives to shared motion tokens", () => {
    expect(read("components/ui/popover.tsx")).toContain("--motion-popover-enter-duration");
    expect(read("components/ui/dropdown-menu.tsx")).toContain("--motion-popover-enter-duration");
    expect(read("components/ui/sheet.tsx")).toContain("--motion-sheet-enter-duration");
    expect(read("components/ui/dialog.tsx")).toContain("--motion-popover-enter-duration");
    for (const file of ["components/profile/profile-stack-navigator.tsx", "components/ui/sheet.tsx", "components/ui/drawer.tsx"]) {
      expect(read(file), file).toContain("--morphy-spring-route-pop-duration");
      expect(read(file), file).not.toContain("cubic-bezier(");
    }
    const chat = read("components/agent/agent-chat-workspace.tsx");
    expect(chat).not.toContain("--motion-stack-");
    for (const token of ["push-duration", "push-ease", "pop-duration", "pop-ease"]) {
      expect(chat).toContain(`--morphy-spring-route-${token}`);
    }
    // Both the One and the Puppy One layer read the shared entry.
    expect(chat.match(/AGENT_SURFACE_MOTION\[agentSurface\]/g)).toHaveLength(2);
  });

  it("keeps the voice wave orb on the left across OneVoiceControl, CommandAgentBar, and Chat composer", () => {
    const liveVoice = read("components/one-voice/one-voice-control.tsx");
    const fallbackVoice = read("components/agent/command-agent-bar.tsx");
    expect(liveVoice).toContain("AGENT_DOCK_ROW_CLASSNAME");
    expect(fallbackVoice).toContain("AGENT_DOCK_ROW_CLASSNAME");
    expect(liveVoice).toContain('data-agent-dock-slots="left-voice"');
    expect(fallbackVoice).toContain('data-agent-dock-slots="left-voice"');
    const idleIdx = liveVoice.indexOf('data-agent-dock-slots="left-voice"');
    const voiceBtnIdx = liveVoice.indexOf('data-testid="one-voice-agent-bar-start-icon"', idleIdx);
    const keyboardBtnIdx = liveVoice.indexOf('data-testid="one-voice-type-instead"', idleIdx);
    expect(voiceBtnIdx).toBeGreaterThan(idleIdx);
    expect(keyboardBtnIdx).toBeGreaterThan(voiceBtnIdx);
  });

  it("carries parent icons into pushed Profile & Connector detail headers without generic sparkle fallbacks", () => {
    const pane = read("components/app-ui/profile-pane.tsx");
    const iconResolver = read("components/profile/profile-pane-header-icon.tsx");
    expect(pane).toContain("resolveProfilePaneHeaderIcon");
    expect(iconResolver).not.toMatch(/\bSparkles?\b/);
    const connectors = read("components/connections/private-owner-connectors-panel.tsx");
    expect(connectors).toContain('aria-label="Refresh connection"');
    expect(connectors).toContain("showGoogleRefresh");
  });
});
