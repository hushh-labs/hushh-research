import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import {
  ACTION_REMINDERS_TITLE,
  LifecycleEmailPreferencePanel,
  NUDGES_AND_GUIDES_TITLE,
  QUIET_HOURS_TITLE,
} from "@/components/account/lifecycle-email-preference-panel";
import { useLifecycleEmailPreference } from "@/components/account/use-lifecycle-email-preference";
import {
  MarketingPreferencePanel,
  PRODUCT_UPDATES_TITLE,
} from "@/components/account/marketing-preference-panel";
import { useMarketingPreference } from "@/components/account/use-marketing-preference";

const mocks = vi.hoisted(() => ({
  token: vi.fn(),
  fetch: vi.fn(),
  toast: vi.fn(),
  dismiss: vi.fn(),
}));

vi.mock("@/lib/services/api-service", () => ({
  ApiService: { getFirebaseIdTokenForOwner: mocks.token, apiFetch: mocks.fetch },
}));
vi.mock("@capacitor/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@capacitor/core")>();
  return { ...actual, Capacitor: { ...actual.Capacitor, isNativePlatform: () => false } };
});
vi.mock("@/lib/capacitor/session-privacy", () => ({
  nativePrivacyObservation: () => ({
    epoch: 0,
    state: { generation: 0, appIsActive: true, shielded: false },
  }),
  subscribeNativePrivacyObservation: () => () => undefined,
}));
vi.mock("@hushh/morphy/ui/morphy", () => ({
  morphyToast: { promise: mocks.toast, dismiss: mocks.dismiss },
}));

const defaultMarketing = {
  enabled: false,
  frequency: "weekly",
  revision: 0,
  generation: null,
  disclosureVersion: "one-email-updates-v1",
  consentAt: null,
  chosenAt: null,
};

const defaultLifecycle = {
  enabled: false,
  actionRemindersEnabled: false,
  nudgesAndGuidesEnabled: false,
  quietHoursEnabled: false,
  timeZone: null,
  mutedSubagents: [],
  revision: 0,
  generation: null,
  deliveryBlocked: false,
};

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

function UnifiedEmailSection() {
  const marketing = useMarketingPreference("owner", "account");
  const lifecycle = useLifecycleEmailPreference("owner");
  return (
    <section aria-label="Email">
      <MarketingPreferencePanel model={marketing} title={PRODUCT_UPDATES_TITLE} />
      <LifecycleEmailPreferencePanel model={lifecycle} />
    </section>
  );
}

beforeEach(() => {
  publishValidatedAuthSessionOwner(null);
  publishValidatedAuthSessionOwner("owner");
  mocks.toast.mockReset().mockReturnValue(99);
  mocks.dismiss.mockReset();
  mocks.token.mockReset().mockResolvedValue("fixture-token");
  mocks.fetch.mockReset().mockImplementation(async (url: string) => {
    if (url.includes("/api/one/lifecycle-email-preferences")) {
      return jsonResponse(defaultLifecycle);
    }
    return jsonResponse(defaultMarketing);
  });
});

afterEach(() => {
  cleanup();
  publishValidatedAuthSessionOwner(null);
});

