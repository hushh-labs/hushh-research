import { act, render, waitFor } from "@testing-library/react";
import { memo, useEffect, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  AgentRuntimeStateProvider,
  useAgentRuntimeState,
  useAppRuntimeStateOptional,
  type AgentRuntimeState,
} from "@/lib/agent/agent-runtime-context";
import {
  clearVoiceSurfaceMetadata,
  getVoiceSurfaceMetadata,
  publishVoiceSurfaceMetadata,
  usePublishVoiceSurfaceMetadata,
} from "@/lib/finance/actions/voice-surface-metadata";
import {
  registerMountedLocalActionHandler,
  unregisterMountedLocalActionHandler,
} from "@/lib/agent/local-onboarding-actions";
import {
  forgetVoicePreferences,
  updateVoicePreferences,
} from "@/lib/agent/voice-preferences";

let mockPathname = "/one/profile";
const cacheMocks = vi.hoisted(() => ({
  values: new Map<string, unknown>(),
  listeners: new Set<(event: { type: "set"; key: string }) => void>(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    user: { uid: "firebase-identity" },
    userId: "user_1",
  }),
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({
    isVaultUnlocked: false,
    vaultOwnerToken: null,
    tokenExpiresAt: null,
  }),
}));

vi.mock("@/lib/persona/persona-context", () => ({
  usePersonaState: () => ({
    activePersona: "investor",
    primaryNavPersona: "investor",
    personaTransitionTarget: null,
    riaSetupAvailable: false,
    riaSwitchAvailable: false,
  }),
}));

vi.mock("@/lib/stores/finance-session-store", () => {
  // The real store hands out the same objects until one changes.
  const state = { analysisParams: null, busyOperations: {} };
  return { useKaiSession: (selector: (state: unknown) => unknown) => selector(state) };
});

vi.mock("@/lib/services/cache-service", () => ({
  CACHE_KEYS: {
    PORTFOLIO_DATA: (uid: string) => `portfolio:${uid}`,
    DOMAIN_DATA: (uid: string, domain: string) => `domain:${uid}:${domain}`,
    PRE_VAULT_BOOTSTRAP: (uid: string) => `pre-vault:${uid}`,
  },
  CacheService: {
    getInstance: () => ({
      get: (key: string) => cacheMocks.values.get(key) ?? null,
      subscribe: (listener: (event: { type: "set"; key: string }) => void) => {
        cacheMocks.listeners.add(listener);
        return () => cacheMocks.listeners.delete(listener);
      },
    }),
  },
}));

function Probe({ onValue }: { onValue: (value: AgentRuntimeState) => void }) {
  const runtime = useAgentRuntimeState();
  useEffect(() => {
    onValue(runtime);
  }, [onValue, runtime]);
  return (
    <div data-testid="screen">
      {runtime.screen}:{runtime.appRuntimeState.route.subview ?? ""}
    </div>
  );
}

