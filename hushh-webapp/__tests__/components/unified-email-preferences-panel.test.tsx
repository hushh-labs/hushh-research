import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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

function Harness({
  ownerId = "owner-unified",
  embeddedInDisclosure = false,
}: {
  ownerId?: string;
  embeddedInDisclosure?: boolean;
}) {
  const marketing = useMarketingPreference(ownerId, "account");
  const lifecycle = useLifecycleEmailPreference(ownerId);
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

  it("omits duplicate Email updates heading and binds visible Allow email updates label when embedded", async () => {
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

    // Embedded switch is bound directly to the visible "Allow email updates" label
    const masterSwitch = await screen.findByRole("switch", {
      name: EMAIL_EMBEDDED_MASTER_TITLE,
    });
    expect(masterSwitch).toBeChecked();
    expect(screen.getByLabelText(EMAIL_EMBEDDED_MASTER_TITLE)).toBe(masterSwitch);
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

  it("prevents a delayed background refresh from clobbering a newer local opt-out draft and hiding Save", async () => {
    const ownerId = "owner-stale-refresh";
    publishValidatedAuthSessionOwner(ownerId);

    // 1. First mount populates the warm lifecycle cache with reminders enabled.
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url.includes("/api/one/lifecycle-email-preferences")) {
        return jsonResponse({
          ...defaultLifecycle,
          enabled: true,
          actionRemindersEnabled: true,
          revision: 2,
        });
      }
      return jsonResponse(defaultMarketing);
    });

    const firstMount = render(<Harness ownerId={ownerId} />);
    const firstSwitch = await screen.findByRole("switch", { name: EMAIL_MASTER_TITLE });
    expect(firstSwitch).toBeChecked();
    firstMount.unmount();

    // 2. Reopen panel while background GET is delayed; user immediately opts out.
    let resolveDelayedLifecycleRefresh!: (res: Response) => void;
    mocks.fetch.mockImplementation((url: string) => {
      if (url.includes("/api/one/lifecycle-email-preferences")) {
        return new Promise<Response>((resolve) => {
          resolveDelayedLifecycleRefresh = resolve;
        });
      }
      return Promise.resolve(jsonResponse(defaultMarketing));
    });

    render(<Harness ownerId={ownerId} />);
    const reopenedSwitch = await screen.findByRole("switch", { name: EMAIL_MASTER_TITLE });
    expect(reopenedSwitch).toBeChecked();

    fireEvent.click(reopenedSwitch);
    expect(reopenedSwitch).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Save email preferences" })).toBeInTheDocument();

    // 3. Delayed background refresh resolves with older enabled=true payload.
    await act(async () => {
      resolveDelayedLifecycleRefresh(
        jsonResponse({
          ...defaultLifecycle,
          enabled: true,
          actionRemindersEnabled: true,
          revision: 3,
        }),
      );
    });

    // Local opt-out draft and Save button must survive intact.
    expect(screen.getByRole("switch", { name: EMAIL_MASTER_TITLE })).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Save email preferences" })).toBeInTheDocument();

    // Submitting the surviving opt-out draft persists against the fresher revision 3.
    mocks.fetch.mockResolvedValueOnce(
      jsonResponse({
        ...defaultLifecycle,
        enabled: false,
        actionRemindersEnabled: false,
        revision: 4,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save email preferences" }));
    await screen.findByText("Email preferences saved.");
    const patchCall = mocks.fetch.mock.calls.find(
      ([url, options]) =>
        url.includes("/api/one/lifecycle-email-preferences") && options?.method === "PATCH",
    );
    expect(patchCall).toBeDefined();
    expect(JSON.parse(String(patchCall![1].body))).toMatchObject({
      actionRemindersEnabled: false,
      expectedRevision: 3,
    });
  });

  it("keeps toggles responsive for mid-flight reversals during save and preserves the newer draft", async () => {
    const ownerId = "owner-midflight-reversal";
    publishValidatedAuthSessionOwner(ownerId);

    render(<Harness ownerId={ownerId} />);
    const masterSwitch = await screen.findByRole("switch", { name: EMAIL_MASTER_TITLE });
    fireEvent.click(masterSwitch);
    expect(masterSwitch).toBeChecked();

    let resolveLifecyclePatch: ((res: Response) => void) | null = null;
    mocks.fetch.mockImplementation((url: string, options?: RequestInit) => {
      if (url.includes("/api/one/lifecycle-email-preferences") && options?.method === "PATCH") {
        return new Promise<Response>((resolve) => {
          resolveLifecyclePatch = resolve;
        });
      }
      return Promise.resolve(jsonResponse(defaultMarketing));
    });

    fireEvent.click(screen.getByRole("button", { name: "Save email preferences" }));
    await waitFor(() => expect(resolveLifecyclePatch).not.toBeNull());
    expect(screen.getByRole("button", { name: "Save email preferences" })).toBeDisabled();

    // Switch stays interactive mid-flight so user can reverse back OFF immediately.
    expect(masterSwitch).not.toBeDisabled();
    fireEvent.click(masterSwitch);
    expect(masterSwitch).not.toBeChecked();

    await act(async () => {
      resolveLifecyclePatch!(
        jsonResponse({
          ...defaultLifecycle,
          enabled: true,
          actionRemindersEnabled: true,
          revision: 1,
        }),
      );
    });

    // Newer local OFF reversal survives and stays ready to save against revision 1;
    // panel must NOT falsely announce saved while the reversal is unsaved.
    expect(screen.getByRole("switch", { name: EMAIL_MASTER_TITLE })).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Save email preferences" })).toBeEnabled();
    expect(screen.queryByText("Email preferences saved.")).toBeNull();

    // Saving the mid-flight reversal commits OFF cleanly against revision 1.
    mocks.fetch.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url.includes("/api/one/lifecycle-email-preferences") && options?.method === "PATCH") {
        return jsonResponse({
          ...defaultLifecycle,
          enabled: false,
          actionRemindersEnabled: false,
          revision: 2,
        });
      }
      return jsonResponse(defaultMarketing);
    });
    fireEvent.click(screen.getByRole("button", { name: "Save email preferences" }));
    await screen.findByText("Email preferences saved.");
    const patchCalls = mocks.fetch.mock.calls.filter(
      ([url, options]) =>
        url.includes("/api/one/lifecycle-email-preferences") && options?.method === "PATCH",
    );
    expect(patchCalls).toHaveLength(2);
    expect(JSON.parse(String(patchCalls[1][1].body))).toMatchObject({
      actionRemindersEnabled: false,
      expectedRevision: 1,
    });
  });

  it("does not announce saved when one of two parallel writes fails", async () => {
    const ownerId = "owner-partial-write";
    publishValidatedAuthSessionOwner(ownerId);

    render(<Harness ownerId={ownerId} />);
    const masterSwitch = await screen.findByRole("switch", { name: EMAIL_MASTER_TITLE });
    fireEvent.click(masterSwitch);
    fireEvent.click(screen.getByRole("button", { name: PRODUCT_UPDATES_TITLE }));

    // Marketing PUT succeeds while Lifecycle PATCH fails.
    mocks.fetch.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url.includes("/api/one/lifecycle-email-preferences") && options?.method === "PATCH") {
        return jsonResponse({ detail: "Lifecycle write failed" }, 503);
      }
      if (!url.includes("/api/one/lifecycle-email-preferences") && options?.method === "PUT") {
        return jsonResponse({
          ...defaultMarketing,
          enabled: true,
          frequency: "weekly",
          revision: 1,
        });
      }
      return jsonResponse(defaultMarketing);
    });

    fireEvent.click(screen.getByRole("button", { name: "Save email preferences" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Reminder email preferences are temporarily unavailable.",
    );
    expect(screen.queryByText("Email preferences saved.")).toBeNull();
  });

  it("invalidates in-flight GET when a write starts so a slow r1 OFF read cannot erase a newer r2 ON baseline after reversing to OFF", async () => {
    const ownerId = "owner-stale-read-after-write";
    publishValidatedAuthSessionOwner(ownerId);

    // 1. Seed warm cache with r1 OFF.
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url.includes("/api/one/lifecycle-email-preferences")) {
        return jsonResponse({ ...defaultLifecycle, enabled: false, revision: 1 });
      }
      return jsonResponse(defaultMarketing);
    });
    const seeded = render(<Harness ownerId={ownerId} />);
    await screen.findByRole("switch", { name: EMAIL_MASTER_TITLE });
    seeded.unmount();

    // 2. Reopen: slow GET r1 OFF is in flight; user turns ON, saves (PATCH r2 ON), then reverses OFF.
    let resolveSlowGet!: (res: Response) => void;
    mocks.fetch.mockImplementation((url: string, options?: RequestInit) => {
      if (url.includes("/api/one/lifecycle-email-preferences")) {
        if (options?.method === "PATCH") {
          return Promise.resolve(
            jsonResponse({
              ...defaultLifecycle,
              enabled: true,
              actionRemindersEnabled: true,
              revision: 2,
            }),
          );
        }
        return new Promise<Response>((resolve) => {
          resolveSlowGet = resolve;
        });
      }
      return Promise.resolve(jsonResponse(defaultMarketing));
    });

    const reopened = render(<Harness ownerId={ownerId} />);
    const masterSwitch = await screen.findByRole("switch", { name: EMAIL_MASTER_TITLE });
    expect(masterSwitch).not.toBeChecked();

    fireEvent.click(masterSwitch);
    expect(masterSwitch).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Save email preferences" }));
    await screen.findByText("Email preferences saved.");

    // Reverse back to OFF (server is still at r2 ON).
    fireEvent.click(screen.getByRole("switch", { name: EMAIL_MASTER_TITLE }));
    expect(screen.getByRole("switch", { name: EMAIL_MASTER_TITLE })).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Save email preferences" })).toBeInTheDocument();

    // 3. The older in-flight GET (r1 OFF) finally resolves — MUST NOT clobber r2 baseline or cache!
    await act(async () => {
      resolveSlowGet(jsonResponse({ ...defaultLifecycle, enabled: false, revision: 1 }));
    });

    // Save button must remain visible because server baseline is still r2 ON while draft is OFF.
    expect(screen.getByRole("switch", { name: EMAIL_MASTER_TITLE })).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Save email preferences" })).toBeInTheDocument();

    // Unmounting and remounting with a hanging GET confirms warm cache was NOT regressed to r1 OFF.
    reopened.unmount();
    mocks.fetch.mockImplementation((url: string) => {
      if (url.includes("/api/one/lifecycle-email-preferences")) {
        return new Promise<Response>(() => undefined);
      }
      return Promise.resolve(jsonResponse(defaultMarketing));
    });
    render(<Harness ownerId={ownerId} />);
    expect(screen.getByRole("switch", { name: EMAIL_MASTER_TITLE })).toBeChecked();
  });

  it("merges only explicitly edited fields on refresh so a cross-device opt-out of nudges is never silently re-enabled (both response orders)", async () => {
    const ownerId = "owner-cross-device-optout";
    publishValidatedAuthSessionOwner(ownerId);

    // 1. Seed warm cache at r1 with both Action reminders and Nudges enabled.
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url.includes("/api/one/lifecycle-email-preferences")) {
        return jsonResponse({
          ...defaultLifecycle,
          enabled: true,
          actionRemindersEnabled: true,
          nudgesAndGuidesEnabled: true,
          quietHoursEnabled: false,
          revision: 1,
        });
      }
      return jsonResponse(defaultMarketing);
    });
    const first = render(<Harness ownerId={ownerId} />);
    await screen.findByRole("switch", { name: QUIET_HOURS_TITLE });
    first.unmount();

    // 2. Order A: user edits ONLY Quiet hours BEFORE background GET r2 (nudges opted out on another device) resolves.
    let resolveCrossDeviceGet!: (res: Response) => void;
    mocks.fetch.mockImplementation((url: string, options?: RequestInit) => {
      if (url.includes("/api/one/lifecycle-email-preferences")) {
        if (options?.method === "PATCH") {
          return Promise.resolve(
            jsonResponse({
              ...defaultLifecycle,
              enabled: true,
              actionRemindersEnabled: true,
              nudgesAndGuidesEnabled: false,
              quietHoursEnabled: true,
              timeZone: "Asia/Kolkata",
              revision: 3,
            }),
          );
        }
        return new Promise<Response>((resolve) => {
          resolveCrossDeviceGet = resolve;
        });
      }
      return Promise.resolve(jsonResponse(defaultMarketing));
    });

    const second = render(<Harness ownerId={ownerId} />);
    const quietSwitch = await screen.findByRole("switch", { name: QUIET_HOURS_TITLE });
    fireEvent.click(quietSwitch);
    expect(quietSwitch).toBeChecked();

    await act(async () => {
      resolveCrossDeviceGet(
        jsonResponse({
          ...defaultLifecycle,
          enabled: true,
          actionRemindersEnabled: true,
          nudgesAndGuidesEnabled: false,
          quietHoursEnabled: false,
          revision: 2,
        }),
      );
    });

    // Untouched Nudges chip must adopt server opt-out (false), while explicit Quiet hours edit stays ON.
    expect(screen.getByRole("button", { name: NUDGES_AND_GUIDES_TITLE })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(screen.getByRole("switch", { name: QUIET_HOURS_TITLE })).toBeChecked();

    // Saving must NOT silently re-enable nudgesAndGuidesEnabled!
    fireEvent.click(screen.getByRole("button", { name: "Save email preferences" }));
    await screen.findByText("Email preferences saved.");
    const patchCall = mocks.fetch.mock.calls.find(
      ([url, options]) =>
        url.includes("/api/one/lifecycle-email-preferences") && options?.method === "PATCH",
    );
    expect(patchCall).toBeDefined();
    expect(JSON.parse(String(patchCall![1].body))).toMatchObject({
      actionRemindersEnabled: true,
      nudgesAndGuidesEnabled: false,
      quietHoursEnabled: true,
      expectedRevision: 2,
    });
    second.unmount();

    // 3. Order B: background GET r4 resolves BEFORE edit.
    let getR4Done = false;
    mocks.fetch.mockReset().mockImplementation(async (url: string, options?: RequestInit) => {
      if (url.includes("/api/one/lifecycle-email-preferences")) {
        if (options?.method === "PATCH") {
          return jsonResponse({
            ...defaultLifecycle,
            enabled: true,
            actionRemindersEnabled: true,
            nudgesAndGuidesEnabled: false,
            quietHoursEnabled: false,
            revision: 5,
          });
        }
        getR4Done = true;
        return jsonResponse({
          ...defaultLifecycle,
          enabled: true,
          actionRemindersEnabled: true,
          nudgesAndGuidesEnabled: false,
          quietHoursEnabled: true,
          timeZone: "Asia/Kolkata",
          revision: 4,
        });
      }
      return jsonResponse(defaultMarketing);
    });

    render(<Harness ownerId={ownerId} />);
    await waitFor(() => {
      expect(getR4Done).toBe(true);
      expect(screen.getByRole("switch", { name: QUIET_HOURS_TITLE })).toBeChecked();
    });
    fireEvent.click(screen.getByRole("switch", { name: QUIET_HOURS_TITLE }));
    fireEvent.click(screen.getByRole("button", { name: "Save email preferences" }));
    await screen.findByText("Email preferences saved.");
    const orderBPatch = mocks.fetch.mock.calls.find(
      ([url, options]) =>
        url.includes("/api/one/lifecycle-email-preferences") && options?.method === "PATCH",
    );
    expect(JSON.parse(String(orderBPatch![1].body))).toMatchObject({
      actionRemindersEnabled: true,
      nudgesAndGuidesEnabled: false,
      quietHoursEnabled: false,
      expectedRevision: 4,
    });
  });
});