describe("unified Email preferences section (strict opt-in)", () => {
  it("renders all optional email sub-options OFF by default", async () => {
    render(<UnifiedEmailSection />);

    const productUpdates = await screen.findByRole("switch", { name: PRODUCT_UPDATES_TITLE });
    const actionReminders = await screen.findByRole("switch", { name: ACTION_REMINDERS_TITLE });
    const nudgesAndGuides = await screen.findByRole("switch", { name: NUDGES_AND_GUIDES_TITLE });
    const quietHours = await screen.findByRole("switch", { name: QUIET_HOURS_TITLE });

    expect(productUpdates).not.toBeChecked();
    expect(actionReminders).not.toBeChecked();
    expect(nudgesAndGuides).not.toBeChecked();
    expect(quietHours).not.toBeChecked();
    expect(screen.queryByRole("combobox", { name: "Quiet hours time zone" })).toBeNull();
  });

  it("stages Tier 3/4 & quiet-hours edits and persists via PATCH only after explicit Save", async () => {
    render(<UnifiedEmailSection />);

    const actionReminders = await screen.findByRole("switch", { name: ACTION_REMINDERS_TITLE });
    const quietHours = await screen.findByRole("switch", { name: QUIET_HOURS_TITLE });

    fireEvent.click(actionReminders);
    fireEvent.click(quietHours);

    expect(await screen.findByRole("combobox", { name: "Quiet hours time zone" })).toBeInTheDocument();
    expect(mocks.fetch.mock.calls.every(([, options]) => options.method === "GET")).toBe(true);

    mocks.fetch.mockResolvedValueOnce(
      jsonResponse({
        ...defaultLifecycle,
        enabled: true,
        actionRemindersEnabled: true,
        quietHoursEnabled: true,
        timeZone: "Asia/Kolkata",
        revision: 1,
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Save reminder preferences" }));
    await screen.findByText("Reminder preferences saved.");

    const patchCall = mocks.fetch.mock.calls.find(
      ([url, options]) => url === "/api/one/lifecycle-email-preferences" && options.method === "PATCH",
    );
    expect(patchCall).toBeDefined();
    const sentBody = JSON.parse(patchCall![1].body);
    expect(sentBody).toMatchObject({
      actionRemindersEnabled: true,
      nudgesAndGuidesEnabled: false,
      quietHoursEnabled: true,
      expectedRevision: 0,
    });
    expect(typeof sentBody.timeZone).toBe("string");
    expect(sentBody.timeZone.length).toBeGreaterThan(0);
  });

  it("reverts switches to verified OFF state on save failure without silently enrolling", async () => {
    render(<UnifiedEmailSection />);

    const nudges = await screen.findByRole("switch", { name: NUDGES_AND_GUIDES_TITLE });
    fireEvent.click(nudges);
    expect(nudges).toBeChecked();

    mocks.fetch.mockResolvedValueOnce(jsonResponse({ detail: "Temporary error" }, 503));
    fireEvent.click(screen.getByRole("button", { name: "Save reminder preferences" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Reminder email preferences are temporarily unavailable.",
    );
    await waitFor(() => {
      expect(screen.getByRole("switch", { name: NUDGES_AND_GUIDES_TITLE })).not.toBeChecked();
    });
  });

  it("keeps the warm cache in sync after saving so reopening Account shows saved toggles immediately", async () => {
    const savedLifecycle = {
      ...defaultLifecycle,
      enabled: true,
      actionRemindersEnabled: true,
      nudgesAndGuidesEnabled: true,
      revision: 1,
    };

    const view = render(<UnifiedEmailSection />);
    const actionReminders = await screen.findByRole("switch", { name: ACTION_REMINDERS_TITLE });
    fireEvent.click(actionReminders);

    mocks.fetch.mockResolvedValueOnce(jsonResponse(savedLifecycle));
    fireEvent.click(screen.getByRole("button", { name: "Save reminder preferences" }));
    await screen.findByText("Reminder preferences saved.");

    view.unmount();

    // Reopening the Account sheet with a still-pending GET must not flash stale OFF state.
    mocks.fetch.mockImplementation((url: string) => {
      if (url.includes("/api/one/lifecycle-email-preferences")) {
        return new Promise<Response>(() => undefined);
      }
      return Promise.resolve(jsonResponse(defaultMarketing));
    });

    render(<UnifiedEmailSection />);
    expect(screen.getByRole("switch", { name: ACTION_REMINDERS_TITLE })).toBeChecked();
    expect(screen.getByRole("switch", { name: NUDGES_AND_GUIDES_TITLE })).toBeChecked();
    await screen.findByRole("switch", { name: PRODUCT_UPDATES_TITLE });
  });
});