describe("AgentRuntimeStateProvider", () => {
  beforeEach(() => {
    mockPathname = "/one/profile";
    window.history.replaceState({}, "", "/one/profile");
    cacheMocks.values.clear();
    cacheMocks.listeners.clear();
    clearVoiceSurfaceMetadata("login_surface");
    forgetVoicePreferences("user_1");
  });

  it("updates shared runtime context for query-only route changes", async () => {
    const seen: AgentRuntimeState[] = [];
    const view = render(
      <AgentRuntimeStateProvider>
        <Probe onValue={(value) => seen.push(value)} />
      </AgentRuntimeStateProvider>
    );

    await waitFor(() => {
      expect(seen.at(-1)?.screen).toBe("profile_account");
    });

    act(() => {
      window.history.pushState({}, "", "/one/profile?panel=gmail&tab=account");
    });
    view.rerender(
      <AgentRuntimeStateProvider>
        <Probe onValue={(value) => seen.push(value)} />
      </AgentRuntimeStateProvider>,
    );

    await waitFor(() => {
      const latest = seen.at(-1);
      expect(latest?.screen).toBe("profile_gmail_panel");
      expect(latest?.appRuntimeState.route.pathname).toBe(
        "/one/profile?panel=gmail&tab=account"
      );
      expect(latest?.oneVoiceContextSnapshot.revisions.route).toBeTruthy();
      expect(latest?.morphyAxSnapshot.context.screen).toBe("profile_gmail_panel");
      expect(latest?.morphyAxPresentation).toBe("idle");
    });
  });

  it("publishes onboarding journey cache writes without remounting the provider", async () => {
    mockPathname = "/one/setup";
    const seen: AgentRuntimeState[] = [];
    render(
      <AgentRuntimeStateProvider>
        <Probe onValue={(value) => seen.push(value)} />
      </AgentRuntimeStateProvider>
    );

    await waitFor(() => expect(seen.at(-1)?.oneVoiceContextSnapshot.onboarding.phase).toBe("setup_hub"));

    cacheMocks.values.set("pre-vault:user_1", {
      userId: "user_1",
      phoneVerified: true,
      setupCompleted: false,
      setupCapabilityIds: ["gmail"],
      onboardingPhase: "external_connector",
      onboardingActiveCapability: "gmail",
      onboardingCallbackState: "pending",
    });
    act(() => {
      for (const listener of cacheMocks.listeners) {
        listener({ type: "set", key: "pre-vault:user_1" });
      }
    });

    await waitFor(() => {
      const onboarding = seen.at(-1)?.oneVoiceContextSnapshot.onboarding;
      // The verified current setup-hub route remains phase authority, while
      // durable connector/capability progress refreshes immediately.
      expect(onboarding?.phase).toBe("setup_hub");
      expect(onboarding?.active_capability).toBe("gmail");
      expect(onboarding?.callback_state).toBe("pending");
      expect(onboarding?.setup_capability_ids).toEqual(["gmail"]);
    });
  });

  it("rebuilds One's snapshot when a page publishes a new visible action", async () => {
    mockPathname = "/login";
    window.history.replaceState({}, "", "/login");
    const seen: AgentRuntimeState[] = [];
    render(
      <AgentRuntimeStateProvider>
        <Probe onValue={(value) => seen.push(value)} />
      </AgentRuntimeStateProvider>
    );

    await waitFor(() => expect(seen.at(-1)?.screen).toBe("login"));
    act(() => {
      registerMountedLocalActionHandler(
        "auth.open_terms",
        "runtime-context-test",
        () => ({ status: "succeeded", summary: "Terms opened." }),
      );
      publishVoiceSurfaceMetadata("login_surface", {
        screenId: "login",
        controls: [
          {
            id: "auth_terms",
            actionId: "auth.open_terms",
            label: "Terms",
          },
        ],
      });
    });

    await waitFor(() => {
      expect(seen.at(-1)?.oneVoiceContextSnapshot.available_action_ids).toContain(
        "auth.open_terms",
      );
      expect(seen.at(-1)?.oneVoiceContextSnapshot.ui.visible_control_ids).toContain(
        "auth_terms",
      );
    });
    act(() => {
      unregisterMountedLocalActionHandler(
        "auth.open_terms",
        "runtime-context-test",
      );
    });
  });

  it("wakes readers only when a screen has something new to say, and app-state readers not at all", async () => {
    const seen: AgentRuntimeState[] = [];
    const app = vi.fn();
    const AppReader = memo(function AppReader() { app(useAppRuntimeStateOptional()); return null; });
    const FullReader = memo(function FullReader() { seen.push(useAgentRuntimeState()); return null; });
    const Screen = memo(function Screen({ state }: { state: { count: number } }) {
      usePublishVoiceSurfaceMetadata({ screenId: "one_feed", screenMetadata: { count: state.count } });
      return null;
    });
    let show: (state: { count: number }) => void = () => {};
    function Host() {
      const [state, setState] = useState({ count: 1 });
      useEffect(() => { show = setState; }, []);
      return <Screen state={state} />;
    }
    render(<AgentRuntimeStateProvider><AppReader /><FullReader /><Host /></AgentRuntimeStateProvider>);
    await act(async () => {});
    const [full, narrow] = [seen.length, app.mock.calls.length];
    act(() => show({ count: 1 }));
    expect(seen).toHaveLength(full);
    act(() => show({ count: 2 }));
    expect(seen.length).toBeGreaterThan(full);
    expect(app).toHaveBeenCalledTimes(narrow);
  });

  it("lets the part of a screen that drew last describe it, even with the same words", async () => {
    type Draw = { screenId: string };
    const shown = () => getVoiceSurfaceMetadata()?.screenId;
    const Part = ({ says }: { says: Draw }) => { usePublishVoiceSurfaceMetadata(says); return null; };
    const [detail, flow] = [{ screenId: "portfolio_detail" }, { screenId: "portfolio_flow" }];
    const view = render(<><Part says={detail} /><Part says={flow} /></>);
    expect(shown()).toBe("portfolio_flow");
    view.rerender(<><Part says={{ ...detail }} /><Part says={flow} /></>);
    expect(shown()).toBe("portfolio_detail");
    view.unmount();
    expect(getVoiceSurfaceMetadata()).toBeNull();
  });

  it("reflects the person's own voice preferences in the live snapshot, reactively", async () => {
    const seen: AgentRuntimeState[] = [];
    render(
      <AgentRuntimeStateProvider>
        <Probe onValue={(value) => seen.push(value)} />
      </AgentRuntimeStateProvider>
    );

    await waitFor(() => {
      expect(seen.at(-1)?.oneVoiceContextSnapshot.voice_settings).toEqual({
        voice_enabled: true,
        require_tap_confirmation: false,
        disabled_domains: [],
      });
    });

    act(() => {
      updateVoicePreferences("user_1", (current) => ({
        ...current,
        voiceEnabled: false,
        requireTapConfirmation: true,
        disabledDomains: ["location"],
      }));
    });

    await waitFor(() => {
      expect(seen.at(-1)?.oneVoiceContextSnapshot.voice_settings).toEqual({
        voice_enabled: false,
        require_tap_confirmation: true,
        disabled_domains: ["location"],
      });
    });
  });
});
