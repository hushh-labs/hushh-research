import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import {
  ACTION_REMINDERS_TITLE,
  NUDGES_AND_GUIDES_TITLE,
  QUIET_HOURS_TITLE,
} from "@/components/account/lifecycle-email-preference-panel";
import { PRODUCT_UPDATES_TITLE } from "@/components/account/marketing-preference-panel";
import {
  EMAIL_EMBEDDED_MASTER_TITLE,
  EMAIL_MASTER_TITLE,
  EMAIL_OFF_SUMMARY,
  EMAIL_UNAVAILABLE_SUMMARY,
  UnifiedEmailPreferencesPanel,
} from "@/components/account/unified-email-preferences-panel";
import { useLifecycleEmailPreference } from "@/components/account/use-lifecycle-email-preference";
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

function Harness({ embeddedInDisclosure = false }: { embeddedInDisclosure?: boolean }) {
  const marketing = useMarketingPreference("owner-unified", "account");
  const lifecycle = useLifecycleEmailPreference("owner-unified");
  return (
    <UnifiedEmailPreferencesPanel
      marketing={marketing}
      lifecycle={lifecycle}
      embeddedInDisclosure={embeddedInDisclosure}
    />
  );
}

beforeEach(() => {
  publishValidatedAuthSessionOwner(null);
  publishValidatedAuthSessionOwner("owner-unified");
  mocks.toast.mockReset().mockReturnValue(88);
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

describe("UnifiedEmailPreferencesPanel (max 2 switches, strict #10554 opt-in)", () => {
  it("renders a single OFF master switch by default with zero secondary toggles or dropdowns", async () => {
    render(<Harness />);

    const masterSwitch = await screen.findByRole("switch", { name: EMAIL_MASTER_TITLE });
    expect(masterSwitch).not.toBeChecked();
    expect(screen.getAllByRole("switch")).toHaveLength(1);
    expect(screen.getByText(EMAIL_OFF_SUMMARY)).toBeInTheDocument();
    expect(screen.queryByTestId("email-category-chips")).toBeNull();
    expect(screen.queryByRole("switch", { name: QUIET_HOURS_TITLE })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Email frequency" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Save email preferences" })).toBeNull();
  });

  it("enables only Action reminders on master opt-in, caps total switches at 2, and saves via 1 unified button", async () => {
    render(<Harness />);

    const masterSwitch = await screen.findByRole("switch", { name: EMAIL_MASTER_TITLE });
    fireEvent.click(masterSwitch);

    // Master switch + Quiet hours = 2 switches maximum
    expect(screen.getAllByRole("switch")).toHaveLength(2);

    // Strict #10554 opt-in: turning master ON selects Action reminders only
    const actionChip = screen.getByRole("button", { name: ACTION_REMINDERS_TITLE });
    const nudgesChip = screen.getByRole("button", { name: NUDGES_AND_GUIDES_TITLE });
    const productChip = screen.getByRole("button", { name: PRODUCT_UPDATES_TITLE });
    expect(actionChip).toHaveAttribute("aria-pressed", "true");
    expect(nudgesChip).toHaveAttribute("aria-pressed", "false");
    expect(productChip).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("combobox", { name: "Email frequency" })).toBeNull();

    // Selecting Product news reveals inline cadence without adding any new switch
    fireEvent.click(productChip);
    expect(productChip).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("combobox", { name: "Email frequency" })).toBeInTheDocument();
    expect(screen.getAllByRole("switch")).toHaveLength(2);

    // Turning on Quiet hours reveals inline time zone picker (still max 2 switches)
    fireEvent.click(screen.getByRole("switch", { name: QUIET_HOURS_TITLE }));
    expect(screen.getByRole("combobox", { name: "Quiet hours time zone" })).toBeInTheDocument();
    expect(screen.getAllByRole("switch")).toHaveLength(2);

    // Zero writes prior to explicit Save confirmation
    expect(mocks.fetch.mock.calls.every(([, options]) => options.method === "GET")).toBe(true);

    // Single unified Save persists both changed endpoints cleanly
    mocks.fetch.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url.includes("/api/one/lifecycle-email-preferences") && options?.method === "PATCH") {
        return jsonResponse({
          ...defaultLifecycle,
          enabled: true,
          actionRemindersEnabled: true,
          quietHoursEnabled: true,
          timeZone: "Asia/Kolkata",
          revision: 1,
        });
      }
      if (!url.includes("/api/one/lifecycle-email-preferences") && options?.method === "PUT") {
        return jsonResponse({
          ...defaultMarketing,
          enabled: true,
          frequency: "weekly",
          revision: 1,
        });
      }
      return jsonResponse(
        url.includes("/api/one/lifecycle-email-preferences") ? defaultLifecycle : defaultMarketing,
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "Save email preferences" }));
    await screen.findByText("Email preferences saved.");

    const writeMethods = mocks.fetch.mock.calls
      .filter(([, options]) => options.method !== "GET")
      .map(([url, options]) => `${options.method}:${url}`);
    expect(writeMethods).toHaveLength(2);
    expect(writeMethods.some((entry) => entry.startsWith("PATCH:/api/one/lifecycle-email-preferences"))).toBe(
      true,
    );
    expect(writeMethods.some((entry) => entry.startsWith("PUT:"))).toBe(true);
  });

  it("hides Quiet hours when only Product news is selected (down to 1 switch)", async () => {
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url.includes("/api/one/lifecycle-email-preferences")) {
        return jsonResponse(defaultLifecycle);
      }
      return jsonResponse({
        ...defaultMarketing,
        enabled: true,
        frequency: "weekly",
        revision: 1,
      });
    });

    render(<Harness />);

    const masterSwitch = await screen.findByRole("switch", { name: EMAIL_MASTER_TITLE });
    expect(masterSwitch).toBeChecked();
    expect(screen.getAllByRole("switch")).toHaveLength(1);
    expect(screen.queryByRole("switch", { name: QUIET_HOURS_TITLE })).toBeNull();
    expect(screen.getByRole("combobox", { name: "Email frequency" })).toBeInTheDocument();

    // Turning master OFF disables marketing and collapses cleanly to 1 OFF row
    fireEvent.click(masterSwitch);
    expect(masterSwitch).not.toBeChecked();
    expect(screen.queryByTestId("email-category-chips")).toBeNull();
    expect(screen.getByRole("button", { name: "Save email preferences" })).toBeInTheDocument();
  });

  it("reverts safely to OFF with an alert if saving fails (never silently enrolls)", async () => {
    render(<Harness />);

    const masterSwitch = await screen.findByRole("switch", { name: EMAIL_MASTER_TITLE });
    fireEvent.click(masterSwitch);
    expect(masterSwitch).toBeChecked();

    mocks.fetch.mockResolvedValueOnce(jsonResponse({ detail: "Temporary error" }, 503));
    fireEvent.click(screen.getByRole("button", { name: "Save email preferences" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Reminder email preferences are temporarily unavailable.",
    );
    await waitFor(() => {
      expect(screen.getByRole("switch", { name: EMAIL_MASTER_TITLE })).not.toBeChecked();
    });
    expect(screen.getAllByRole("switch")).toHaveLength(1);
  });

  it("degrades per endpoint when marketing fails while lifecycle is enabled (never locks out or falsely shows Off)", async () => {
    mocks.fetch.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url.includes("/api/one/lifecycle-email-preferences")) {
        if (options?.method === "PATCH") {
          return jsonResponse({
            ...defaultLifecycle,
            enabled: false,
            actionRemindersEnabled: false,
            nudgesAndGuidesEnabled: false,
            quietHoursEnabled: false,
            revision: 2,
          });
        }
        return jsonResponse({
          ...defaultLifecycle,
          enabled: true,
          actionRemindersEnabled: true,
          revision: 1,
        });
      }
      return jsonResponse({ detail: "Marketing unavailable" }, 503);
    });

    render(<Harness />);

    const masterSwitch = await screen.findByRole("switch", { name: EMAIL_MASTER_TITLE });
    expect(masterSwitch).toBeChecked();
    expect(screen.queryByText(EMAIL_OFF_SUMMARY)).toBeNull();
    expect(screen.getByTestId("email-marketing-partial-error")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Retry product news preferences" }),
    ).toBeInTheDocument();

    // User can still turn off & save the healthy reminder endpoint despite marketing outage
    fireEvent.click(masterSwitch);
    expect(masterSwitch).not.toBeChecked();
    expect(screen.queryByText(EMAIL_OFF_SUMMARY)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Save email preferences" }));
    await screen.findByText("Email preferences saved.");

    const writeUrls = mocks.fetch.mock.calls
      .filter(([, options]) => options.method !== "GET")
      .map(([url, options]) => `${options.method}:${url}`);
    expect(writeUrls).toEqual(["PATCH:/api/one/lifecycle-email-preferences"]);
  });

  it("degrades per endpoint when lifecycle fails while marketing is enabled", async () => {
    mocks.fetch.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url.includes("/api/one/lifecycle-email-preferences")) {
        return jsonResponse({ detail: "Lifecycle unavailable" }, 503);
      }
      if (options?.method === "PUT") {
        return jsonResponse({
          ...defaultMarketing,
          enabled: false,
          frequency: "weekly",
          revision: 2,
        });
      }
      return jsonResponse({
        ...defaultMarketing,
        enabled: true,
        frequency: "weekly",
        revision: 1,
      });
    });

    render(<Harness />);

    const masterSwitch = await screen.findByRole("switch", { name: EMAIL_MASTER_TITLE });
    expect(masterSwitch).toBeChecked();
    expect(screen.queryByText(EMAIL_OFF_SUMMARY)).toBeNull();
    expect(screen.getByTestId("email-lifecycle-partial-error")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry reminder preferences" })).toBeInTheDocument();

    // Turning master OFF disables the healthy marketing endpoint and saves cleanly
    fireEvent.click(masterSwitch);
    fireEvent.click(screen.getByRole("button", { name: "Save email preferences" }));
    await screen.findByText("Email preferences saved.");

    const writeMethods = mocks.fetch.mock.calls
      .filter(([, options]) => options.method !== "GET")
      .map(([, options]) => options.method);
    expect(writeMethods).toEqual(["PUT"]);
  });

  it("does not display Off summary when both endpoints fail to load", async () => {
    mocks.fetch.mockImplementation(async () => jsonResponse({ detail: "Unavailable" }, 503));

    render(<Harness />);

    expect(await screen.findByText(EMAIL_UNAVAILABLE_SUMMARY)).toBeInTheDocument();
    expect(screen.queryByText(EMAIL_OFF_SUMMARY)).toBeNull();
    expect(screen.getByRole("button", { name: "Retry email preferences" }).className).toContain(
      "min-h-11",
    );
  });

  it("omits duplicate Email updates heading and summary when embedded inside Profile disclosure", async () => {
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url.includes("/api/one/lifecycle-email-preferences")) {
        return jsonResponse({
          ...defaultLifecycle,
          enabled: true,
          actionRemindersEnabled: true,
          nudgesAndGuidesEnabled: true,
          quietHoursEnabled: true,
          timeZone: "Asia/Kolkata",
          revision: 1,
        });
      }
      return jsonResponse({
        ...defaultMarketing,
        enabled: true,
        frequency: "daily",
        revision: 1,
      });
    });

    render(<Harness embeddedInDisclosure />);

    const masterSwitch = await screen.findByRole("switch", { name: EMAIL_MASTER_TITLE });
    expect(masterSwitch).toBeChecked();
    expect(screen.getByText(EMAIL_EMBEDDED_MASTER_TITLE)).toBeInTheDocument();
    // Never repeats the parent disclosure's "Email updates" heading or summary string
    expect(screen.queryByText(EMAIL_MASTER_TITLE)).toBeNull();
    expect(
      screen.queryByText("Action reminders · Follow-ups · Product news (Daily)"),
    ).toBeNull();
    // Preserves max 2 switches and all controls cleanly
    expect(screen.getAllByRole("switch")).toHaveLength(2);
    expect(screen.getByRole("combobox", { name: "Email frequency" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Quiet hours time zone" })).toBeInTheDocument();
  });
});
